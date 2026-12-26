import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { DANGER_LINE, looksLikeEmergency, SAFETY_FIRST } from '../src/emergency.js';
import { OFFICE_PHONE } from '../src/office.js';

const read = (path) => readFileSync(new URL(path, import.meta.url), 'utf8');
const { about: _, ...sets } = JSON.parse(read('./fixtures/danger-messages.json'));

test('the shared danger rules are the version both repositories agreed on', () => {
  const hash = createHash('sha256').update(read('../src/danger-rules.js')).digest('hex');
  assert.equal(hash, read('./fixtures/danger-rules.sha256').trim(),
    'danger-rules.js changed. Copy it to miniapp/danger-rules.js in phoenix-electric-miniapp and put the new sha256 in both repositories.');
});

// What the rules manage today. A change may do better, never worse.
const ALLOWED = {
  written_against: { missed: 0, falseAlarms: 0 },
  held_back: { missed: 0, falseAlarms: 1 },
  second_held_back: { missed: 0, falseAlarms: 2 }
};
for (const [name, { danger, ordinary }] of Object.entries(sets)) {
  test(`${name}: ${danger.length} danger and ${ordinary.length} ordinary messages`, () => {
    const missed = danger.filter(([, , text]) => !looksLikeEmergency(text));
    const falseAlarms = ordinary.filter(([, , text]) => looksLikeEmergency(text));
    assert.ok(missed.length <= ALLOWED[name].missed, JSON.stringify(missed, null, 1));
    assert.ok(falseAlarms.length <= ALLOWED[name].falseAlarms, JSON.stringify(falseAlarms, null, 1));
  });
}

test('there are at least 300 of each, a third held back, in English and Spanish, spelled well and badly', () => {
  for (const kind of ['danger', 'ordinary']) {
    const written = sets.written_against[kind].filter(([language]) => language !== 'mixed').length;
    const held = sets.held_back[kind].length;
    assert.ok(written + held >= 300);
    assert.ok(held / (written + held) >= 1 / 3);
    for (const language of ['en', 'en_typo', 'es', 'es_noaccent', 'es_typo']) assert.ok(sets.held_back[kind].some(([one]) => one === language), language);
  }
});

test('nothing, numbers and very long messages are handled, and quickly', () => {
  for (const value of [null, undefined, '', 12, {}, '🙂', '...']) assert.equal(looksLikeEmergency(value), false);
  const words = Array.from({ length: 150_000 }, (_unused, i) => `q${i.toString(26).replace(/\d/g, (c) => 'ghijklmnop'[c])}`).join(' ');
  const start = performance.now();
  for (const text of [words, 'wire '.repeat(200_000), 'hot '.repeat(200_000), 'run a '.repeat(150_000), 'fire up '.repeat(100_000)]) looksLikeEmergency(text);
  assert.ok(performance.now() - start < 3000, `${performance.now() - start} ms`);
  assert.equal(looksLikeEmergency(`${'word '.repeat(12_000)} my house is on fire`), true, 'danger at the end of a long message');
});

test('the 911 wording is in both languages and gives the office number', () => {
  for (const text of [DANGER_LINE, SAFETY_FIRST]) {
    assert.match(text, /call 911/);
    assert.match(text, /llame (primero )?al 911/);
  }
  assert.equal(SAFETY_FIRST.split(OFFICE_PHONE).length, 3);
});

test('the rules file runs on older phones', () => {
  assert.doesNotMatch(read('../src/danger-rules.js'), /\(\?<[=!]|\?\.|\?\?|replaceAll|\.at\(|\\p\{/);
});
