// Run against a built or unpacked dist tree as the worker user.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const dist = path.resolve(process.argv[2] || 'dist');
const dir = path.join(dist, 'lib/nodes/universal');
const { evaluateExpression } = require(path.join(dir, 'safeExpression.js'));
const { withPrivateDesktopRun } = require(path.join(dist, 'lib/run/private-desktops.js'));
const filter = path.join(dir, 'expression/filter-' + process.arch + '.node');
assert.equal(evaluateExpression('1 + 1', {}), 2);
withPrivateDesktopRun({ runId: 'smoke' }, () => {
  assert.equal(evaluateExpression('new Date(12)', {}).getTime(), 12);
  assert.equal(evaluateExpression('state.x.length + 1', { state: { x: 'x'.repeat(1024 * 1024) } }), 1048577);
});
const probe = spawnSync(process.execPath, ['--jitless', '-e', `
  const fs = require('node:fs');
  const net = require('node:net');
  const report = err => fs.writeSync(1, err.code + '\\n');
  process.dlopen(module, process.argv[1]);
  try { fs.readFileSync(process.argv[1]); } catch (err) { report(err); }
  net.createServer().once('error', report).listen(0, '127.0.0.1', function () { this.close(); });
`, filter], { timeout: 5000, encoding: 'utf8', env: {} });
assert.equal(probe.status, 0);
assert.equal(probe.stdout, 'EPERM\nEPERM\n');
// Simulate a partial installation without modifying the package on disk.
const exists = fs.existsSync;
fs.existsSync = name => name !== filter && exists(name);
try {
  assert.equal(evaluateExpression('state.x', { state: { x: 3 } }), 3);
  assert.throws(() => evaluateExpression('1 + 2', {}), /isolation unavailable/);
} finally {
  fs.existsSync = exists;
}
console.log(process.platform, process.arch, process.version, 'expression checks passed (one simulated missing filter)');
