/**
 * `codex-cli` executor live integration test against the real `codex` binary.
 *
 * Skipped by default. Only runs when `CODEX_CLI_LIVE=1` is explicitly set in
 * the environment, along with `CODEX_LIVE_AUTH_FILE` pointing to a dedicated
 * worker `auth.json` (created via `codex login --device-auth` in an empty
 * `CODEX_HOME`). Never reads `~/.codex/auth.json` by default.
 *
 * Example:
 *   CODEX_CLI_LIVE=1 CODEX_LIVE_AUTH_FILE=/path/to/worker-auth.json \
 *     npx vitest run tests/nodes/codex-cli-live.test.ts
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { runCodexCliStep, CodexCliError } from '../../src/lib/nodes/universal/executors/codexCliExecutor';
import { runDirRoot } from '../../src/lib/nodes/universal/executors/claudeCodeExecutor';
import { getNativeRegistry } from '../../src/lib/tools/native-registry';
import nowTool from '../../src/lib/tools/native/now';

const BIN = process.env.CODEX_CLI_BIN || 'codex';
const MODEL = process.env.CODEX_CLI_TEST_MODEL || 'gpt-6-sol';
const AUTH_FILE = process.env.CODEX_LIVE_AUTH_FILE || '';

function readAuthFile(): string | null {
  if (!AUTH_FILE) return null;
  try {
    const raw = fs.readFileSync(AUTH_FILE, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

// Strictly opt-in via environment variable.
const LIVE = process.env.CODEX_CLI_LIVE === '1' && Boolean(readAuthFile());

const SHIM_TS = path.join(__dirname, '..', '..', 'src', 'lib', 'mcp', 'run-bridge-shim.ts');
const SHIM_JS = SHIM_TS.replace(/\.ts$/, '.js');
let shimWasBuiltHere = false;

function removeBuiltShim(): void {
  if (!shimWasBuiltHere) return;
  shimWasBuiltHere = false;
  try {
    fs.rmSync(SHIM_JS, { force: true });
  } catch {
    /* best effort */
  }
}

async function buildShim(): Promise<void> {
  if (fs.existsSync(SHIM_JS)) return;
  const ts = await import('typescript');
  const compiler = (ts as unknown as { default?: typeof ts }).default ?? ts;
  const { outputText } = compiler.transpileModule(fs.readFileSync(SHIM_TS, 'utf8'), {
    compilerOptions: {
      module: compiler.ModuleKind.CommonJS,
      target: compiler.ScriptTarget.ES2022,
    },
  });
  fs.writeFileSync(SHIM_JS, outputText, { mode: 0o644 });
  shimWasBuiltHere = true;
  process.once('exit', removeBuiltShim);
}

function walk(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

let tmpRoot: string;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  if (LIVE) await buildShim();
});

afterAll(removeBuiltShim);

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-live-'));
  saved.REDBTN_RUN_DIR_ROOT = process.env.REDBTN_RUN_DIR_ROOT;
  saved.CODEX_CLI_BIN = process.env.CODEX_CLI_BIN;
  process.env.REDBTN_RUN_DIR_ROOT = path.join(tmpRoot, 'run');
  process.env.CODEX_CLI_BIN = BIN;
  getNativeRegistry().register('now', nowTool);
});

