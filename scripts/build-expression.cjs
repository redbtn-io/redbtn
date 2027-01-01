const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');

const dir = 'lib/nodes/universal/expression';
const dest = 'dist/' + dir;
fs.mkdirSync(dest, { recursive: true });
// Do not pack an obsolete host-only build from a previous checkout.
fs.rmSync(path.join(dest, 'filter.node'), { force: true });
fs.copyFileSync('src/' + dir + '/child.cjs', dest + '/child.cjs');
const include = path.resolve(path.dirname(process.execPath), '../include/node');
const common = ['-I' + include, '-O2', '-fPIC', '-fno-stack-protector', 'src/' + dir + '/filter.c'];
const run = (bin, args) => execFileSync(bin, args, { stdio: 'inherit' });
if (process.argv.includes('--package')) {
  // Compile against each target's UAPI. Bind the few libc symbols in the
  // loading Node process so neither target depends on a specific libc soname.
  const zig = process.env.ZIG || 'zig';
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'filter-'));
  try {
    for (const [arch, cpu] of [['x64', 'x86_64'], ['arm64', 'aarch64']]) {
      const obj = path.join(tmp, 'filter.o');
      run(zig, ['cc', '-target', cpu + '-linux-musl', ...common, '-c', '-o', obj]);
      run(zig, ['ld.lld', '-shared', '-s', obj, '-o', dest + '/filter-' + arch + '.node']);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
} else if (process.platform === 'linux') {
  run(process.env.CC || 'cc', [...common, '-shared', '-nostdlib', '-o', dest + '/filter-' + process.arch + '.node']);
}
