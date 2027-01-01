// Only use with a trusted offline checkout. The baseline runs expressions in the benchmark process.
// Run after building, passing a baseline dist tree as argv[2].
// Load only checked-in graph JSON and static strings in tests, never execute test files.
const fs = require('node:fs');
const ts = require('typescript');
const path = require('node:path');
const { performance } = require('node:perf_hooks');
const { isDeepStrictEqual } = require('node:util');
const before = require(path.resolve(process.argv[2], 'lib/nodes/universal/safeExpression.js'));
const after = require('../dist/lib/nodes/universal/safeExpression.js');
const { withPrivateDesktopRun } = require('../dist/lib/run/private-desktops.js');
const { findTemplateExpressions } = require('../dist/lib/nodes/universal/templateRenderer.js');
const oldRenderer = require(path.resolve(process.argv[2], 'lib/nodes/universal/templateRenderer.js'));
const newRenderer = require('../dist/lib/nodes/universal/templateRenderer.js');
const corpus = new Set();
const names = new Set(['condition', 'expression', 'exitCondition', 'filterCondition', 'transform']);

function add(s, direct) {
  if (direct && !s.includes('{{') && s.length) corpus.add(s);
  for (const match of findTemplateExpressions(s)) corpus.add(match.expression);
}

function walk(value, key) {
  if (typeof value === 'string') add(value, names.has(key));
  else if (value && typeof value === 'object') {
    for (const [k, child] of Object.entries(value)) walk(child, k);
  }
}

function visit(node) {
  if (ts.isStringLiteralLike(node)) {
    const p = node.parent;
    const list = ts.isArrayLiteralExpression(p) && ts.isVariableDeclaration(p.parent) && p.parent.name.getText() === 'ESCAPES';
    add(node.text, list || (ts.isVariableDeclaration(p) && p.name.getText() === 'expr') ||
      (ts.isArrayLiteralExpression(p) && /^(?:state|parameters)\b/.test(node.text)) ||
      (ts.isPropertyAssignment(p) && p.initializer === node && names.has(p.name.text)) ||
      (ts.isCallExpression(p) && p.arguments[0] === node && /(?:evaluate(Expression|Boolean|ExitCondition)|createConditionFunction)$/.test(p.expression.getText())));
  }
  ts.forEachChild(node, visit);
}
for (const root of ['data', 'ops', 'tests']) {
  for (const file of fs.readdirSync(root, { recursive: true })) {
    const full = path.join(root, file);
    // Never evaluate the new process-limit probes under the baseline runtime.
    if (file.endsWith('expression-process.test.ts')) continue;
    if (/\.json$/.test(file)) {
      try { walk(JSON.parse(fs.readFileSync(full, 'utf8'))); } catch { console.warn('Skipping non-JSON', file); }
    } else if (/\.[cm]?[tj]s$/.test(file)) {
      visit(ts.createSourceFile(full, fs.readFileSync(full, 'utf8'), ts.ScriptTarget.Latest, true));
    }
  }
}
const scope = { state: { data: { x: 2, msg: 'hi', list: [1, 2, 3] }, items: [{ id: 1 }, { id: 2 }], a: 3, b: 4, flag: true }, parameters: {} };
function outcome(api, expr) {
  try {
    const v = api.evaluateExpression(expr, scope);
    return [typeof v, JSON.stringify(v)?.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<instant>')];
  } catch { return ['error']; }
}
function bench(api, expr, batch = 500) {
  const times = [];
  for (let j = 0; j < 6; j++) {
    const start = performance.now();
    for (let i = 0; i < batch; i++) api.evaluateExpression(expr, scope);
    if (j) times.push((performance.now() - start) * 1000 / batch);
  }
  return times.sort((a, b) => a - b)[2].toFixed(1);
}
withPrivateDesktopRun({ runId: 'bench' }, () => {
  const render = api => ({ evaluateExpression: expr => api.resolveValue(expr, scope.state) });
  for (const expr of ['{{state.data.x}}', '{{state.data.x + 1}}']) {
    const batch = expr.includes('+') ? 500 : 50000;
    console.log(expr, 'microseconds before/after', bench(render(oldRenderer), expr, batch), bench(render(newRenderer), expr, batch));
  }
  for (const expr of ['state.data.x', 'state.data.x + 1', 'state.items.map(i => i.id)']) {
    console.log(expr, 'microseconds before/after', bench(before, expr), bench(after, expr));
  }
  let changed = 0;
  let errors = 0;
  for (const expr of corpus) {
    const a = outcome(before, expr);
    const b = outcome(after, expr);
    if (!isDeepStrictEqual(a, b)) {
      changed++;
      console.log('Difference', expr.slice(0, 96), a[0], b[0]);
    } else if (a[0] === 'error') errors++;
  }
  console.log({ total: corpus.size, errors, changed });
});
