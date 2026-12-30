/**
 * Small tasks of an agent, done with the tools of several builds.
 *
 *   npm run build
 *   npm pack @redbtn/redbtn@0.0.356-alpha   (unpack it somewhere)
 *   node tests/compat/compare.mjs old=<path to package/dist> new=dist
 *
 * The projects, the commands, the compiler, the tests and the merge are real;
 * the agent is a fixed script, not a language model. It knows only what the
 * answers of the tools contain, and when something it needs is not in one it
 * does what the answer tells it to, or asks for less; when it is, it goes on.
 * Every build gets the same script. `ok` is checked on the files afterwards
 * where a task changes any. HUGE tasks are not ordinary ones: they show where
 * the saving comes from, and what it costs in calls.
 *
 * returned: tokens of all answers. read: the same, with every answer read again
 * at each later call, as a model does, and the descriptions of the tools too.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const repo = fileURLToPath(new URL('../..', import.meta.url));
const TOOLS = ['run_command', 'read_file', 'edit_file', 'write_file', 'grep_files', 'glob', 'list_dir', 'ssh_run_async', 'ssh_tail'];

if (!process.argv[2]?.startsWith('--only=')) {
  const results = process.argv.slice(2).map((arg) => arg.split('=')).map(([name, dist]) => {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), `--only=${path.resolve(dist)}`],
      { encoding: 'utf8', maxBuffer: 1e8, env: { ...process.env, NODE_PATH: path.join(repo, 'node_modules'), NO_COLOR: '1' } });
    if (child.status !== 0) throw new Error(`${name}: ${child.stderr.slice(-3000)}`);
    return [name, JSON.parse(child.stdout.split('RESULT ')[1])];
  });
  const row = (...cells) => console.log(`| ${cells.join(' | ')} |`);
  row('Task', ...results.map(([name]) => `${name}: calls`), ...results.map(([name]) => `${name}: returned`), ...results.map(([name]) => `${name}: read`), 'ok');
  row('---', ...results.flatMap(() => ['---:', '---:', '---:']), '---');
  const n = (x) => x.toLocaleString('en-US');
  const tasks = Object.keys(results[0][1]);
  const line = (title, of) => row(title, ...['calls', 'returned', 'read'].flatMap((key) => results.map(([, r]) => n(of(r, key)))), results.map(([, r]) => tasks.filter((t) => title === t || title === '**All**').map((t) => (r[t].ok ? 1 : 0)).reduce((a, b) => a + b, 0)).map((x) => (title === '**All**' ? `${x}/${tasks.length}` : x ? 'yes' : '**no**')).join(' / '));
  for (const task of tasks) line(task, (r, key) => r[task][key]);
  line('**All**', (r, key) => tasks.reduce((sum, task) => sum + r[task][key], 0));
  process.exit(0);
}

// ── One build ────────────────────────────────────────────────────────────────

const { localSession, hashRedis } = await import('../tools/_local-session.ts');
const dist = process.argv[2].slice('--only='.length);
const load = (file) => require(path.join(dist, 'lib', file));
const log = console.log;
console.log = console.warn = console.error = () => {};
const tokens = (() => { const encoding = require('tiktoken').get_encoding('o200k_base'); // Times and ids differ from run to run and say nothing about the tools.
  return (text) => encoding.encode(text.replace(/\b\d+(\.\d+)?(?=m?s\b)|(?<="(?:durationMs|pid)":)\d+|\d\d:\d\d:\d\d(?=\\)/g, '9').replace(/job_\w{8}/g, 'job_abcdefgh').replace(/tool-output-\w+\/\w+/g, 'tool-output-abcd/ab'), [], []).length;
})();

let session;
load('environments/EnvironmentManager.js').environmentManager.acquire = async () => session;
load('environments/loadAndResolveEnvironment.js').loadAndResolveEnvironment = async () => ({ env: {}, sshKey: 'k' });
load('tools/native/ssh-run-async.js').__setRedisClientForTests(hashRedis());
const registry = load('tools/native-registry.js').getNativeRegistry();
const definitions = tokens(JSON.stringify(TOOLS.map((name) => { const { description, inputSchema } = registry.get(name); return { name, description, inputSchema }; })));

const q = (text) => `'${text.replace(/'/g, `'\\''`)}'`;
const files = (root, all) => { for (const [name, text] of Object.entries(all)) { mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); writeFileSync(path.join(root, name), text); } };
const passes = (root, command) => spawnSync('bash', ['-c', command], { cwd: root }).status === 0;

/** An agent in a new folder. */
function agent(name) {
  // File access ends at the working folder, as it does in a managed workspace.
  const root = path.join(process.env.HOME, 'compare', name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const local = localSession(root);
  const inside = (file) => { if (!path.resolve(file).startsWith(root)) throw new Error(`path '${file}' escapes the exec root`); return file; };
  const { rename, writeFile } = require('node:fs/promises');
  session = { ...local, sftpRead: async (f) => local.sftpRead(inside(f)), sftpReaddir: async (d) => local.sftpReaddir(inside(d)),
    sftpWrite: async (f, text) => { await writeFile(`${inside(f)}.tmp`, text); await rename(`${f}.tmp`, f); } };
  const spent = { calls: 0, returned: 0, read: 0 };
  const me = {
    root, spent, at: (file) => path.join(root, file),
    async call(tool, args) {
      const { content: [{ text }] } = await registry.get(tool).handler({ environmentId: 'env', ...args },
        { publisher: null, state: { userId: 'u' }, runId: `run-${name}`, nodeId: 'n', toolId: 't', abortSignal: null, untrustedCaller: true, caller: 'model' });
      spent.calls += 1;
      spent.returned += tokens(text);
      spent.read += spent.returned + definitions;
      if (process.env.SHOW) process.stderr.write(`\n${name} #${spent.calls} ${tool} ${JSON.stringify(args).slice(0, 200)}\n${text.slice(0, Number(process.env.SHOW))}\n`);
      return JSON.parse(text);
    },
    /** Run a command. When what is needed is not in the answer: look in the saved output it names, else run it again for that alone. */
    async run(command, needed) {
      const answer = await me.call('run_command', { command });
      let text = `${answer.stdout ?? ''}\n${answer.stderr ?? ''}`;
      if (!needed || needed.test(text)) return { ...answer, text };
      const saved = answer.outputFile ?? /\/tmp\/tool-output-\w+\/\w+\.txt/.exec(text)?.[0];
      const look = (from) => me.call('run_command', { command: `${from} | grep -nE -A8 ${q(needed.source)} | head -60` });
      text = saved ? (await look(`cat ${saved}`)).stdout : '';
      if (!needed.test(text)) text = (await look(`{ ${command}; } 2>&1`)).stdout;
      return { ...answer, text };
    },
    /** Read a file until what is needed was in an answer. */
    async read(file, needed = /$/) {
      let text = '';
      for (let args = { path: me.at(file) }, i = 0; i < 10; i++) {
        const answer = await me.call('read_file', args);
        if (answer.error) return text;
        text += `${answer.content}\n`;
        if (answer.unchanged) { args = { ...args, force: true }; continue; }
        const last = answer.offset + answer.lineCount;
        if (needed.test(answer.content) && needed.source !== '$' || last >= answer.totalLines) return text;
        if (needed.source !== '$' && /grep_files/.test(answer.note)) {
          const { matches } = await me.call('grep_files', { pattern: needed.source, path: me.at(file) });
          return text + matches.map((m) => m.content).join('\n');
        }
        args = { path: me.at(file), offset: answer.nextOffset ?? last };
      }
      return text;
    },
    edit: (file, oldString, newString) => me.call('edit_file', { path: me.at(file), oldString, newString }),
  };
  return me;
}

// ── The projects ─────────────────────────────────────────────────────────────

const WORDS = 'order invoice customer basket price stock parcel refund coupon ledger account report'.split(' ');
const fn = (i) => `/** Total of the ${WORDS[i % 12]} lines, with the rate of area ${i}. */\nexport function ${WORDS[i % 12]}Total${i}(lines: number[], rate = ${i + 1}): number {\n  const sum = lines.reduce((a, b) => a + b, 0);\n  if (sum < 0) {\n    throw new Error('${WORDS[i % 12]} ${i}: a total cannot be negative');\n  }\n  return Math.round(sum * rate);\n}\n`;
const module = (from, count) => Array.from({ length: count }, (_, i) => fn(from + i)).join('\n');
const test = (from, count) => `import { describe, expect, it } from 'vitest';\nimport * as m from '../src/m${from}';\n\ndescribe('module ${from}', () => {\n${Array.from({ length: count }, (_, i) => `  it('adds the ${WORDS[(from + i) % 12]} lines of area ${from + i} and applies the rate', () => {\n    expect(m.${WORDS[(from + i) % 12]}Total${from + i}([1, 2])).toBe(${3 * (from + i + 1)});\n  });\n`).join('')}});\n`;

function project(me, modules, per) {
  const all = { 'package.json': '{"name":"shop","type":"module"}\n', 'tsconfig.json': '{"compilerOptions":{"strict":true,"noEmit":true,"target":"es2022","module":"esnext","moduleResolution":"bundler","types":[],"skipLibCheck":true},"include":["src"]}\n',
    'eslint.config.mjs': "import tseslint from 'typescript-eslint';\nexport default tseslint.config(...tseslint.configs.recommended);\n", '.gitignore': 'node_modules\n' };
  for (let i = 0; i < modules; i++) { all[`src/m${i * per}.ts`] = module(i * per, per); all[`tests/m${i * per}.test.ts`] = test(i * per, per); }
  files(me.root, all);
  symlinkSync(path.join(repo, 'node_modules'), me.at('node_modules'));
  execFileSync('bash', ['-c', 'git init -qb main && git config user.email a@b.c && git config user.name a && git add -A && git commit -qm start'], { cwd: me.root });
}
const change = (me, file, from, to) => { const text = readFileSync(me.at(file), 'utf8'); if (!text.includes(from)) throw new Error(`no ${from} in ${file}`); writeFileSync(me.at(file), text.replace(from, to)); };
const VITEST = 'npx vitest run --reporter=verbose';

async function failingTest(me, modules, per, broken) {
  project(me, modules, per);
  const file = `src/m${Math.floor(broken / per) * per}.ts`;
  change(me, file, `rate = ${broken + 1})`, `rate = ${broken + 2})`);
  const { text } = await me.run(VITEST, /AssertionError: .*\n[^]*tests\/m\d+\.test\.ts:\d+/);
  const [, name] = /(?:FAIL|×)\s+(tests\/m\d+\.test\.ts)/.exec(text) ?? [];
  if (!name) return false;
  const line = Number(/test\.ts:(\d+)/.exec(text)[1]);
  const asserted = (await me.read(name)).split('\n').find((l) => l.startsWith(`${line}\t`));
  const [, called, wanted] = /m\.(\w+)\(\[1, 2\]\)\)\.toBe\((\d+)\)/.exec(asserted);
  const source = name.replace('tests/', 'src/').replace('.test', '');
  const [, rate] = new RegExp(`${called}\\(lines: number\\[\\], rate = (\\d+)\\)`).exec(await me.read(source, new RegExp(`${called}\\(lines`)));
  await me.edit(source, `${called}(lines: number[], rate = ${rate})`, `${called}(lines: number[], rate = ${wanted / 3})`);
  const again = await me.run(VITEST, /Tests\s+\d+ passed/);
  return again.exitCode === 0 && passes(me.root, VITEST);
}

