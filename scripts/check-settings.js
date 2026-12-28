/**
 * Does .env.example name every setting the code reads, and nothing else? Run by CI: npm run settings
 *
 * In JavaScript only process.env.NAME counts, with the name written out right there (also ['NAME'], 'NAME' in process.env
 * and const { NAME } = process.env). Everything else done with process.env fails the check: the script does not follow it.
 * A line that cannot be written that way is reviewed by a person and listed in REVIEWED.
 *
 * Also looked at, by simple text patterns: shell, PowerShell, Python, compose, workflow, Dockerfile and .service files, the
 * scripts in package.json, and "env:NAME" in JSON.
 *
 * Not looked at: see NOT_COVERED, which is printed with every pass.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

const NOT_COVERED = `Not covered:
- the top folders tests/ and archive/, *.test.js anywhere, and packages in node_modules
- kinds of files not named at the top of scripts/check-settings.js, such as web pages, .env files and scripts without an extension
- "env:NAME" in a config file outside this repository
- code made while running (eval), and programs the bot starts
- outside JavaScript: names put together while running, and names the same file also sets`;

/** Lines in JavaScript that look a setting up by a name in a variable. Each entry is good for one place, as long as the line stays as it is. */
const REVIEWED = [
  {
    file: 'src/config.js',
    line: "return process.env[envKey] || '';",
    why: 'the name comes from "env:NAME" in a config file; those in this repository are found as text'
  },
  {
    file: 'src/config.js',
    line: 'const asked = Number(process.env[envKey] ?? value?.[key]);',
    why: 'the names are the quoted words in CUSTOMER_LIMIT_ENV; all quoted words like THIS_ONE in a reviewed file are taken for settings'
  }
];

/** Read by our code, but never set in the .env file. */
const NOT_IN_ENV_FILE = {
  HOME: 'the system sets it',
  IDENTITY_ENDPOINT: 'Azure sets it for the jobs in automation/',
  IDENTITY_HEADER: 'Azure sets it for the jobs in automation/',
  AUTOMATION_RUNBOOK_NAME: 'Azure sets it for the jobs in automation/',
  AUTOMATION_JOB_ID: 'Azure sets it for the jobs in automation/',
  GITHUB_TOKEN: 'GitHub sets it for workflows'
};

const NAME = /^[A-Z][A-Z0-9_]*$/;
const NAME_WITH_LINE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/;

function listFiles(dir, leftOut = ['node_modules', '.git']) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (leftOut.includes(entry.name)) return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? listFiles(path) : entry.isFile() ? [path] : [];
  });
}

// ---- JavaScript ----

function parse(text) {
  const linter = new Linter();
  const [problem] = linter.verify(text, { languageOptions: { ecmaVersion: 'latest', sourceType: 'module', parserOptions: { ecmaFeatures: { jsx: true } } } });
  return problem?.fatal ? { line: problem.line || 1 } : { tree: linter.getSourceCode().ast };
}

/** All nodes below this one, each with `.parent`. */
function nodesOf(tree) {
  const nodes = [];
  const add = (node, parent) => {
    node.parent = parent;
    nodes.push(node);
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent' || key === 'loc' || key === 'range' || key === 'tokens' || key === 'comments') continue;
      for (const child of [value].flat()) if (typeof child?.type === 'string') add(child, node);
    }
  };
  add(tree, null);
  return nodes;
}

const textOf = (node) => (node?.type === 'Literal' && typeof node.value === 'string' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined);
/** The name in `a.name`, `a['name']` or `{ name: ... }`; undefined when it is only known while running. */
const keyOf = (node) => {
  const key = node.type === 'MemberExpression' ? node.property : node.key;
  return node.computed ? textOf(key) : key?.name ?? textOf(key);
};
const PROCESS = /^(node:)?process$/;
const GLOBAL = /^(globalThis|global)$/;
/** `a` in `x.a` and `{ a: 1 }` is only a name, not the variable a. */
const isOnlyAName = (node, { parent } = node) => !parent.computed && !parent.shorthand
  && ((parent.type === 'MemberExpression' && parent.property === node) || (/^(Property|MethodDefinition|PropertyDefinition)$/.test(parent.type) && parent.key === node));

/** The names of the settings read at this `process.env`, or undefined when they are not written out right there. */
function namesAt(env) {
  const { parent } = env;
  if (parent.type === 'MemberExpression' && parent.object === env) {
    const above = parent.parent;
    const onlyWritten = (above.type === 'AssignmentExpression' && above.operator === '=' && above.left === parent)
      || (above.type === 'UnaryExpression' && above.operator === 'delete');
    return onlyWritten ? [] : [keyOf(parent)];
  }
  if (parent.type === 'BinaryExpression' && parent.operator === 'in' && parent.right === env) return [textOf(parent.left)];
  const pattern = parent.type === 'VariableDeclarator' ? parent.id
    : parent.type === 'AssignmentExpression' && parent.parent.type === 'ExpressionStatement' ? parent.left : undefined;
  return pattern?.type === 'ObjectPattern' ? pattern.properties.map((property) => (property.key ? keyOf(property) : undefined)) : undefined;
}

