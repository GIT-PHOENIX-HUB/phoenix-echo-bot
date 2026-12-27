/**
 * Does .env.example name every setting the code reads, and nothing else? Run by CI: npm run settings
 *
 * JavaScript is read as code, not as text, so a name in a comment does not count. Tests and the archive are left out.
 * What it cannot see: settings a package in node_modules reads by itself.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Linter } from 'eslint';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LEFT_OUT = new Set(['node_modules', '.git', 'archive', 'tests']);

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
const NAME_WITH_LINE = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)+$/; // a quoted word like this is taken for a setting where names are looked up

function listFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (LEFT_OUT.has(entry.name)) return [];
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

const isFunction = (node) => /Function/.test(node.type);
const textOf = (node) => (node?.type === 'Literal' && typeof node.value === 'string' ? node.value
  : node?.type === 'TemplateLiteral' && node.expressions.length === 0 ? node.quasis[0].value.cooked : undefined);
/** The name in `a.name`, `a['name']` or `{ name: ... }`; undefined when it is only known while running. */
const keyOf = (node) => {
  const key = node.type === 'MemberExpression' ? node.property : node.key;
  return node.computed ? textOf(key) : key?.name ?? textOf(key);
};
const calledName = (call) => (call.callee.type === 'MemberExpression' ? keyOf(call.callee) : call.callee.name);
function functionName(node) {
  const { parent } = node;
  return node.id?.name ?? (parent.type === 'VariableDeclarator' ? parent.id.name
    : parent.type === 'Property' || parent.type === 'MethodDefinition' ? keyOf(parent) : undefined);
}

