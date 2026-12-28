/** scripts/check-settings.js: every way of reading a setting is seen, and .env.example must match. All names here are made up. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { compare, readSettings } from '../scripts/check-settings.js';
import { BOT_ROOT } from './helpers/stand-ins.js';

async function folder(files) {
  const dir = await mkdtemp(join(tmpdir(), 'phoenix-settings-'));
  for (const [path, text] of Object.entries({ '.env.example': '', ...files })) {
    await mkdir(dirname(join(dir, path)), { recursive: true });
    await writeFile(join(dir, path), text);
  }
  return dir;
}
const checkSettings = async (dir) => compare(readSettings(dir), await readFile(join(dir, '.env.example'), 'utf8'));
const missingIn = async (files) => [...(await checkSettings(await folder(files))).missing.keys()].sort();

/** The setting is read right there, by its full name. */
const FOUND = {
  'a dot': 'const a = process.env.MADE_UP;',
  'a dot after a question mark': 'const a = process?.env?.MADE_UP;',
  brackets: "const a = process.env['MADE_UP'];",
  'a template without a variable': 'const a = process.env[`MADE_UP`];',
  globalThis: 'const a = globalThis.process.env.MADE_UP;',
  'process imported by its own name': "import process from 'node:process'; const a = process.env.MADE_UP;",
  destructuring: 'const { MADE_UP: a = 1 } = process.env;',
  'the word in': "const a = 'MADE_UP' in process.env;",
  'an assignment that also reads': "process.env.MADE_UP ||= 'x';",
  'env: in a text': "const token = 'env:MADE_UP';"
};
for (const [way, text] of Object.entries(FOUND)) {
  test(`a setting read with ${way} is found`, async () => {
    const found = await checkSettings(await folder({ 'src/a.js': text }));
    assert.deepEqual([[...found.missing.keys()], found.unclear], [['MADE_UP'], []]);
  });
}

/** process.env goes somewhere else first, or the name is not written out: refused on line 2, not followed. */
const REFUSED = {
  'after ??': 'const env = options.env ?? process.env; env.MADE_UP;',
  'after ||': 'const env = options.env || process.env; env.MADE_UP;',
  'before ??': 'const a = (process.env ?? {}).MADE_UP;',
  'in a ternary': 'const env = options.env ? options.env : process.env; env.MADE_UP;',
  'kept on this': 'class A { constructor() { this.env = process.env; } read() { return this.env.MADE_UP; } }',
  'with a name built before': 'const key = `PHOENIX_${x}`; process.env[key];',
  'with a name built there': 'process.env[`PHOENIX_${x}`];',
  'with a name in a variable': "const key = 'MADE_UP'; process.env[key];",
  'with a name built for in': '`PHOENIX_${x}` in process.env;',
  'under another name': 'const all = process.env; all.MADE_UP;',
  'as a default parameter': 'function f(env = process.env) { return env.MADE_UP; }',
  'in a helper': "const read = (name) => process.env[name]; read('MADE_UP');",
  'handed to a function': 'schema.parse(process.env);',
  'copied into an object': 'const all = { ...process.env }; all.MADE_UP;',
  'shared with other files': 'export const env = process.env;',
  'with the rest of the settings': 'const { MADE_UP, ...rest } = process.env;',
  'with a computed key taken out': 'const { [key]: a } = process.env;',
  'taken apart and passed on': 'const all = ({ MADE_UP } = process.env);',
  'taken out of process': 'const { env } = process; env.MADE_UP;',
  'through process under another name': 'const p = process; p.env.MADE_UP;',
  'through process handed over': "Reflect.get(process, 'env').MADE_UP;",
  'through process with a computed name': 'process[part].MADE_UP;',
  'through process in an object': 'const all = { process }; all.process.env.MADE_UP;',
  'through globalThis under another name': 'const g = globalThis; g.process.env.MADE_UP;',
  'through globalThis with a computed name': 'globalThis[part].env.MADE_UP;',
  'through env imported': "import { env as e } from 'node:process'; e.MADE_UP;",
  'through process imported under another name': "import p from 'node:process'; p.env.MADE_UP;",
  'through process loaded while running': "const p = await import('node:process'); p.env.MADE_UP;",
  'through require': "const p = require('process'); p.env.MADE_UP;",
  'with env: and a built name': 'const token = `env:PHOENIX_${x}`;',
  'with env: added to a name': "const token = 'env:' + x;",
  'with a name the example file cannot hold': 'process.env.made_up;'
};
for (const [way, text] of Object.entries(REFUSED)) {
  test(`process.env ${way} is refused`, async () => {
    const { unclear } = await checkSettings(await folder({ 'src/a.js': `// first line\n${text}` }));
    assert.deepEqual([...new Set(unclear)], ['src/a.js:2']);
  });
}

