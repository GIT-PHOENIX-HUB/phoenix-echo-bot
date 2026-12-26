import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { DANGER_LINE, dangerLevel, IF_NOW, looksLikeEmergency, mayBeDanger, SAFETY_FIRST } from '../src/emergency.js';
import { OFFICE_PHONE } from '../src/office.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { about: _, ...sets } = JSON.parse(read('./fixtures/danger-messages.json'));

test('the shared danger rules are the version both repositories agreed on', () => {
  const hash = createHash('sha256').update(read('../src/danger-rules.js')).digest('hex');
  assert.equal(hash, read('./fixtures/danger-rules.sha256').trim(),
    'danger-rules.js changed. Copy it to miniapp/danger-rules.js in phoenix-electric-miniapp and put the new sha256 in both repositories.');
});

// What the rules manage today, counted on the day they were frozen. A change may do better, never worse.
// `missed`: a danger that got nothing. `falseCertain`: an ordinary message that got the full 911 message
// and an urgent alert. `falsePossible`: one that got the 911 line and a "please look" copy.
// round3_locked is the honest measure: the rules were not changed after it was first read.
const ALLOWED = {
  written_against: { missed: 0, falseCertain: 1, falsePossible: 25 },
  held_back: { missed: 0, falseCertain: 0, falsePossible: 8 },
  second_held_back: { missed: 0, falseCertain: 2, falsePossible: 5 },
  third_review: { missed: 0, falseCertain: 0, falsePossible: 0 },
  round1_open: { missed: 0, falseCertain: 0, falsePossible: 5 },
  round1_locked: { missed: 1, falseCertain: 0, falsePossible: 5 },
  round2_open: { missed: 9, falseCertain: 3, falsePossible: 7 },
  round2_locked: { missed: 6, falseCertain: 3, falsePossible: 11 },
  round3_locked: { missed: 35, falseCertain: 27, falsePossible: 16 }
};
for (const [name, { danger, ordinary }] of Object.entries(sets)) {
  test(`${name}: ${danger.length} danger and ${ordinary.length} ordinary messages`, () => {
    const at = (list, level) => list.filter(([, , text]) => dangerLevel(text) === level);
    const missed = at(danger, 'none');
    const falseCertain = at(ordinary, 'certain');
    const falsePossible = at(ordinary, 'possible');
    assert.ok(missed.length <= ALLOWED[name].missed, `${missed.length} missed: ${JSON.stringify(missed, null, 1)}`);
    assert.ok(falseCertain.length <= ALLOWED[name].falseCertain, `${falseCertain.length} false alarms: ${JSON.stringify(falseCertain, null, 1)}`);
    assert.ok(falsePossible.length <= ALLOWED[name].falsePossible, `${falsePossible.length} false "please look": ${JSON.stringify(falsePossible, null, 1)}`);
  });
}

test('every message and false alarm in the third review', () => {
  const certain = ['there is smoke coming from the panel you installed last year', 'sparks from the outlet you installed last month',
    'Fire in the panel you replaced last fall', 'hay chispas en el enchufe que pusieron el mes pasado', 'smoke when I flip the breaker',
    'my panel won\'t stop smoking', 'I got a shock when I opened the panel', 'the gas line is leaking', 'propane line leaking',
    'the outlet is about to start a fire', 'the wire burned through', 'panel has been burning all day', 'generator exhaust in basement',
    'generator is running in my basement', 'he touched the wire and can\'t let go', 'I feel electricity when I touch the faucet',
    'my dad is on the floor by the panel', 'se quedó pegado', 'tree on the wires', 'power pole fell over', 'EMERGENCY!!! need someone now',
    'electrical emergency', 'lightning struck my house', 'there is smoke when I turn on the breaker', 'generator is on fire'];
  // A bare mention, or water with nothing electrical named: someone looks.
  const possible = ['carbon monoxide alarm', 'basement is flooding'];
  const ordinary = ['I live on Smoky Hill Rd', 'my name is Ash Burns', 'breaker popped', 'your phone line is down', 'I was shocked at the price'];
  for (const text of certain) assert.equal(dangerLevel(text), 'certain', text);
  for (const text of possible) assert.equal(dangerLevel(text), 'possible', text);
  for (const text of ordinary) assert.equal(dangerLevel(text), 'none', text);
});

test('a way of talking never erases a sign that has a thing beside it', () => {
  // Rule 3: lowered to "possible", never to nothing.
  for (const text of ['we had a kitchen fire back in 2019 and want the old wiring looked at', 'to prevent a fire should I replace the old panel',
    'is it a fire hazard to run a space heater on a power strip', 'thanks for fixing the outlet that was sparking last week']) {
    assert.equal(dangerLevel(text), 'possible', text);
  }
  // With no thing or person it happens to, the same way of talking is ordinary.
  for (const text of ['we had a fire years ago', 'how do you prevent fires', 'no smoke at all']) assert.equal(dangerLevel(text), 'none', text);
  // A named thing is not a sign: it may erase, but only its own word.
  assert.equal(dangerLevel('can you install a smoke detector in the kitchen'), 'none');
  assert.equal(dangerLevel('the smoke detector in the kitchen is melting'), 'certain');
  assert.equal(dangerLevel('there is a fire. House is filling with smoke'), 'certain', 'a named thing never reaches across a full stop');
  assert.equal(dangerLevel('Smoky Hill Rd, sparks from the meter'), 'certain');
});

test('there are danger and ordinary messages in English and Spanish, spelled well and badly, and a set the rules never saw', () => {
  for (const kind of ['danger', 'ordinary']) {
    assert.ok(sets.round3_locked[kind].length >= 390);
    for (const language of ['en', 'es', 'mixed']) assert.ok(sets.round3_locked[kind].some(([one]) => one === language), language);
    for (const language of ['en', 'en_typo', 'es', 'es_noaccent', 'es_typo']) assert.ok(sets.held_back[kind].some(([one]) => one === language), language);
  }
});

test('nothing, numbers and very long messages are handled, and quickly', () => {
  for (const value of [null, undefined, '', 12, {}, '🙂', '...']) assert.equal(looksLikeEmergency(value), false);
  const words = Array.from({ length: 150_000 }, (_unused, i) => `q${i.toString(26).replace(/\d/g, (c) => 'ghijklmnop'[c])}`).join(' ');
  const start = performance.now();
  for (const text of [words, 'wire '.repeat(200_000), 'hot '.repeat(200_000), 'run a '.repeat(150_000), 'fire up '.repeat(100_000), '. , '.repeat(200_000)]) looksLikeEmergency(text);
  assert.ok(performance.now() - start < 1000, `${performance.now() - start} ms`);
  assert.equal(looksLikeEmergency(`${'word '.repeat(12_000)} my house is on fire`), true, 'danger at the end of a long message');
});

test('the 911 wording is in both languages and gives the office number', () => {
  assert.equal(mayBeDanger('basement is flooding') && !looksLikeEmergency('basement is flooding'), true);
  for (const text of [DANGER_LINE, SAFETY_FIRST, IF_NOW]) {
    assert.match(text, /call 911/);
    assert.match(text, /llame (primero )?al 911/);
  }
  assert.equal(SAFETY_FIRST.split(OFFICE_PHONE).length, 3);
});

test('the rules file runs on older phones', () => {
  assert.doesNotMatch(read('../src/danger-rules.js'), /\(\?<[=!]|\?\.|\?\?|replaceAll|\.at\(|\\p\{/);
});