/** Settings read in one JavaScript file as [name, line], and the lines where the name cannot be told. */
function readJavaScript(text, reviewedLines) {
  const { tree, line } = parse(text);
  if (!tree) return { found: [], unclear: [line], unused: reviewedLines };
  const nodes = nodesOf(tree);
  const found = [];
  const refused = [];
  // The plugins have a function of their own called process. There the bare word is that function, never Node's process.
  const ownProcess = tree.body.some((node) => node.type === 'FunctionDeclaration' && PROCESS.test(node.id.name));
  for (const node of nodes) {
    const { parent } = node;
    const at = node.loc.start.line;
    const word = textOf(node);

    // "env:NAME" is how a config file points to a setting.
    if (/^env:./.test(word) && NAME.test(word.slice(4))) found.push([word.slice(4), at]);
    if (word === 'env:' && parent.type === 'BinaryExpression' && parent.operator === '+') refused.push(at);
    if (node.type === 'TemplateLiteral' && node.expressions.length && node.quasis[0].value.cooked?.startsWith('env:')) refused.push(at);

    // process loaded as a module is fine only under its own name.
    if (PROCESS.test(word) && !(parent.type === 'MemberExpression' && GLOBAL.test(parent.object.name))) {
      const ownName = parent.type === 'ImportDeclaration' && parent.specifiers.every((one) => one.type === 'ImportDefaultSpecifier' && one.local.name.match(PROCESS));
      if (!ownName) refused.push(at);
    }

    if (node.type !== 'Identifier' || isOnlyAName(node) || parent.type === 'ImportDefaultSpecifier') continue;
    let variable = node;
    if (GLOBAL.test(node.name)) {
      if (parent.type === 'UnaryExpression' && parent.operator === 'typeof') continue;
      const key = parent.type === 'MemberExpression' ? keyOf(parent) : undefined;
      if (key === undefined || GLOBAL.test(key)) refused.push(at);
      if (!PROCESS.test(key)) continue;
      variable = parent;
    } else if (!PROCESS.test(node.name)) continue;

    // `variable` is process. Only process.something with a known name may be done with it.
    const above = variable.parent;
    if (above.type === 'UnaryExpression' && above.operator === 'typeof') continue;
    const key = above.type === 'MemberExpression' && above.object === variable ? keyOf(above) : undefined;
    if (key === undefined && !(ownProcess && variable === node)) refused.push(at);
    if (key !== 'env') continue;
    for (const name of namesAt(above) ?? [undefined]) {
      if (name !== undefined && NAME.test(name)) found.push([name, above.loc.start.line]);
      else refused.push(above.loc.start.line);
    }
  }

  const lines = text.split('\n');
  const unused = [...reviewedLines];
  const unclear = refused.filter((at) => {
    const index = unused.indexOf(lines[at - 1].trim());
    if (index < 0) return true;
    unused.splice(index, 1);
    return false;
  });
  if (unused.length < reviewedLines.length) {
    for (const node of nodes) if (NAME_WITH_LINE.test(textOf(node))) found.push([textOf(node), node.loc.start.line]);
  }
  return { found, unclear, unused };
}

// ---- Everything else ----

