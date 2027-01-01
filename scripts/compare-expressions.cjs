// Only use with a trusted offline checkout. Older baselines can run expressions in the benchmark process.
// Run after building, passing a baseline dist tree as argv[2].
// Load only checked-in graph JSON and static strings in tests, never execute test files.
const fs = require('node:fs');
const ts = require('typescript');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual, types } = require('node:util');
const before = require(path.resolve(process.argv[2], 'lib/nodes/universal/safeExpression.js'));
const after = require('../dist/lib/nodes/universal/safeExpression.js');
const { withPrivateDesktopRun } = require('../dist/lib/run/private-desktops.js');
// Each build has its own AsyncLocalStorage. Enter both so an isolated
// baseline also measures warm reuse, instead of spawning for every sample.
const oldRun = path.resolve(process.argv[2], 'lib/run/private-desktops.js');
const withOldRun = (fs.existsSync(oldRun) && require(oldRun).withPrivateDesktopRun) || ((_, fn) => fn());
const { findTemplateExpressions } = require('../dist/lib/nodes/universal/templateRenderer.js');
const oldRenderer = require(path.resolve(process.argv[2], 'lib/nodes/universal/templateRenderer.js'));
const newRenderer = require('../dist/lib/nodes/universal/templateRenderer.js');
const corpus = new Set();
const seeds = new Set();
let seedFile = false;
function record(source) {
  corpus.add(source);
  if (seedFile) seeds.add(source);
}
const names = new Set(['condition', 'expression', 'exitCondition', 'filterCondition', 'transform']);

function add(s, direct) {
  if (direct && !s.includes('{{') && s.length) record(s);
  for (const match of findTemplateExpressions(s)) record(match.expression);
}

function walk(value, key) {
  if (typeof value === 'string') add(value, names.has(key));
  else if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value)) walk(child, k);
  }
}

