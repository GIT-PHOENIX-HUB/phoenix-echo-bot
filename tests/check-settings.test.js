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

const WAYS = {
  'a dot': ['const a = process.env.MADE_UP;'],
  'a dot after a question mark': ['const a = process.env?.MADE_UP;'],
  brackets: ["const a = process.env['MADE_UP'];"],
  'a template without a variable': ['const a = process.env[`MADE_UP`];'],
  globalThis: ['const a = globalThis.process.env.MADE_UP;'],
  destructuring: ['const { MADE_UP: a = 1 } = process.env;'],
  'destructuring out of process': ['const { env: { MADE_UP } } = process;'],
  'another name for process.env': ['const all = process.env; const more = all; const a = more.MADE_UP;'],
  'env taken out of process': ['const { env } = process; const a = env.MADE_UP;'],
  'an import from node:process': ["import { env as e } from 'node:process'; const a = e.MADE_UP;"],
  'process imported under another name': ["import p from 'node:process'; const a = p.env.MADE_UP;"],
  'a default parameter': ['function f(env = process.env) { return env.MADE_UP; }'],
  'the word in': ["const a = 'MADE_UP' in process.env;"],
  'an assignment that also reads': ["process.env.MADE_UP ||= 'x';"],
  'a list of names': ["const KEYS = { a: 'MADE_UP' }; for (const k of Object.values(KEYS)) use(process.env[k]);"],
  'a schema in the same file': ['const s = z.object({ MADE_UP: z.string() }); s.parse(process.env);'],
  'a helper': ["const read = (name) => process.env[name]; const a = read('MADE_UP');"],
  'a helper from another file': [
    "import { read as r } from './b.js'; const a = r('MADE_UP');", 'export function read(name) { return process.env[name]; }'
  ],
  'a helper around a helper': [
    "import { number } from './b.js'; const a = number('MADE_UP');",
    'const read = (name) => process.env[name]; export const number = (name) => Number(read(name));'
  ],
  'process.env handed to another file': [
    "import { load } from './b.js'; load(1, process.env);", 'export function load(n, env) { return env.MADE_UP; }'
  ],
  'process.env handed over and taken apart there': [
    "import { load } from './b.js'; load(process.env);", 'export const load = ({ MADE_UP }) => MADE_UP;'
  ],
  'a schema from another file': [
    "import { schema } from './b.js'; schema.parse(process.env);", 'export const schema = z.object({ MADE_UP: z.string() });'
  ],
  'env shared by another file': [
    "import { env } from './b.js'; const a = env.MADE_UP;", 'export const env = process.env;'
  ]
};

for (const [way, [a, b = '']] of Object.entries(WAYS)) {
  test(`a setting read with ${way} is found`, async () => {
    assert.deepEqual(await missingIn({ 'src/a.js': a, 'src/b.js': b }), ['MADE_UP']);
  });
}

test('settings are found outside JavaScript too', async () => {
  const cases = {
    'config-x.json': '{ "token": "env:MADE_UP" }',
    'scripts/x.sh': 'LOCAL_ONE=1\necho "$LOCAL_ONE ${MADE_UP:-none}"',
    'docker-compose.yml': 'services:\n  bot:\n    ports: ["${MADE_UP:-1}:1"]',
    'compose.yaml': 'services:\n  bot:\n    environment:\n      - MADE_UP',
    '.github/workflows/x.yml': 'env:\n  LOCAL_ONE: 1\njobs:\n  a:\n    steps:\n      - run: echo $LOCAL_ONE $MADE_UP',
    '.github/workflows/y.yml': 'jobs:\n  a:\n    steps:\n      - run: x\n        with: { a: "${{ secrets.MADE_UP }}" }',
    'automation/x.ps1': '$a = $env:MADE_UP',
    'docs/x.py': "a = os.environ.get('MADE_UP')"
  };
  for (const [path, text] of Object.entries(cases)) assert.deepEqual(await missingIn({ [path]: text }), ['MADE_UP'], path);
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
  assert.equal((await run(example)).status, 0, (await run(example)).output);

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
