const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const dir = 'lib/nodes/universal/expression';
const dest = 'dist/' + dir;
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync('src/' + dir + '/child.cjs', dest + '/child.cjs');
if (process.platform === 'linux') {
  const include = path.resolve(path.dirname(process.execPath), '../include/node');
  execFileSync('cc', ['-I' + include, '-O2', '-shared', '-fPIC',
    'src/' + dir + '/filter.c', '-o', dest + '/filter.node'], { stdio: 'inherit' });
}