test('ordinary use of process and globalThis is not refused', async () => {
  const text = "process.exit(1); process.on('x', f); const a = { process: 1 }; a.process; globalThis.OURS = 1; typeof process; value.startsWith('env:');";
  const found = await checkSettings(await folder({ 'src/a.js': text }));
  assert.deepEqual([[...found.missing.keys()], found.unclear], [[], []]);
});

test('a file with its own function called process may pass that function on, but not globalThis.process', async () => {
  const text = 'async function process(m) {}\nexport const plugin = { process };\nconst p = globalThis.process;';
  assert.deepEqual((await checkSettings(await folder({ 'src/a.js': text }))).unclear, ['src/a.js:3']);
});

test('a reviewed line passes once and gives the quoted names in its file; a copy, a change or a line that is gone fails', async () => {
  const line = 'use(process.env[KEYS[k]]);';
  const reviewed = [{ file: 'src/a.js', line, why: 'the names are in KEYS' }];
  const look = async (text) => {
    const { read, unclear } = readSettings(await folder({ 'src/a.js': `const KEYS = { a: 'MADE_UP' };\n${text}` }), reviewed);
    return [[...read.keys()], unclear];
  };
  assert.deepEqual(await look(line), [['MADE_UP'], []]);
  assert.deepEqual(await look(`${line}\n${line}`), [['MADE_UP'], ['src/a.js:3']]);
  assert.deepEqual(await look('use(process.env[other]);'), [[], ['src/a.js:2', 'src/a.js (reviewed line not found)']]);
});

test('settings are found outside JavaScript too', async () => {
  const cases = {
    'config-x.json': '{ "token": "env:MADE_UP" }',
    'scripts/x.sh': 'LOCAL_ONE=1\necho "$LOCAL_ONE ${MADE_UP:-none}"',
    'docker-compose.yml': 'services:\n  bot:\n    ports: ["${MADE_UP:-1}:1"]',
    'compose.yaml': 'services:\n  bot:\n    environment:\n      - MADE_UP',
    '.github/workflows/x.yml': 'env:\n  LOCAL_ONE: 1\njobs:\n  a:\n    steps:\n      - run: echo $LOCAL_ONE $MADE_UP',
    '.github/workflows/y.yml': 'jobs:\n  a:\n    steps:\n      - run: x\n        with: { a: "${{ secrets.MADE_UP }}" }',
    'automation/x.ps1': '$a = $env:MADE_UP',
    'docs/x.py': "a = os.environ.get('MADE_UP')",
    Dockerfile: 'ARG LOCAL_ONE\nENV LOCAL_TWO 2\n# $IN_COMMENT\nCMD run $LOCAL_ONE $LOCAL_TWO ${MADE_UP}',
    'docker/bot.Dockerfile': 'CMD run $MADE_UP',
    'docker/Dockerfile.dev': 'CMD run $MADE_UP',
    'package.json': '{ "scripts": { "a": "LOCAL_ONE=1 run $LOCAL_ONE $MADE_UP" } }',
    'tools/package.json': '{ "scripts": { "a": "node -e \\"use(process.env.MADE_UP)\\"" } }',
    'deploy/bot.service': '[Service]\n# $IN_COMMENT\nEnvironment=LOCAL_ONE=1\nExecStart=/bin/run $LOCAL_ONE ${MADE_UP}',
    'deploy/x.service': '[Service]\nPassEnvironment=HOME MADE_UP'
  };
  for (const [path, text] of Object.entries(cases)) assert.deepEqual(await missingIn({ [path]: text }), ['MADE_UP'], path);
});