const matches = (text, pattern) => [...text.matchAll(pattern)].map((match) => [match[1], text.slice(0, match.index).split('\n').length]);
/** $NAME and ${NAME}, except names the same file sets. */
function shellNames(text, setHere) {
  const code = text.replace(/^\s*#.*$/gm, '');
  const own = new Set(matches(code, setHere).map(([name]) => name));
  return matches(code, /(?<![\\$])\$\{?([A-Z][A-Z0-9_]*)\b/g).filter(([name]) => !own.has(name));
}
const SET_IN_SHELL = /(?:^|[\s;(])(?:for |read (?:-\S+ )*(?:"[^"]*" )?)?([A-Z][A-Z0-9_]*)(?==| in |$)/gm;

const jsonNames = (text) => matches(text, /"env:\s*([A-Z][A-Z0-9_]*)\s*"/g);
/** The scripts of a package.json, each read by itself. */
function packageScripts(text) {
  return Object.values(JSON.parse(text).scripts ?? {}).flatMap((script) => {
    const line = text.slice(0, Math.max(0, text.indexOf(JSON.stringify(script)))).split('\n').length;
    return [...shellNames(script, SET_IN_SHELL), ...matches(script, /\bprocess\.env\.([A-Z][A-Z0-9_]*)/g)].map(([name]) => [name, line]);
  });
}

/** For each kind of file: how the settings in it are found, as [name, line]. */
const OTHER_FILES = [
  [/\.(ba|z)?sh$/, (text) => shellNames(text, SET_IN_SHELL)],
  [/(^|\/)(docker-)?compose[^/]*\.ya?ml$/, (text) => [...shellNames(text, /(?!)()/g), ...matches(text, /^\s*-\s*["']?([A-Z][A-Z0-9_]*)["']?\s*$/gm)]],
  [/\.github\/workflows\/.*\.ya?ml$/, (text) => [
    ...shellNames(text, /(?:^|\s)([A-Z][A-Z0-9_]*)(?=:|=)/gm), ...matches(text, /\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*)/g)
  ]],
  [/(^|\/)(Dockerfile|Containerfile)(\.[^/]*)?$|\.Dockerfile$/i, (text) => shellNames(text, /(?:^(?:ARG|ENV)\s+|\s(?=\w+=))([A-Z][A-Z0-9_]*)/gm)],
  [/\.service$/, (text) => [
    ...shellNames(text, /[\s="']([A-Z][A-Z0-9_]*)(?==)/g),
    ...matches(text, /^PassEnvironment=(.*)$/gm).flatMap(([names, line]) => names.trim().split(/\s+/).filter((name) => NAME.test(name)).map((name) => [name, line]))
  ]],
  [/\.ps1$/, (text) => matches(text.replace(/^\s*#.*$/gm, ''), /\$\{?env:([A-Za-z_]\w*)/gi)],
  [/\.py$/, (text) => matches(text.replace(/^\s*#.*$/gm, ''), /\b(?:environ(?:\.get\(|\[)|getenv\()\s*["'](\w+)["']/g)],
  [/(^|\/)package\.json$/, (text) => [...packageScripts(text), ...jsonNames(text)]],
  [/\.json$/, jsonNames]
];

/** Every setting the code under `root` reads: name -> first place. `unclear`: places where the name cannot be told. */
export function readSettings(root = ROOT, reviewed = root === ROOT ? REVIEWED : []) {
  const found = [];
  const unclear = [];
  const unused = new Set(reviewed.map(({ file }) => file));
  for (const path of listFiles(root, ['node_modules', '.git', 'tests', 'archive'])) {
    const file = relative(root, path).replaceAll('\\', '/');
    if (/\.test\.[cm]?js$/.test(file)) continue;
    const add = ([name, line]) => found.push([name, `${file}:${line}`]);
    if (/\.[cm]?jsx?$/.test(file)) {
      const code = readJavaScript(readFileSync(path, 'utf8'), reviewed.filter((one) => one.file === file).map(({ line }) => line));
      code.found.forEach(add);
      unclear.push(...code.unclear.map((line) => `${file}:${line}`));
      if (code.unused.length === 0) unused.delete(file);
    } else if (/\.[cm]?tsx?$/.test(file)) unclear.push(`${file}:1`); // no TypeScript here yet; this script would have to learn it
    else OTHER_FILES.find(([kind]) => kind.test(file))?.[1](readFileSync(path, 'utf8')).forEach(add);
  }
  unclear.push(...[...unused].map((file) => `${file} (reviewed line not found)`));

  const read = new Map();
  for (const [name, place] of found) if (!Object.hasOwn(NOT_IN_ENV_FILE, name) && !read.has(name)) read.set(name, place);
  return { read, unclear };
}

export function compare({ read, unclear }, example) {
  // NAME=value, or #NAME=value for a setting that can stay out. "# NAME=" with a space is a sentence.
  const named = matches(example, /^#?([A-Z][A-Z0-9_]*)=/gm).map(([name]) => name);
  return {
    read,
    missing: new Map([...read].filter(([name]) => !named.includes(name))),
    unread: [...new Set(named)].filter((name) => !read.has(name)),
    twice: [...new Set(named.filter((name, index) => named.indexOf(name) !== index))],
    unclear
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { read, missing, unread, twice, unclear } = compare(readSettings(), readFileSync(process.argv[2] || join(ROOT, '.env.example'), 'utf8'));
  const problems = [
    ...[...missing].map(([name, place]) => `${name} is read at ${place} but is not in .env.example`),
    ...unread.map((name) => `${name} is in .env.example but nothing that was looked at reads it`),
    ...twice.map((name) => `${name} is in .env.example twice`),
    ...unclear.map((place) => `${place}: this script cannot tell which setting is read here. Write process.env.NAME, with the full name, or have the line reviewed and add it to REVIEWED in scripts/check-settings.js`)
  ];
  for (const problem of problems) console.error(problem);
  console.log(problems.length ? `${problems.length} to fix` : `.env.example names all ${read.size} settings found in the code, and nothing else\n${NOT_COVERED}`);
  process.exitCode = problems.length ? 1 : 0;
}