/** Settings read by all JavaScript files together, as [name, file, line]. `files`: path -> text. */
function readJavaScript(files) {
  const found = [];
  const unclear = [];
  const parsed = [];
  for (const [file, text] of files) {
    const { tree, line } = parse(text);
    if (tree) parsed.push({ file, nodes: nodesOf(tree), env: new Set(), process: new Set(['process']) });
    else unclear.push([file, line]);
  }
  const functions = parsed.flatMap((one) => one.nodes.filter(isFunction).map((node) => ({ one, node, name: functionName(node) })));
  const helpers = new Set(); // functions that look up a setting by a name they are given
  const sharedEnv = new Set(); // exported other names for process.env
  let size = -1;
  const isProcess = (node, one) => (node?.type === 'Identifier' && one.process.has(node.name))
    || (node?.type === 'MemberExpression' && keyOf(node) === 'process' && ['globalThis', 'global'].includes(node.object.name));
  const isEnv = (node, one) => (node?.type === 'Identifier' && one.env.has(node.name))
    || (node?.type === 'MemberExpression' && keyOf(node) === 'env' && isProcess(node.object, one))
    || (node?.type === 'LogicalExpression' && isEnv(node.left, one));
  const patternNames = (pattern, one, note) => {
    for (const property of pattern.properties) if (property.key && keyOf(property)) note(keyOf(property), property);
  };

  // First who is who. Repeated until nothing new turns up, because one name can lead to the next.
  const total = () => helpers.size + sharedEnv.size + parsed.reduce((sum, one) => sum + one.env.size + one.process.size, 0);
  while (size !== total()) {
    size = total();
    for (const one of parsed) {
      const meet = (target, value) => {
        if (isEnv(value, one)) {
          if (target.type === 'Identifier') one.env.add(target.name);
        } else if (isProcess(value, one) && target.type === 'ObjectPattern') {
          for (const property of target.properties) {
            const inner = property.value?.left ?? property.value;
            if (property.key && keyOf(property) === 'env' && inner.type === 'Identifier') one.env.add(inner.name);
          }
        }
      };
      for (const node of one.nodes) {
        if (node.type === 'VariableDeclarator' && node.init) {
          meet(node.id, node.init);
          if (node.id.name && one.env.has(node.id.name) && node.parent.parent.type === 'ExportNamedDeclaration') sharedEnv.add(node.id.name);
        } else if (node.type === 'AssignmentPattern' || (node.type === 'AssignmentExpression' && node.operator === '=')) {
          meet(node.left, node.right);
        } else if (node.type === 'ExportSpecifier' && one.env.has(node.local.name)) {
          sharedEnv.add(node.exported.name);
        } else if (node.type === 'ImportSpecifier' || node.type === 'ImportDefaultSpecifier' || node.type === 'ImportNamespaceSpecifier') {
          const from = node.parent.source.value;
          const name = node.imported?.name;
          if (/^(node:)?process$/.test(from)) (name === 'env' ? one.env : one.process).add(node.local.name);
          else if (from.startsWith('.') && sharedEnv.has(name)) one.env.add(node.local.name);
          if (helpers.has(name)) helpers.add(node.local.name);
        } else if (node.type === 'CallExpression') {
          // process.env handed to one of our functions: its parameter is process.env there.
          for (const [index, argument] of node.arguments.entries()) {
            if (!isEnv(argument, one)) continue;
            for (const fn of functions) {
              const parameter = fn.name && fn.name === calledName(node) ? fn.node.params[index] : undefined;
              if (parameter?.type === 'Identifier') fn.one.env.add(parameter.name);
            }
          }
        }
        const looksUp = node.type === 'MemberExpression' && isEnv(node.object, one) && keyOf(node) === undefined;
        const passesOn = node.type === 'CallExpression' && helpers.has(calledName(node))
          && node.arguments.some((argument) => textOf(argument) === undefined);
        if (looksUp || passesOn) {
          for (let up = node.parent; up; up = up.parent) if (isFunction(up) && functionName(up)) helpers.add(functionName(up));
        }
      }
    }
  }

  // Then what is read.
  for (const one of parsed) {
    const note = (name, node) => found.push([name, one.file, node.loc.start.line]);
    const quoted = (nodes) => nodes.forEach((node) => { if (NAME_WITH_LINE.test(textOf(node))) note(textOf(node), node); });
    /** Property names like MADE_UP in this file and the files it imports: a schema, or a list of settings. */
    const keysNearby = () => {
      const near = one.nodes.filter((node) => node.type === 'ImportDeclaration').map((node) => resolve('/', dirname(one.file), node.source.value));
      for (const other of parsed.filter((candidate) => candidate === one || near.includes(resolve('/', candidate.file)))) {
        for (const node of other.nodes) {
          if ((node.type === 'Property' || node.type === 'MemberExpression') && NAME_WITH_LINE.test(keyOf(node))) found.push([keyOf(node), other.file, node.loc.start.line]);
        }
      }
    };
    for (const node of one.nodes) {
      const { parent } = node;
      if (/^env:/.test(textOf(node)) && NAME.test(textOf(node).slice(4))) note(textOf(node).slice(4), node);
      if (node.type === 'CallExpression' && helpers.has(calledName(node))) {
        for (const argument of node.arguments) {
          if (NAME.test(textOf(argument))) note(textOf(argument), argument);
          else quoted(nodesOf(argument).slice(1));
          argument.parent = node;
        }
      }
      if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && isProcess(node.init, one)) {
        for (const property of node.id.properties) if (property.value?.type === 'ObjectPattern' && keyOf(property) === 'env') patternNames(property.value, one, note);
      }
      if (!isEnv(node, one) || parent.type === 'LogicalExpression') {
        if (!(node.type === 'LogicalExpression' && isEnv(node, one))) continue;
      }
      if (parent.type === 'MemberExpression' && parent.object === node) {
        const above = parent.parent;
        const onlyWritten = (above.type === 'AssignmentExpression' && above.operator === '=' && above.left === parent)
          || (above.type === 'UnaryExpression' && above.operator === 'delete');
        if (onlyWritten) continue;
        const name = keyOf(parent);
        if (name !== undefined) note(name, parent);
        else if (['TemplateLiteral', 'BinaryExpression'].includes(parent.property.type)) unclear.push([one.file, parent.loc.start.line]);
        else quoted(one.nodes);
      } else if (parent.type === 'BinaryExpression' && parent.operator === 'in') {
        if (textOf(parent.left) !== undefined) note(textOf(parent.left), parent);
        else quoted(one.nodes);
      } else if ((parent.type === 'VariableDeclarator' && parent.init === node) || (parent.right === node && /^Assignment/.test(parent.type))) {
        const target = parent.id ?? parent.left;
        if (target.type === 'ObjectPattern') patternNames(target, one, note);
      } else if (parent.type === 'CallExpression' && parent.arguments.includes(node)) {
        const ours = functions.filter((fn) => fn.name && fn.name === calledName(parent));
        const parameters = ours.map((fn) => [fn.one, fn.node.params[parent.arguments.indexOf(node)]]);
        for (const [there, parameter] of parameters) {
          const pattern = parameter?.left ?? parameter;
          if (pattern?.type === 'ObjectPattern') patternNames(pattern, there, (name, at) => found.push([name, there.file, at.loc.start.line]));
        }
        if (ours.length === 0) keysNearby();
      } else if (parent.type === 'SpreadElement' || parent.type === 'ReturnStatement' || (parent.type === 'Property' && parent.value === node && parent.parent.type === 'ObjectExpression')) {
        keysNearby();
      }
    }
  }
  return { found, unclear };
}

