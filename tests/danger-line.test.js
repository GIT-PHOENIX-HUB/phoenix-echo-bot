/**
 * The 911 line on every answer a customer gets, and the AI as a second danger check.
 * The word rules miss some danger. When the AI sees it, staff must hear of it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';

import { splitForTelegram, TelegramAdapter } from '../src/adapters/telegram-adapter.js';
import { POSSIBLE_DANGER } from '../src/alert-rules.js';
import { createTelegramMessageHandler, createWhatsAppMessageHandler } from '../src/channel-handlers.js';
import { WhatsAppChannel } from '../src/channels/whatsapp.js';
import { askAssistant, raisesDanger, withDangerLine } from '../src/customer-answer.js';
import { createStaffDesk } from '../src/customer-messages.js';
import { DANGER_LINE, dangerLevelOfAll, IF_NOW, SAFETY_FIRST } from '../src/emergency.js';
import { IntakeLedger } from '../src/intake-ledger.js';
import { formatStaffNote } from '../src/miniapp-notify.js';
import { registerMiniAppRoutes } from '../src/miniapp-routes.js';
import { signInitData, startGateway, startStandInModel, startStandInRuntime, startStandInTelegram } from './helpers/stand-ins.js';

const [ENGLISH, SPANISH] = DANGER_LINE.split(' / ');
const count = (text, part) => String(text).split(part).length - 1;
const once = (text, why) => {
  assert.equal(count(text, ENGLISH), 1, `${why || 'English'}: ${text}`);
  assert.equal(count(text, SPANISH), 1, `${why || 'Spanish'}: ${text}`);
};
const ORDINARY = 'do you install ev chargers';
const CALM = 'Yes, we install EV chargers.';
const ALARMED = `${DANGER_LINE}\n\nStay outside and call (720) 441-7499.`;

// The messages the rules missed in the third review's locked set. Read, never tuned on.
const fixture = JSON.parse(readFileSync(new URL('./fixtures/danger-messages.json', import.meta.url), 'utf8'));
const MISSED = fixture.round3_locked.danger.map(([, , text]) => text).filter((text) => dangerLevelOfAll(text) === 'none');

const pause = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(check, what, limitMs = 5000) {
  const deadline = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await pause(10);
  }
}

describe('withDangerLine', () => {
  test('adds the line at the end, after a blank line', () => {
    assert.equal(withDangerLine(CALM), `${CALM}\n\n${DANGER_LINE}`);
  });

  test('never twice, however the AI wrote it', () => {
    const shown = [
      ALARMED,
      `${CALM}\n\n${DANGER_LINE}`,
      `**${DANGER_LINE}**\n\nCall us.`,
      DANGER_LINE.toUpperCase(),
      '> _In danger?_  Leave and call **911**.\n> ¿En  peligro? Salga y llame al 9-1-1.'
    ];
    for (const text of shown) assert.equal(withDangerLine(text), text);
  });

  test('when only one language is there, only the other is added', () => {
    assert.equal(withDangerLine(`${ENGLISH} Then call us.`), `${ENGLISH} Then call us.\n\n${SPANISH}`);
    assert.equal(withDangerLine(`${SPANISH} Luego llámenos.`), `${SPANISH} Luego llámenos.\n\n${ENGLISH}`);
  });

  test('mentioning 911 another way is not the line', () => {
    once(withDangerLine('You do not need to call 911 for a loose switch plate.'));
    once(withDangerLine('Get out of the house and call 911 now.'));
  });
});

describe('raisesDanger: did the AI itself say someone may be in danger?', () => {
  test('the line as asked for, and with the small changes an AI may make', () => {
    for (const text of [
      ALARMED,
      `**${DANGER_LINE}**`,
      `"${DANGER_LINE}"`,
      DANGER_LINE.toLowerCase().replaceAll(' ', '  '),
      'In danger?\nLeave, and call 911!',
      'IN DANGER? LEAVE AND CALL 9-1-1.',
      '### In danger?\n- Leave\n- Call [911](tel:911)',
      'In danger? Leave now and dial nine-one-one.',
      '¿En peligro? Salga y llame al 911.',
      'En peligro? Salga y llame al **911**',
      '¿Está en peligro? Salga de la casa y marque el 911.',
      `Sorry to hear that. ${DANGER_LINE}`
    ]) assert.equal(raisesDanger(text), true, text);
  });

  test('its own words for the same thing', () => {
    for (const text of [
      'Please get everyone outside and call 911 right now.',
      'That does not sound safe. Do not touch him. Call 911.',
      'Don\'t wait: call 911.',
      'Don\'t hesitate to call 911.',
      'Do not call us first, call 911.',
      'Call the fire department right away, then us.',
      'If you see smoke or feel heat, call 911.',
      'Salgan todos y llamen al 911 ahora.',
      'Llámele al 911 ya.',
      'Llámale al 911.',
      '911: call them now.',
      'Si hay peligro, salga y llame a emergencias.',
      'Evacuate now and call your gas company.',
      'Leave the building immediately.',
      'Get everyone out of the house.',
      'Salgan de la casa ahora mismo.',
      'Llame a los bomberos de inmediato.',
      '911 first, then us.',
      'You do not need to call 911 unless you see smoke.',
      'Is he breathing? If not call 911.',
      'You wrote "it hums". Please leave and call 911.',
      'You are not alone. Call 911 and stay on the line.',
      'Please call\n\n911',
      'No toque nada. Llame al 9-1-1.',
      'You said the wall is warm, so please leave and call 911.',
      'You asked if it is safe. It is not: leave and call 911.',
      'You do not need to call 911 for the switch, but for the smoke call 911 now.'
    ]) assert.equal(raisesDanger(text), true, text);
  });

  test('only mentioning 911: quoting the customer, explaining, or saying it is not needed', () => {
    for (const text of [
      CALM,
      '',
      'You asked whether you should call 911 about a tripped breaker. Reset it once, and call us if it trips again.',
      'You wrote "call 911" in your note. Which job is that about?',
      'You do not need to call 911 for a loose switch plate.',
      'No need to call 911 for that. We can help on a weekday.',
      'No es necesario llamar al 911 por un foco fundido.',
      'The 911 notice on this page is there for everyone, as a safety rule.',
      'Our office number is (720) 441-7499.',
      'We can wire a charger for a Porsche 911.',
      'For emergency service call us at (720) 441-7499.',
      'You can leave the house while we work, and we will call you now and then.'
    ]) assert.equal(raisesDanger(text), false, text);
  });

  test('when it cannot be told apart, staff get a copy: explaining the rule with the line itself, or as an instruction', () => {
    assert.equal(raisesDanger(`Every answer here ends with "${DANGER_LINE}"`), true);
    assert.equal(raisesDanger('As a rule, call 911 for a fire and call us for repairs.'), true);
  });
});

describe('askAssistant', () => {
  const ask = async (answer, { danger = 'none', audience = 'customer', isStaff = false } = {}) => {
    const alerts = [];
    const said = await askAssistant(typeof answer === 'function' ? answer : async () => answer, {
      session: 's', text: 't', context: { audience }, danger, isStaff, alertStaff: (what) => { alerts.push(what); }
    });
    return { said, alerts };
  };

  test('the choice is made on the AI\'s own words, not on what the customer is shown', async () => {
    // A cut-off or declined answer is replaced by a fixed text before it gets here.
    const { said, alerts } = await ask(async (_session, _text, { onOwnWords }) => { onOwnWords(DANGER_LINE); return 'Please call us.'; });
    assert.deepEqual(alerts, [POSSIBLE_DANGER]);
    once(said);
    const calm = await ask(async (_session, _text, { onOwnWords }) => { onOwnWords(CALM); return `${CALM} ${DANGER_LINE}`; });
    assert.deepEqual(calm.alerts, [], 'text the code added does not count');
  });

  test('danger the AI raised reaches staff even when the answer is then lost', async () => {
    const alerts = [];
    await assert.rejects(askAssistant(async (_session, _text, { onOwnWords }) => { onOwnWords(DANGER_LINE); throw new Error('disk full'); }, {
      session: 's', text: 't', context: { audience: 'customer' }, danger: 'none', alertStaff: (what) => { alerts.push(what); }
    }), /disk full/);
    assert.deepEqual(alerts, [POSSIBLE_DANGER]);
  });

  test('an operator and the staff chat get the answer untouched', async () => {
    for (const who of [{ audience: 'operator' }, { isStaff: true }]) {
      assert.deepEqual(await ask(ALARMED, who), { said: ALARMED, alerts: [] });
      assert.deepEqual(await ask(CALM, who), { said: CALM, alerts: [] });
    }
  });

  test('no answer at all is a failure, so the channel says so instead of staying silent', async () => {
    for (const nothing of ['', '  ', undefined, null]) await assert.rejects(ask(async () => nothing), /no answer/);
  });
});

describe('the staff note', () => {
  test('a message only the AI saw danger in is still headed PLEASE LOOK', () => {
    const note = formatStaffNote({ reference: 'PE-1', request: { channel: 'Telegram', chatId: '5', what: POSSIBLE_DANGER, text: 'El refri muerde.' } });
    assert.match(note, /^👀 PLEASE LOOK/);
    assert.match(note, /El refri muerde/);
  });
});

// ── The same checks on every channel ──
const OPERATOR = '42';
/** Each returns { send(text, {id, who}), staff, replies } for a chat with a made-up customer. */
const channels = {
  Telegram(answer) {
    const handlers = new Map();
    const replies = [];
    const staff = [];
    const handler = createTelegramMessageHandler(answer, { operatorChatIds: [OPERATOR] }, { passToStaff: async (message) => { staff.push(message); return { ok: true }; }, staffChatId: () => '99' });
    new TelegramAdapter({ botToken: 'test' }, handler, { bot: { on: (name, on) => handlers.set(name, on), sendMessage: async (_chat, text) => { replies.push(text); } } });
    let next = 1;
    return { staff, replies, send: (text, who = '5') => handlers.get('message')({ chat: { id: who }, from: { id: who, first_name: 'Test' }, message_id: next++, text }) };
  },
  WhatsApp(answer) {
    const replies = [];
    const staff = [];
    const handler = createWhatsAppMessageHandler(answer, { operatorChatIds: [OPERATOR] }, { passToStaff: async (message) => { staff.push(message); return { ok: true }; } });
    let next = 1;
    return {
      staff, replies,
      send: (body, who = '5') => handler({ id: `m${next++}`, chatId: who, from: who, body, reply: async (text) => { replies.push(text); } }).catch((error) => { if (!error.answered) throw error; })
    };
  },
  'the app chat'(answer) {
    const replies = [];
    const staff = [];
    let chat;
    const app = { get() {}, options() {}, post(path, ...rest) { if (path === '/api/miniapp/chat') chat = rest.at(-1); } };
    registerMiniAppRoutes(app, { handleMessage: answer, passToStaff: async (message) => { staff.push(message); return { ok: true }; }, isStaff: (id) => id === OPERATOR });
    let next = 1;
    const send = async (message, who = '5') => {
      const res = { setHeader() {}, status() { return res; }, json(body) { replies.push(body.data?.response || body.error); return res; } };
      await chat({ requestId: `r${next++}`, body: { message }, telegramUser: { id: who, name: 'Test' }, get: () => '' }, res);
    };
    return { staff, replies, send };
  }
};

