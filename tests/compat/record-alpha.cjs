// Run from the checkout after npm ci. Keep the temporary package inside the
// checkout so it resolves the same dependencies as the current engine.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const dir = fs.mkdtempSync(path.resolve('.alpha-'));
try {
  const tar = execFileSync('npm', ['pack', '@redbtn/redbtn@0.0.354-alpha', '--silent', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' }).trim();
  execFileSync('tar', ['-xzf', tar], { cwd: dir });
  const result = execFileSync(process.execPath, [path.join(__dirname, 'alpha.cjs'), path.join(dir, 'package'), 'record']);
  JSON.parse(result);
  fs.writeFileSync(path.join(__dirname, '0.0.354-alpha.json'), result);
} finally {
  fs.rmSync(dir, { force: true, recursive: true });
}