// ---- Everything else ----

const matches = (text, pattern) => [...text.matchAll(pattern)].map((match) => [match[1], text.slice(0, match.index).split('\n').length]);
/** $NAME and ${NAME}, except names the same file sets. */
function shellNames(text, setHere) {
  const code = text.replace(/^\s*#.*$/gm, '');
  const own = new Set(matches(code, setHere).map(([name]) => name));
  return matches(code, /(?<![\\$])\$\{?([A-Z][A-Z0-9_]*)\b/g).filter(([name]) => !own.has(name));
}

function readOther(path, text) {
  const name = basename(path);
  if (/\.(ba|z)?sh$/.test(name)) return shellNames(text, /(?:^|[\s;(])(?:for |read (?:-\S+ )*(?:"[^"]*" )?)?([A-Z][A-Z0-9_]*)(?==| in |$)/gm);
  if (/^(docker-)?compose.*\.ya?ml$/.test(name)) {
    return [...shellNames(text, /(?!)()/g), ...matches(text, /^\s*-\s*["']?([A-Z][A-Z0-9_]*)["']?\s*$/gm)];
  }
  if (/\.github\/workflows\/.*\.ya?ml$/.test(path)) {
    return [...shellNames(text, /(?:^|\s)([A-Z][A-Z0-9_]*)(?=:|=)/gm), ...matches(text, /\b(?:secrets|vars)\.([A-Z][A-Z0-9_]*)/g)];
  }
  if (/\.ps1$/.test(name)) return matches(text.replace(/^\s*#.*$/gm, ''), /\$\{?env:([A-Za-z_]\w*)/gi);
  if (/\.py$/.test(name)) return matches(text.replace(/^\s*#.*$/gm, ''), /\b(?:environ(?:\.get\(|\[)|getenv\()\s*["'](\w+)["']/g);
  if (/\.json$/.test(name)) return matches(text, /"env:\s*([A-Z][A-Z0-9_]*)\s*"/g);
  return [];
}

/** Every setting the code under `root` reads: name -> first place. `unclear`: places where the name cannot be told. */
export function readSettings(root = ROOT) {
  const scripts = new Map();
  const found = [];
  const unclear = [];
  for (const path of listFiles(root)) {
    const file = relative(root, path).replaceAll('\\', '/');
    if (/\.test\.[cm]?js$/.test(file)) continue;
    if (/\.[cm]?jsx?$/.test(file)) scripts.set(file, readFileSync(path, 'utf8'));
    else if (/\.[cm]?tsx?$/.test(file)) unclear.push([file, 1]); // no TypeScript here yet; this script would have to learn it
    else for (const [name, line] of readOther(file, /\.(json|ya?ml|ps1|py|(ba|z)?sh)$/.test(file) ? readFileSync(path, 'utf8') : '')) found.push([name, file, line]);
  }
  const code = readJavaScript(scripts);

  const read = new Map();
  for (const [name, file, line] of [...code.found, ...found]) {
    if (!Object.hasOwn(NOT_IN_ENV_FILE, name) && !read.has(name)) read.set(name, `${file}:${line}`);
  }
  return { read, unclear: [...code.unclear, ...unclear].map(([file, line]) => `${file}:${line}`) };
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
    ...unread.map((name) => `${name} is in .env.example but nothing reads it`),
    ...twice.map((name) => `${name} is in .env.example twice`),
    ...unclear.map((place) => `${place}: this script cannot tell which setting is read here. Write the full name in the code`)
  ];
  for (const problem of problems) console.error(problem);
  console.log(problems.length ? `${problems.length} to fix` : `.env.example names all ${read.size} settings the code reads, and nothing else`);
  process.exitCode = problems.length ? 1 : 0;
}