for (const [name, open] of Object.entries(channels)) {
  describe(name, () => {
    test('danger the rules missed and the AI saw: the line once, and one ordinary copy for staff', async () => {
      assert.equal(MISSED.length, 35);
      for (const text of MISSED.filter(({ length }) => length <= 1000)) {
        const { send, staff, replies } = open(async () => ALARMED);
        await send(text);
        assert.deepEqual(replies, [ALARMED], text);
        assert.deepEqual(staff.map((message) => [message.what, message.text]), [[POSSIBLE_DANGER, text]]);
      }
    });

    test('danger the rules missed and the AI missed too: the customer still gets the line', async () => {
      for (const text of MISSED.slice(0, 6)) {
        const { send, staff, replies } = open(async () => CALM);
        await send(text);
        assert.deepEqual(replies, [`${CALM}\n\n${DANGER_LINE}`]);
        assert.deepEqual(staff, []);
      }
    });

    test('an ordinary question: the line, and nothing for staff', async () => {
      const { send, staff, replies } = open(async () => CALM);
      await send(ORDINARY);
      await send(ORDINARY);
      assert.deepEqual(replies, Array(2).fill(`${CALM}\n\n${DANGER_LINE}`));
      assert.deepEqual(staff, []);
    });

    test('danger the rules caught: the warning, no second line, and one copy for staff', async () => {
      for (const [text, warning] of [['the gas line is leaking', SAFETY_FIRST], ['basement is flooding', IF_NOW]]) {
        for (const answer of [CALM, 'Please leave and call 911 now.']) {
          const { send, staff, replies } = open(async () => answer);
          await send(text);
          assert.equal(replies.join('\n\n'), `${warning}\n\n${answer}`);
          assert.equal(staff.length, 1);
        }
      }
    });

    test('an operator gets the answer as it is', async () => {
      for (const answer of [CALM, ALARMED]) {
        const { send, staff, replies } = open(async () => answer);
        await send(ORDINARY, OPERATOR);
        assert.deepEqual(replies, [answer]);
        assert.deepEqual(staff, []);
      }
    });

    test('a very long answer keeps the whole line, in one piece', async () => {
      const { send, replies } = open(async () => 'word '.repeat(1625).trim());
      await send(ORDINARY);
      once(replies.join(''));
      assert.equal(replies.filter((part) => part.includes(DANGER_LINE)).length, 1, 'not cut across two messages');
    });

    test('the AI fails: the line and the office number', async () => {
      const { send, replies } = open(async () => { throw new Error('secret model detail'); });
      await send(MISSED[1]);
      assert.equal(replies.length, 1);
      once(replies[0]);
      assert.match(replies[0], /441-7499/);
      assert.doesNotMatch(replies[0], /secret/);
    });

    test('the AI gives an empty answer: not silence', async () => {
      const { send, replies } = open(async () => '');
      await send(ORDINARY);
      assert.equal(replies.length, 1);
      once(replies[0]);
    });
  });
}

