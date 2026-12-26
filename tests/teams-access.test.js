/** Teams: only a member of our own tenant gets the staff assistant. Made-up people and IDs only. */
import assert from 'node:assert/strict';
import test from 'node:test';

import { TeamsAdapter } from '../src/adapters/teams-adapter.js';
import { createTeamsMessageHandler } from '../src/channel-handlers.js';
import { loadConfig } from '../src/config.js';
import { startGateway } from './helpers/stand-ins.js';

const OURS = '11111111-aaaa-4aaa-8aaa-111111111111';
const THEIRS = '22222222-bbbb-4bbb-8bbb-222222222222';
const member = { tenantId: OURS, userRole: 'user' };

function activity(changes = {}) {
  return {
    type: 'message', id: 'm-1', channelId: 'msteams', text: 'hello', from: { id: '29:someone', name: 'Test' },
    conversation: { id: 'c-1', tenantId: OURS }, channelData: { tenant: { id: OURS } }, ...changes
  };
}

/** Sends one activity through the real adapter and handler. Microsoft's own sign-in check is stood in for. */
async function talk({ tenantId = OURS, what = activity(), getMember = async () => member } = {}) {
  const asked = [];
  const replies = [];
  const staff = [];
  const handler = createTeamsMessageHandler(async (session, text, context) => {
    asked.push({ session, text, context });
    return 'staff answer';
  }, { passToStaff: async (note) => { staff.push(note); return { ok: true }; } });
  const adapter = new TeamsAdapter({ appId: 'stand-in', appPassword: 'stand-in' }, handler, { tenantId: () => tenantId, getMember });
  adapter.adapter.processActivity = async (_req, _res, logic) => logic({ activity: what, sendActivity: async (text) => { replies.push(text); } });
  await adapter.createRouteHandler()({}, {});
  return { asked, replies, staff };
}

test('a member of our tenant gets the staff assistant', async () => {
  for (const options of [{}, { tenantId: OURS.toUpperCase() }]) {
    const { asked, replies } = await talk(options);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].context.audience, 'operator');
    assert.equal(asked[0].session, 'teams-c-1');
    assert.deepEqual(replies, ['staff answer']);
  }
});

const REFUSED = {
  'our tenant is not set': { tenantId: '' },
  'our tenant is only spaces': { tenantId: '   ' },
  'another tenant': { what: activity({ conversation: { id: 'c', tenantId: THEIRS }, channelData: { tenant: { id: THEIRS } } }) },
  'no tenant on the message': { what: activity({ conversation: { id: 'c' }, channelData: {} }) },
  'two tenants that do not agree': { what: activity({ channelData: { tenant: { id: THEIRS } } }) },
  'a channel that is not Teams': { what: activity({ channelId: 'webchat' }) },
  'a person from another tenant in our chat': { getMember: async () => ({ tenantId: THEIRS, userRole: 'user' }) },
  'a guest in our tenant': { getMember: async () => ({ tenantId: OURS, userRole: 'guest' }) },
  'someone without an account': { getMember: async () => ({ tenantId: OURS, userRole: 'anonymous' }) },
  'nothing known about the person': { getMember: async () => ({}) },
  'the lookup fails': { getMember: async () => { throw new Error('stand-in: no answer'); } }
};
for (const [name, options] of Object.entries(REFUSED)) {
  test(`${name}: no assistant and no tools, only the 911 line and the office number`, async () => {
    const { asked, replies, staff } = await talk(options);
    assert.equal(asked.length, 0);
    assert.equal(replies.length, 1);
    assert.match(replies[0], /911/);
    assert.match(replies[0], /call us at/);
    assert.equal(staff.length, 0);
  });
}

test('danger words from someone outside still get the full 911 message, and staff hear of it', async () => {
  const { asked, replies, staff } = await talk({ tenantId: '', what: activity({ text: 'my panel is on fire' }) });
  assert.equal(asked.length, 0);
  assert.match(replies[0], /911/);
  assert.equal(staff.length, 1);
  assert.equal(staff[0].channel, 'Teams');
});

test('a message that says nothing about who sent it is not staff', async () => {
  const asked = [];
  const handler = createTeamsMessageHandler(async () => { asked.push(1); return 'x'; });
  await handler({ text: 'hello', conversationId: 'c', reply: async () => {} });
  assert.equal(asked.length, 0);
});

test('Teams is off by default', async () => {
  const before = process.env.PHOENIX_CONFIG_PATH;
  process.env.PHOENIX_CONFIG_PATH = '/nonexistent/config.json';
  try {
    assert.equal((await loadConfig()).config.channels.teams.enabled, false);
  } finally {
    if (before === undefined) delete process.env.PHOENIX_CONFIG_PATH;
    else process.env.PHOENIX_CONFIG_PATH = before;
  }
});

test('an unsigned Teams request is refused, and the bot goes on', async () => {
  const gateway = await startGateway({
    env: { PHOENIX_TEAMS_ENABLED: 'true', PHOENIX_TEAMS_APP_ID: 'stand-in', PHOENIX_TEAMS_APP_PASSWORD: 'stand-in' }
  });
  try {
    const response = await fetch(`${gateway.url}/api/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(activity({ serviceUrl: 'http://127.0.0.1:9' }))
    });
    assert.equal(response.status, 401);
    await new Promise((done) => setTimeout(done, 300));
    assert.equal((await fetch(`${gateway.url}/health`)).status, 200);
    assert.match(gateway.output(), /PHOENIX_TEAMS_APP_TENANT_ID/);
  } finally {
    await gateway.close();
  }
});