const TASKS = {
  'Find and fix a failing test': (me) => failingTest(me, 4, 6, 14),

  'Fix a type error': async (me) => {
    project(me, 5, 12);
    change(me, 'src/m24.ts', 'return Math.round(sum * rate);', 'return `${Math.round(sum * rate)}`;');
    const { text } = await me.run('npx tsc -p .', /error TS\d+/);
    const [, file, line] = /(src\/\S+?)\((\d+),/.exec(text);
    const wrong = (await me.read(file, new RegExp(`(^|\\n)${line}\\t`))).split('\n').find((l) => l.startsWith(`${line}\t`)).split('\t')[1];
    await me.edit(file, wrong.trim(), 'return Math.round(sum * rate);');
    return (await me.run('npx tsc -p .')).exitCode === 0 && passes(me.root, 'npx tsc -p .');
  },

  'Fix a lint error': async (me) => {
    project(me, 5, 12);
    change(me, 'src/m12.ts', '  const sum = lines', '  const unused = 1;\n  const sum = lines');
    const { text } = await me.run('npx eslint src', /\d+:\d+\s+error/);
    const file = path.relative(me.root, /^\S+\.ts$/m.exec(text)[0]);
    const line = /(\d+):\d+\s+error/.exec(text)[1];
    const wrong = (await me.read(file, new RegExp(`(^|\\n)${line}\\t`))).split('\n').find((l) => l.startsWith(`${line}\t`)).split('\t')[1];
    await me.edit(file, `${wrong}\n`, '');
    return (await me.run('npx eslint src')).exitCode === 0 && passes(me.root, 'npx eslint src');
  },

  'Read three files, change one': async (me) => {
    project(me, 4, 30);
    const texts = [];
    for (const file of ['src/m0.ts', 'src/m30.ts', 'src/m60.ts']) texts.push([file, await me.read(file)]);
    const [file] = texts.find(([, text]) => text.includes('Total77(')) ?? [];
    if (!file) return false;
    await me.edit(file, 'parcelTotal78(lines: number[], rate = 79)', 'parcelTotal78(lines: number[], rate = 80)');
    return readFileSync(me.at('src/m60.ts'), 'utf8').includes('rate = 80)');
  },

  'Find a function and its callers': async (me) => {
    project(me, 6, 20);
    files(me.root, { 'src/checkout.ts': `import { stockTotal65 } from './m60';\n\nexport const checkout = (lines: number[]) => stockTotal65(lines, 2);\n`, 'src/report.ts': `import { stockTotal65 } from './m60';\nexport const report = () => stockTotal65([1]);\n` });
    const { matches } = await me.call('grep_files', { pattern: 'stockTotal65', path: me.at('src') });
    const defined = matches.find((m) => m.content.includes('export function'));
    const source = await me.call('read_file', { path: defined.file, offset: defined.line - 2, limit: 9 });
    return source.content.includes('Math.round(sum * rate)') && new Set(matches.map((m) => path.basename(m.file))).size === 3;
  },

  'Find files by name': async (me) => {
    project(me, 6, 20);
    let { paths } = await me.call('glob', { pattern: 'tests/*.test.ts' });
    if (paths[0]?.includes('*')) paths = (await me.run('ls tests/*.test.ts')).stdout.trim().split('\n');
    return paths.length === 6;
  },

  'Follow a long build': async (me) => {
    // The build waits for each look, so every build of the tools sees the same moments.
    files(me.root, { 'build.sh': `for part in 1 2 3 4 5 6; do\n  for i in $(seq 1 60); do echo "[$part/6] compiled package-$part/module-$i.ts in $((i % 9 + 3)) ms"; done\n  [ $part = 4 ] && echo "src/pay.ts(8,3): error TS2304: Cannot find name 'fee'." >&2\n  touch did-$part; while [ ! -e go-$part ]; do sleep 0.05; done\ndone\necho "build failed: 1 error"; exit 2\n` });
    const { jobId } = await me.call('ssh_run_async', { command: 'bash build.sh', cwd: me.root });
    const seen = [];
    let last;
    for (let part = 1; part <= 6; part++) {
      while (!existsSync(me.at(`did-${part}`))) await new Promise((r) => setTimeout(r, 20));
      last = await me.call('ssh_tail', { jobId });
      seen.push(last.stdout, last.stderr);
      writeFileSync(me.at(`go-${part}`), '');
    }
    while (!existsSync(`/tmp/${jobId}_exit`)) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 5 && !('exitCode' in last); i++) { last = await me.call('ssh_tail', { jobId }); seen.push(last.stdout, last.stderr); }
    for (const part of ['out', 'err', 'exit']) rmSync(`/tmp/${jobId}_${part}`);
    return last.exitCode === 2 && seen.join('').includes("Cannot find name 'fee'") && seen.join('').includes('build failed');
  },

  'Find the cause in a log': async (me) => {
    const lines = Array.from({ length: 30_000 }, (_, i) => `2026-12-30T10:${String(Math.floor(i / 600) % 60).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}Z info request ${i} answered 200 in ${i % 90} ms`);
    lines[21_340] = '2026-12-30T10:35:40Z error payment worker stopped: ETIMEDOUT db-2:5432';
    files(me.root, { 'app.log': `${lines.join('\n')}\n` });
    await me.run('ls -la && wc -l app.log && tail -n 60 app.log');
    const { matches } = await me.call('grep_files', { pattern: ' (error|fatal) ', path: me.at('app.log') });
    const around = await me.run(`sed -n '${matches[0].line - 20},${matches[0].line + 20}p' app.log`, /db-2:5432/);
    return /ETIMEDOUT db-2:5432/.test(around.text);
  },

  'Resolve a merge conflict': async (me) => {
    project(me, 3, 20);
    execFileSync('bash', ['-c', `git checkout -qb other && sed -i 's/area 25\\./area 25, before tax./' src/m20.ts && git commit -qam other && git checkout -q main && sed -i 's/area 25\\./area 25, rounded./' src/m20.ts && git commit -qam mine`], { cwd: me.root });
    const { text } = await me.run('git merge other', /CONFLICT/);
    const file = /Merge conflict in (\S+)/.exec(text)[1];
    const lines = (await me.read(file, />>>>>>> other/)).split('\n').map((l) => l.replace(/^\d+\t/, ''));
    const from = lines.findIndex((l) => l.startsWith('<<<<<<<'));
    const to = lines.findIndex((l) => l.startsWith('>>>>>>>'));
    await me.edit(file, lines.slice(from, to + 1).join('\n'), lines[from + 1].replace('rounded.', 'rounded, before tax.'));
    return (await me.run('git add -A && git commit -qm merged && git status --short')).exitCode === 0
      && passes(me.root, 'grep -q "area 25, rounded, before tax" src/m20.ts && ! grep -rq "<<<<" src');
  },

  'Review a diff before a commit': async (me) => {
    project(me, 4, 20);
    for (const file of ['src/m0.ts', 'src/m20.ts', 'src/m40.ts']) writeFileSync(me.at(file), readFileSync(me.at(file), 'utf8').replaceAll('Math.round(sum * rate)', 'Math.floor(sum * rate)'));
    change(me, 'src/m20.ts', '  const sum = lines.reduce', '  debugger;\n  const sum = lines.reduce');
    const { text } = await me.run('git diff', /^\+.*debugger/m);
    if (!/debugger/.test(text)) return false;
    await me.edit('src/m20.ts', '  debugger;\n', '');
    await me.run('git commit -qam rounding && git status --short');
    return passes(me.root, '! grep -rq debugger src && test -z "$(git status --short)"');
  },

  'Change a value in a JSON file': async (me) => {
    const settings = { areas: Array.from({ length: 110 }, (_, i) => ({ id: i, name: `${WORDS[i % 12]} ${i}`, rate: i / 10, open: i % 3 > 0 })) };
    files(me.root, { 'settings.json': JSON.stringify(settings, null, 2) });
    let text = (await me.run('cat settings.json')).stdout;
    let parsed;
    try { parsed = JSON.parse(text); } catch { text = (await me.read('settings.json')).replace(/^\d+\t/gm, ''); parsed = JSON.parse(text); }
    parsed.areas.find((a) => a.name === 'refund 67').open = 'by appointment';
    await me.call('write_file', { path: me.at('settings.json'), content: JSON.stringify(parsed, null, 2) });
    return JSON.parse(readFileSync(me.at('settings.json'), 'utf8')).areas.length === 110;
  },

  'Read a file again after forgetting it': async (me) => {
    project(me, 2, 20);
    await me.read('src/m0.ts');
    await me.run('git log --oneline | head -5');
    // A long run: the first answer is no longer in the context of the agent.
    const again = await me.call('read_file', { path: me.at('src/m0.ts') });
    const text = again.content.includes('Total13(') ? again.content : await me.read('src/m0.ts');
    const line = text.split('\n').find((l) => l.includes('Total13(')).split('\t')[1];
    await me.edit('src/m0.ts', line, line.replace('rate = 14', 'rate = 15'));
    return readFileSync(me.at('src/m0.ts'), 'utf8').includes('rate = 15');
  },

  'Find the largest file of a folder': async (me) => {
    files(me.root, Object.fromEntries(Array.from({ length: 120 }, (_, i) => [`data/part-${i}.csv`, 'a,b\n'.repeat(i === 77 ? 900 : i)])));
    let { entries } = await me.call('list_dir', { path: me.at('data') });
    if (typeof entries[0] === 'string') ({ entries } = await me.call('list_dir', { path: me.at('data'), details: true, maxEntries: 500 }));
    return entries.sort((a, b) => b.size - a.size)[0].name === 'part-77.csv';
  },

  'Read a long source file to its end': async (me) => {
    files(me.root, { 'src/long.ts': module(0, 200) });
    return /reportTotal191\(/.test(await me.read('src/long.ts'));
  },

  'HUGE: one failure in a suite of 900 tests': (me) => failingTest(me, 30, 30, 514),

  'HUGE: search beside a bundle': async (me) => {
    project(me, 6, 20);
    files(me.root, { 'public/app.min.js': Array.from({ length: 12 }, (_, k) => `${'var a=1;'.repeat(2500)}function parcelTotal54(){}${'b(a);'.repeat(2500)}/*${k}*/`).join('\n') });
    const answer = await me.call('grep_files', { pattern: 'parcelTotal54', path: me.root });
    const found = answer.matches.find((m) => m.file.endsWith('src/m40.ts')) ?? (await me.call('grep_files', { pattern: 'parcelTotal54', path: me.at('src') })).matches[0];
    return found.content.includes('export function');
  },

  'HUGE: read a log as a file': async (me) => {
    files(me.root, { 'big.log': `${Array.from({ length: 12_000 }, (_, i) => (i === 1500 ? 'error: disk full on node 7' : `step ${i}: copied block ${i * 7} of the archive to the second disk, checksum ${(i * 7919) % 99991}, nothing else to report`)).join('\n')}\n` });
    return /disk full on node 7/.test(await me.read('big.log', /disk full/));
  },
};

const saved = () => readdirSync('/tmp').filter((name) => name.startsWith('tool-output-'));
const before = saved();
const results = {};
for (const [name, task] of Object.entries(TASKS)) {
  if (process.env.TASK && !name.includes(process.env.TASK)) continue;
  const me = agent(name.replace(/\W+/g, '-'));
  let ok = false;
  try { ok = Boolean(await task(me)); } catch (err) { process.stderr.write(`${name}: ${err.stack}\n`); }
  results[name] = { ...me.spent, ok };
  rmSync(me.root, { recursive: true, force: true });
}
for (const folder of saved().filter((f) => !before.includes(f))) {
  spawnSync('pkill', ['-f', `rm -rf /tmp/${folder}$`]);
  rmSync(`/tmp/${folder}`, { recursive: true });
}
log(`RESULT ${JSON.stringify(results)}`);
process.exit(0);