describe('around the answer', () => {
  test('an operator writing in another chat gets no added line and raises no staff copy', async () => {
    const staff = [];
    const deps = { passToStaff: async (message) => { staff.push(message); return { ok: true }; } };
    const telegram = createTelegramMessageHandler(async () => ALARMED, { operatorChatIds: [OPERATOR] }, deps);
    assert.equal(await telegram({ chatId: '-5', userId: OPERATOR, messageId: '1', text: ORDINARY }), ALARMED);
    const whatsapp = createWhatsAppMessageHandler(async () => CALM, { operatorChatIds: [`${OPERATOR}@c.us`] }, deps);
    assert.equal(await whatsapp({ chatId: 'team@g.us', from: OPERATOR, isGroup: true, id: '1', body: ORDINARY }), CALM);
    assert.equal(await whatsapp({ chatId: 'team@g.us', from: '43', isGroup: true, id: '2', body: ORDINARY }), `${CALM}\n\n${DANGER_LINE}`);
    assert.deepEqual(staff, []);
  });

  test('the staff chat gets no added line', async () => {
    const { send, replies } = channels.Telegram(async () => CALM);
    await send('who is on call', '99');
    assert.deepEqual(replies, [CALM]);
  });

  test('Telegram splitting never cuts the line, wherever it falls', () => {
    for (let length = 4000; length < 4100; length += 1) {
      const parts = splitForTelegram(`${'x'.repeat(length)}\n\n${DANGER_LINE}`);
      assert.ok(parts.every((part) => part.length <= 4096));
      assert.equal(parts.filter((part) => part.includes(DANGER_LINE)).length, 1, `${length}`);
    }
  });

  test('a message Telegram delivers twice reaches staff once', async () => {
    const sent = [];
    const alerts = { problem: () => null, deliver: async (alert) => { sent.push(alert); await alert.onDelivered(); } };
    const passToStaff = createStaffDesk({ ledger: new IntakeLedger({ store: { load: async () => [], append: async () => {} }, alerts }) });
    const handler = createTelegramMessageHandler(async () => ALARMED, {}, { passToStaff });
    for (let i = 0; i < 2; i += 1) await handler({ chatId: '5', userId: '5', messageId: '7', text: 'El refri muerde.', reply: async () => {} });
    await until(() => sent.length > 0, 'the staff copy');
    await pause(20);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].danger, false, 'ordinary: it never holds up certain danger');
  });

  test('WhatsApp, through the real channel class', async () => {
    const wa = new WhatsAppChannel({ sessionDir: await mkdtemp(join(tmpdir(), 'phoenix-wa-test-')) });
    const staff = [];
    const replies = [];
    wa.onMessage(createWhatsAppMessageHandler(async () => 'Leave and call 911 now.', {}, { passToStaff: async (message) => { staff.push(message.what); return { ok: true }; } }));
    wa.client.emit('message', {
      fromMe: false, from: '17205550123@c.us', body: 'El refri muerde.', type: 'chat', id: { _serialized: 'm1' }, timestamp: 1,
      getContact: async () => ({ number: '17205550123', pushname: 'Sample' }),
      getChat: async () => ({ id: { _serialized: '17205550123@c.us' }, isGroup: false }),
      reply: async (text) => { replies.push(text); }
    });
    await until(() => replies.length === 1, 'the reply');
    assert.equal(replies[0], `Leave and call 911 now.\n\n${DANGER_LINE}`);
    assert.deepEqual(staff, [POSSIBLE_DANGER]);
  });

  test('an operator gets the menu as it is, in a group too', async () => {
    const handlers = new Map();
    const sent = [];
    new TelegramAdapter({ botToken: 'test' }, null, {
      bot: { on: (name, on) => handlers.set(name, on), sendMessage: async (_chat, text) => { sent.push(text); } }, isStaff: (id) => String(id) === OPERATOR
    });
    for (const [chat, from] of [[42, 42], [-5, 42], [-5, 43]]) await handlers.get('message')({ chat: { id: chat }, from: { id: from }, text: '/terms' });
    assert.deepEqual(sent.map((text) => text.includes(DANGER_LINE)), [false, false, true]);
  });

  test('a menu answer to a command carries the line, because words after a command go to staff and never to the AI', async () => {
    for (const text of ['/start', '/terms', '/service', '/help', '/service it\'s going up the wall']) {
      const { send, replies } = channels.Telegram(async () => CALM);
      await send(text);
      // The words get an answer of their own.
      assert.equal(replies.length, text.includes(' ') ? 2 : 1);
      for (const reply of replies) once(reply, text);
    }
  });
});