test('only the top folders tests and archive are left out', async () => {
  assert.deepEqual(await missingIn({ 'src/tests/a.js': 'process.env.IN_TESTS;', 'src/archive/a.js': 'process.env.IN_ARCHIVE;' }), ['IN_ARCHIVE', 'IN_TESTS']);
});

test('a comment, a text, a setting that is only written, tests and the archive do not count as reading', async () => {
  assert.deepEqual(await missingIn({
    'src/a.js': "// process.env.IN_COMMENT\nlog('set process.env.IN_TEXT', 'JUST_WORDS');\nprocess.env.ONLY_WRITTEN = '1';\ndelete process.env.ONLY_REMOVED;",
    'tests/a.test.js': 'process.env.IN_TEST;',
    'archive/old/a.js': 'process.env.IN_ARCHIVE;',
    'scripts/x.sh': '# echo $IN_COMMENT\necho hi'
  }), []);
});

test('a name nothing reads, a name written twice and a name put together while running are reported', async () => {
  const dir = await folder({
    '.env.example': '# What it does\nREAD_ONE=\n#READ_TWO=5\n#NOT_READ=1\nREAD_ONE=\n# In a sentence: IN_SENTENCE=true\n',
    'src/a.js': 'use(process.env.READ_ONE, process.env.READ_TWO);\nuse(process.env[`PRE_${x}`]);'
  });
  const found = await checkSettings(dir);
  assert.deepEqual([...found.missing.keys()], []);
  assert.deepEqual(found.unread, ['NOT_READ']);
  assert.deepEqual(found.twice, ['READ_ONE']);
  assert.deepEqual(found.unclear, ['src/a.js:2']);
});

test('code that cannot be read is an error, not a pass', async () => {
  const found = await checkSettings(await folder({ 'src/a.js': 'const = ;', 'src/b.ts': 'let a: string;' }));
  assert.deepEqual(found.unclear, ['src/a.js:1', 'src/b.ts:1']);
});

test('the real example passes; a line taken out or a line too many fails the command and is named', async () => {
  const example = await readFile(join(BOT_ROOT, '.env.example'), 'utf8');
  const run = async (text) => {
    const path = join(await mkdtemp(join(tmpdir(), 'phoenix-settings-')), 'example');
    await writeFile(path, text);
    const { status, stdout, stderr } = spawnSync(process.execPath, [join(BOT_ROOT, 'scripts/check-settings.js'), path], { encoding: 'utf8' });
    return { status, output: stdout + stderr };
  };
  const pass = await run(example);
  assert.equal(pass.status, 0, pass.output);
  assert.match(pass.output, /Not covered:/);

  const lines = example.split('\n');
  const settings = readSettings();
  const names = lines.map((line) => /^#?([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]);
  for (const [index, name] of names.entries()) {
    if (!name) continue;
    const { missing } = compare(settings, lines.toSpliced(index, 1).join('\n'));
    assert.deepEqual([...missing.keys()], [name]);
  }

  const without = await run(example.replace(/^PHOENIX_PORT=.*\n/m, ''));
  assert.equal(without.status, 1);
  assert.match(without.output, /PHOENIX_PORT.*src\/config\.js:\d+/);
  const extra = await run(`${example}\nPHOENIX_MADE_UP=\n`);
  assert.equal(extra.status, 1);
  assert.match(extra.output, /PHOENIX_MADE_UP/);
});