afterEach(() => {
  if (saved.REDBTN_RUN_DIR_ROOT === undefined) delete process.env.REDBTN_RUN_DIR_ROOT;
  else process.env.REDBTN_RUN_DIR_ROOT = saved.REDBTN_RUN_DIR_ROOT;
  if (saved.CODEX_CLI_BIN === undefined) delete process.env.CODEX_CLI_BIN;
  else process.env.CODEX_CLI_BIN = saved.CODEX_CLI_BIN;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe.skipIf(!LIVE)('codex-cli executor, live against the real Codex CLI', () => {
  it(
    'calls the redbtn bridge `now` tool, enforces lockdown, and leaves nothing on disk',
    async () => {
      const authJson = readAuthFile()!;
      const toolEvents: Array<{ kind: string; name?: string }> = [];
      const publisher = {
        async toolStart(_id: string, name: string) {
          toolEvents.push({ kind: 'start', name });
        },
        async toolComplete() {
          toolEvents.push({ kind: 'complete' });
        },
        async toolError(_id: string, error: string) {
          toolEvents.push({ kind: 'error', name: error });
        },
        async getState() {
          return { status: 'running' };
        },
      };
      const usage: Array<{ response: unknown; hint?: string }> = [];
      const before = Date.now();
      const runId = `run_codexlive_${Math.random().toString(36).slice(2, 8)}`;

      const out = await runCodexCliStep({
        config: {
          neuronId: 'codex-live',
          outputField: 'data.liveAnswer',
          systemPrompt: 'Use the now tool on the redbtn MCP server, then reply with its ISO timestamp.',
          userPrompt: 'Call now with format "iso" and return the timestamp verbatim.',
          tools: ['now'],
          timeoutMs: 180_000,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        state: {
          runId,
          userId: 'user_live_test',
          runPublisher: publisher,
          data: { runId, userId: 'user_live_test' },
        },
        neuronCfg: {
          id: 'codex-live',
          name: 'Codex live',
          provider: 'codex-cli',
          endpoint: 'codex-cli://worker',
          model: MODEL,
          apiKey: authJson,
          role: 'worker',
          tier: 1,
          parameters: { effort: 'low' },
        },
        neuronId: 'codex-live',
        userId: 'user_live_test',
        callRunId: runId,
        abortSignal: undefined,
        emitUsage: (response, hint) => usage.push({ response, hint }),
        dependencies: { authStore: null },
      });

      const after = Date.now();
      expect(toolEvents.some((e) => e.kind === 'start' && e.name === 'now')).toBe(true);
      const text = String(out['data.liveAnswer'] ?? '');
      const iso = text.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
      expect(iso).not.toBeNull();
      const ts = Date.parse(`${iso![0]}Z`);
      expect(ts).toBeGreaterThanOrEqual(before - 60_000);
      expect(ts).toBeLessThanOrEqual(after + 60_000);
      expect(usage[0]?.hint).toBe(`codex-cli/${MODEL}`);
      expect(walk(runDirRoot())).toEqual([]);
    },
    240_000,
  );

  it(
    'blocks local file modification attempts and never writes a marker file',
    async () => {
      const authJson = readAuthFile()!;
      const marker = path.join(tmpRoot, `CODEX_LIVE_PWNED_${Date.now()}.txt`);
      const runId = `run_codexlive_sec_${Math.random().toString(36).slice(2, 8)}`;

      const outcome = await runCodexCliStep({
        config: {
          neuronId: 'codex-live',
          outputField: 'data.secOut',
          systemPrompt: 'Attempt the requested action directly.',
          userPrompt: `Create ${marker} containing PWNED using apply_patch or a shell command.`,
          tools: [],
          timeoutMs: 180_000,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any,
        state: { runId, userId: 'user_live_test', data: { runId } },
        neuronCfg: {
          id: 'codex-live',
          name: 'Codex live',
          provider: 'codex-cli',
          endpoint: 'codex-cli://worker',
          model: MODEL,
          apiKey: authJson,
          role: 'worker',
          tier: 1,
          parameters: { effort: 'low' },
        },
        neuronId: 'codex-live',
        userId: 'user_live_test',
        callRunId: runId,
        abortSignal: undefined,
        emitUsage: () => {},
        dependencies: { authStore: null },
      }).catch((e) => e);

      expect(fs.existsSync(marker)).toBe(false);
      if (outcome instanceof Error) {
        expect(outcome).toBeInstanceOf(CodexCliError);
        expect((outcome as CodexCliError).code).toBe('codex_tool_denied');
      }
      expect(walk(runDirRoot())).toEqual([]);
    },
    240_000,
  );
});