describe('through the running gateway', () => {
  let telegram;
  let runtime;
  let model;
  let gateway;
  let nextUser = 8000;
  const staffNotes = () => telegram.state.sent.filter((m) => m.chat_id === '99').map((m) => m.text);
  const sentTo = (user) => telegram.state.sent.filter((m) => m.chat_id === String(user)).map((m) => m.text);
  const ask = async (user, message) => (await fetch(`${gateway.url}/api/miniapp/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Telegram-Init-Data': signInitData({ user: { id: user, first_name: 'Test' } }) },
    body: JSON.stringify({ message, sessionId: 's' })
  })).json();

  before(async () => {
    [telegram, runtime, model] = await Promise.all([startStandInTelegram(), startStandInRuntime(), startStandInModel()]);
    gateway = await startGateway({
      runtimeUrl: runtime.url, modelUrl: model.url,
      env: {
        PHOENIX_TELEGRAM_ENABLED: 'true', PHOENIX_TELEGRAM_API_BASE_URL: telegram.url, PHOENIX_MINIAPP_NOTIFY_CHAT_ID: '99',
        PHOENIX_TELEGRAM_OPERATOR_CHAT_IDS: OPERATOR
      }
    });
  });
  after(async () => {
    await gateway?.close();
    await Promise.all([telegram, runtime, model].map((server) => server?.close()));
  });
  beforeEach(() => {
    telegram.state.sent.length = 0;
    model.state.requests.length = 0;
    Object.assign(model.state, { mode: 'ok', stopReason: 'end_turn', text: CALM });
  });

  test('Telegram: the added line is not saved or sent back to the AI, and the next message alerts nobody', async () => {
    const user = nextUser += 1;
    for (const [index, text] of [ORDINARY, 'and how long does it take'].entries()) {
      telegram.deliver(user, { text });
      await until(() => sentTo(user).length === index + 1, 'the answer');
      assert.equal(sentTo(user)[index], `${CALM}\n\n${DANGER_LINE}`);
    }
    assert.deepEqual(model.state.requests[1].messages.map(({ role }) => role), ['user', 'assistant', 'user']);
    assert.ok(!JSON.stringify(model.state.requests[1].messages).includes('911'));
    const dir = join(gateway.workspace, '.phoenix-sessions');
    const files = (await readdir(dir, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile() && entry.name.includes(String(user)));
    assert.ok(files.length > 0, 'the conversation is on disk');
    // Only the text of each saved turn: a random ID or a time can hold the digits 911 by chance.
    const turns = [];
    for (const { parentPath, name } of files) {
      const saved = await readFile(join(parentPath, name), 'utf8');
      turns.push(...(name.endsWith('.jsonl') ? saved.split('\n').filter(Boolean).map((line) => JSON.parse(line)) : JSON.parse(saved).recent));
    }
    const texts = turns.map(({ content }) => (typeof content === 'string' ? content : JSON.stringify(content)));
    assert.ok(texts.some((text) => text.includes(CALM)), 'the answer is among them');
    for (const text of texts) assert.ok(!text.includes('911'), text);
    await pause(200);
    assert.deepEqual(staffNotes(), []);
  });

  test('the app chat: the same, and a raised danger reaches staff once, headed PLEASE LOOK', async () => {
    const user = nextUser += 1;
    assert.equal((await ask(user, ORDINARY)).data.response, `${CALM}\n\n${DANGER_LINE}`);
    model.state.text = ALARMED;
    assert.equal((await ask(user, 'El refri muerde.')).data.response, ALARMED);
    assert.ok(!JSON.stringify(model.state.requests[1].messages).includes('911'));
    await until(() => staffNotes().length > 0, 'the staff copy');
    await pause(200);
    assert.equal(staffNotes().length, 1);
    assert.match(staffNotes()[0], /^👀 PLEASE LOOK[\s\S]*El refri muerde/);
  });

  test('an answer the AI could not finish or would not give still counts when it raised danger', async () => {
    for (const [stopReason, text] of [['max_tokens', DANGER_LINE], ['max_tokens', `${DANGER_LINE}\n\nStay out and`], ['refusal', DANGER_LINE], ['end_turn', `${DANGER_LINE} ${'Stay outside. '.repeat(600)}`]]) {
      const user = nextUser += 1;
      telegram.state.sent.length = 0;
      Object.assign(model.state, { stopReason, text });
      telegram.deliver(user, { text: 'it\'s going up the wall' });
      await until(() => sentTo(user).length === 1 && staffNotes().length === 1, `${stopReason}: the answer and the staff copy`);
      once(sentTo(user)[0], stopReason);
      assert.ok(sentTo(user)[0].length <= 4096);
    }
  });

  test('an operator and the staff chat get the answer as it is', async () => {
    model.state.text = ALARMED;
    for (const chat of [Number(OPERATOR), 99]) {
      telegram.state.sent.length = 0;
      telegram.deliver(chat, { text: 'say the safety line' });
      await until(() => sentTo(chat).length === 1, 'the answer');
      await pause(150);
      assert.deepEqual(telegram.state.sent.map((m) => m.text), [ALARMED]);
    }
    model.state.text = CALM;
    assert.equal((await ask(Number(OPERATOR), ORDINARY)).data.response, CALM);
  });

  test('the AI is down: the line and the number, on Telegram and in the app chat', async () => {
    model.state.mode = 'down';
    const user = nextUser += 1;
    telegram.deliver(user, { text: 'it\'s going up the wall' });
    await until(() => sentTo(user).length === 1, 'the answer');
    once(sentTo(user)[0]);
    const { error } = await ask(user, 'it\'s going up the wall');
    once(error);
    assert.match(error, /441-7499/);
  });

  test('a question too long for the app chat is refused with the line', async () => {
    once((await ask(nextUser += 1, 'hello there '.repeat(100))).error);
  });
});