function visit(node) {
  if (ts.isTaggedTemplateExpression(node) && node.tag.getText() === 'String.raw' &&
      ts.isNoSubstitutionTemplateLiteral(node.template) && ts.isCallExpression(node.parent) &&
      node.parent.expression.getText() === 'evaluateExpression') {
    add(node.template.rawText, true);
    return;
  }
  if (ts.isStringLiteralLike(node)) {
    // Keep deliberate OOM and hung-serialization tests in the isolated
    // suite only. The old runtime can hang the benchmark host indefinitely.
    if (node.getSourceFile().fileName.endsWith('expression-process.test.ts') &&
        /new ArrayBuffer|while\s*\(/.test(node.text)) return;
    const p = node.parent;
    const list = ts.isArrayLiteralExpression(p) && ts.isVariableDeclaration(p.parent) && p.parent.name.getText() === 'ESCAPES';
    add(node.text, list || (ts.isVariableDeclaration(p) && p.name.getText() === 'expr') ||
      (ts.isArrayLiteralExpression(p) && /^(?:state|parameters)\b/.test(node.text)) ||
      (ts.isPropertyAssignment(p) && p.initializer === node && names.has(p.name.text)) ||
      (ts.isCallExpression(p) && p.arguments[0] === node && /(?:evaluate(Expression|Boolean|ExitCondition)|createConditionFunction)$/.test(p.expression.getText())));
  }
  ts.forEachChild(node, visit);
}
for (const root of ['data', 'ops', 'tests', 'scripts', 'src'].filter(r => fs.existsSync(r))) {
  for (const file of fs.readdirSync(root, { recursive: true })) {
    const full = path.join(root, file);
    if ((root === 'scripts' || root === 'src') && !/seed/i.test(file)) continue;
    seedFile = root === 'data' || (root !== 'tests' && /seed/i.test(file));
    if (/\.json$/.test(file)) {
      try { walk(JSON.parse(fs.readFileSync(full, 'utf8'))); } catch { console.warn('Skipping non-JSON', file); }
    } else if (/\.[cm]?[tj]s$/.test(file)) {
      visit(ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true));
    }
  }
}
const scope = { state: { data: { x: 2, msg: 'hi', list: [1, 2, 3] }, items: [{ id: 1 }, { id: 2 }], a: 3, b: 4, flag: true }, parameters: {} };
// Preserve own undefined fields, invalid dates, NaN, -0 and array holes.
// Normalize realm prototypes, never stringify away type differences.
function canonical(v) {
  if (types.isDate(v)) return ['date', v.getTime()];
  if (types.isPromise(v) || typeof v === 'function') return ['unsupported'];
  if (v && typeof v === 'object') {
    return [Array.isArray(v) ? v.length : 'object', Object.keys(v).map(k => [k, canonical(v[k])])];
  }
  return [typeof v, v];
}
function outcome(api, expr) {
  try {
    return canonical(api.evaluateExpression(expr, scope));
  } catch (err) { return ['error', err.name, err.message]; }
}
for (const expr of [
  'new Date(123456789)', 'new Date(NaN)', '({a: undefined, b: [undefined, new Date(0)]})',
  '[NaN, Infinity, -Infinity, -0, 12345678901234567890n]', '"x".repeat(8 * 1024 * 1024)',
  'state.data.missing.field', '(() => {throw new Error("x".repeat(2048))})()', 'state.data.x +',
]) corpus.add(expr);
function bench(api, expr, batch = 500) {
  const times = [];
  for (let j = 0; j < 6; j++) {
    const start = performance.now();
    for (let i = 0; i < batch; i++) api.evaluateExpression(expr, scope);
    if (j) times.push((performance.now() - start) * 1000 / batch);
  }
  return times.sort((a, b) => a - b)[2].toFixed(1);
}
withOldRun({ runId: 'bench' }, () => withPrivateDesktopRun({ runId: 'bench' }, () => {
  const render = api => ({ evaluateExpression: expr => api.resolveValue(expr, scope.state) });
  for (const expr of ['{{state.data.x}}', '{{state.data.x + 1}}']) {
    const batch = expr.includes('+') ? 500 : 50000;
    console.log(expr, 'microseconds before/after', bench(render(oldRenderer), expr, batch), bench(render(newRenderer), expr, batch));
  }
  for (const expr of ['state.data.x', 'state.data.x + 1', 'state.items.map(i => i.id)']) {
    console.log(expr, 'microseconds before/after', bench(before, expr), bench(after, expr));
  }
  let changed = 0, rejected = 0;
  let errors = 0, localSeeds = 0, seedErrors = 0;
  // Count calls at the IPC boundary, including failed evaluations.
  const pool = require('../dist/lib/nodes/universal/expression/pool.js');
  const run = pool.runExpression;
  let calls = 0;
  pool.runExpression = (...args) => { calls++; return run(...args); };
  for (const source of corpus) {
    // Pin only the wall clock reads, preserving real Date values and formatting.
    const expr = source.replace(/\bnew Date\(\)/g, 'new Date(1700000000000)').replace(/\bDate.now\(\)/g, '1700000000000');
    const a = outcome(before, expr);
    const prior = calls;
    const b = outcome(after, expr);
    if (seeds.has(source)) {
      if (b[0] === 'error') seedErrors++;
      else if (calls === prior) localSeeds++;
    }
    if (a[0] === 'unsupported' && b[0] === 'error' && b[2].endsWith('Expected a data value')) {
      rejected++;
      console.log('Rejected non-data', expr.slice(0, 96));
    } else if (!isDeepStrictEqual(a, b)) {
      changed++;
      console.log('Difference', expr.slice(0, 96), a[0], b[0], a[0] === 'error' ? a[2].slice(0,120) : '', b[0] === 'error' ? b[2].slice(0,120) : '');
    } else if (a[0] === 'error') errors++;
  }
  pool.runExpression = run;
  console.log({ seeds: seeds.size, localSeeds, seedErrors });
  console.log({ total: corpus.size, errors, rejected, changed });
  if (changed) process.exitCode = 1;
}));

// Synchronous evaluation on a single worker thread. Give every call a
// separate run owner so this includes cold starts and pool eviction.
for (const [expr, expected] of [
  ['state.data.x', 2], ['state.data.x + 1', 3], ['state.items.map(i => i.id)', [1, 2]],
]) {
  for (const [name, api, enter] of [['before', before, withOldRun], ['after', after, withPrivateDesktopRun]]) {
    const started = performance.now();
    for (let i = 0; i < 50; i++) {
      const actual = enter({ runId: 'cold-' + i }, () => api.evaluateExpression(expr, scope));
      if (!isDeepStrictEqual(canonical(actual), canonical(expected))) throw Error('Unexpected result');
    }
    console.log(name, expr, '50 owners, mean us', ((performance.now() - started) * 20).toFixed(1));
  }
}
