/**
 * Shared memory-budget CLI pool tests:
 * - cgroup v2 / v1 / host fallback and reserve calculation
 * - per-program named weights and env overrides
 * - mixed programs sharing one memory budget
 * - legacy *_MAX_CONCURRENT variables working as extra upper limits
 * - oversized steps running alone
 * - strict FIFO fairness (heavy step not starved by light arrivals)
 * - abort/timeout unblocking behind a head-of-line waiter
 * - copilot-sdk sharing the same worker memory pool
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CLAUDE_CODE_WEIGHT_MB,
  AGY_CLI_WEIGHT_MB,
  CODEX_CLI_WEIGHT_MB,
  OPENCODE_WEIGHT_MB,
  COPILOT_SDK_WEIGHT_MB,
  DEFAULT_CLI_WEIGHTS_MB,
  DEFAULT_WORKER_MEMORY_RESERVE_MB,
  parseCgroupMemoryLimitBytes,
  readContainerMemoryLimit,
  resolveCliWeightMb,
  resolveProviderMaxConcurrent,
  resolveCliMemoryBudget,
  createCliMemoryPool,
  createCliSlotQueue,
  sharedCliMemoryPool,
  getCliBudgetSnapshot,
  onCliBudgetChange,
  SLOT_WAIT_PROGRESS_INTERVAL_MS,
  __resetContainerMemoryLimitCache,
  type CliProvider,
} from '../../src/lib/nodes/universal/executors/cli-slot';
import {
  runCopilotSdkStep,
  __copilotSdkSlotsInUse,
  type CopilotSdkDependencies,
} from '../../src/lib/nodes/universal/executors/copilotSdkExecutor';
import {
  acquireSlot as acquireClaudeSlot,
  releaseSlot as releaseClaudeSlot,
  __claudeCodeSlotsInUse,
} from '../../src/lib/nodes/universal/executors/claudeCodeExecutor';

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

const ENV_KEYS = [
  'CLI_MEMORY_BUDGET_MB',
  'CLI_WORKER_RESERVE_MB',
  'CLAUDE_CODE_MEMORY_MB',
  'AGY_CLI_MEMORY_MB',
  'CODEX_CLI_MEMORY_MB',
  'OPENCODE_CLI_MEMORY_MB',
  'OPENCODE_MEMORY_MB',
  'COPILOT_SDK_MEMORY_MB',
  'CLAUDE_CODE_MAX_CONCURRENT',
  'AGY_CLI_MAX_CONCURRENT',
  'CODEX_CLI_MAX_CONCURRENT',
  'OPENCODE_CLI_MAX_CONCURRENT',
  'COPILOT_SDK_MAX_CONCURRENT',
  'REDBTN_RUN_DIR_ROOT',
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  sharedCliMemoryPool.resetForTests();
  __resetContainerMemoryLimitCache();
});

afterEach(() => {
  vi.useRealTimers();
  sharedCliMemoryPool.resetForTests();
  __resetContainerMemoryLimitCache();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

function makePool(budgetMb: number, envOverrides: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    CLI_MEMORY_BUDGET_MB: String(budgetMb),
    ...envOverrides,
  };
  const pool = createCliMemoryPool({ env: () => env });
  const queueFor = (provider: CliProvider) =>
    createCliSlotQueue({
      provider,
      pool,
      maxConcurrent: () => resolveProviderMaxConcurrent(provider, env),
      weightMb: () => resolveCliWeightMb(provider, env),
      queueTimeoutError: (waitMs, max) => {
        const err = new Error(`timeout ${provider} ${waitMs} ${max ?? 'budget'}`) as Error & { code: string };
        err.code = `${provider}_queue_timeout`;
        return err;
      },
    });
  return { pool, env, queueFor };
}

describe('cli-slot cgroup and budget resolution', () => {
  it('exposes named default weights and overrides each via env var', () => {
    expect(DEFAULT_CLI_WEIGHTS_MB).toEqual({
      'claude-code': CLAUDE_CODE_WEIGHT_MB,
      'agy-cli': AGY_CLI_WEIGHT_MB,
      'codex-cli': CODEX_CLI_WEIGHT_MB,
      opencode: OPENCODE_WEIGHT_MB,
      'copilot-sdk': COPILOT_SDK_WEIGHT_MB,
    });
    expect(CLAUDE_CODE_WEIGHT_MB).toBeGreaterThan(670);
    expect(CODEX_CLI_WEIGHT_MB).toBeGreaterThan(170);

    const env: NodeJS.ProcessEnv = {
      CLAUDE_CODE_MEMORY_MB: '820',
      AGY_CLI_MEMORY_MB: '250',
      CODEX_CLI_MEMORY_MB: '600',
      OPENCODE_CLI_MEMORY_MB: '320',
      COPILOT_SDK_MEMORY_MB: '510',
    };
    expect(resolveCliWeightMb('claude-code', env)).toBe(820);
    expect(resolveCliWeightMb('agy-cli', env)).toBe(250);
    expect(resolveCliWeightMb('codex-cli', env)).toBe(600);
    expect(resolveCliWeightMb('opencode', env)).toBe(320);
    expect(resolveCliWeightMb('copilot-sdk', env)).toBe(510);
    // Invalid values fall back to named constants
    expect(resolveCliWeightMb('claude-code', { CLAUDE_CODE_MEMORY_MB: '0' })).toBe(CLAUDE_CODE_WEIGHT_MB);
    expect(resolveCliWeightMb('agy-cli', { AGY_CLI_MEMORY_MB: 'abc' })).toBe(AGY_CLI_WEIGHT_MB);
  });

  it('parses cgroup v2, cgroup v1, max/sentinel values, and falls back to host RAM', () => {
    const host16g = 16 * GIB;
    expect(parseCgroupMemoryLimitBytes('max\n', host16g)).toBeNull();
    expect(parseCgroupMemoryLimitBytes('9223372036854771712\n', host16g)).toBeNull();
    expect(parseCgroupMemoryLimitBytes(String(3 * GIB) + '\n', host16g)).toBe(3 * GIB);

    const v2 = readContainerMemoryLimit({
      hostTotalBytes: () => host16g,
      readFileSync: (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return `${3 * GIB}\n`;
        throw new Error('ENOENT');
      },
    });
    expect(v2).toEqual({ limitBytes: 3 * GIB, source: 'cgroup-v2' });

    const v1 = readContainerMemoryLimit({
      hostTotalBytes: () => host16g,
      readFileSync: (p) => {
        if (p === '/sys/fs/cgroup/memory.max') return 'max\n';
        if (p === '/sys/fs/cgroup/memory/memory.limit_in_bytes') return `${4 * GIB}\n`;
        throw new Error('ENOENT');
      },
    });
    expect(v1).toEqual({ limitBytes: 4 * GIB, source: 'cgroup-v1' });

    const host = readContainerMemoryLimit({
      hostTotalBytes: () => host16g,
      readFileSync: () => {
        throw new Error('ENOENT');
      },
    });
    expect(host).toEqual({ limitBytes: host16g, source: 'host' });
  });

  it('derives budget as cgroup limit minus worker reserve and honors env overrides', () => {
    const reader = {
      hostTotalBytes: () => 32 * GIB,
      readFileSync: (p: string) => {
        if (p === '/sys/fs/cgroup/memory.max') return `${3072 * MIB}\n`;
        throw new Error('ENOENT');
      },
    };
    const derived = resolveCliMemoryBudget({}, reader);
    expect(derived).toEqual({
      budgetMb: 3072 - DEFAULT_WORKER_MEMORY_RESERVE_MB,
      reserveMb: DEFAULT_WORKER_MEMORY_RESERVE_MB,
      containerLimitMb: 3072,
      limitSource: 'cgroup-v2',
    });

    const customReserve = resolveCliMemoryBudget({ CLI_WORKER_RESERVE_MB: '800' }, reader);
    expect(customReserve.budgetMb).toBe(2272);

    const explicit = resolveCliMemoryBudget({ CLI_MEMORY_BUDGET_MB: '1500' }, reader);
    expect(explicit.budgetMb).toBe(1500);
    expect(explicit.limitSource).toBe('env');
  });
});

describe('cli-slot shared memory budget with mixed programs', () => {
  it('shares one budget across mixed CLI programs on a 3 GB worker (2048 MB budget)', async () => {
    const { pool, queueFor } = makePool(2048);
    const claude = queueFor('claude-code'); // 800
    const agy = queueFor('agy-cli'); // 350
    const codex = queueFor('codex-cli'); // 300
    const opencode = queueFor('opencode'); // 400

    await claude.acquire(undefined, 1000); // 800
    await claude.acquire(undefined, 1000); // 1600
    await agy.acquire(undefined, 1000); // 1950 (fits: 1950 <= 2048)

    expect(pool.snapshot().usedMb).toBe(1950);
    expect(pool.snapshot().availableMb).toBe(98);
    expect(pool.canFit('codex-cli')).toBe(false);
    expect(pool.canFit('agy-cli')).toBe(false);

    // Codex (300 MB) and opencode (400 MB) must wait (1950 + 300 > 2048)
    let codexAdmitted = false;
    let opencodeAdmitted = false;
    const codexWait = codex.acquire(undefined, 5000).then(() => {
      codexAdmitted = true;
    });
    const opencodeWait = opencode.acquire(undefined, 5000).then(() => {
      opencodeAdmitted = true;
    });

    await Promise.resolve();
    expect(codexAdmitted).toBe(false);
    expect(opencodeAdmitted).toBe(false);
    expect(pool.snapshot().queuedTotal).toBe(2);
    expect(pool.snapshot().queuedMb).toBe(700);

    // Releasing one Claude frees 800 MB -> used becomes 1150 MB -> Codex (300) fits (1450), opencode (400) also fits (1850)!
    claude.release();
    await Promise.all([codexWait, opencodeWait]);
    expect(codexAdmitted).toBe(true);
    expect(opencodeAdmitted).toBe(true);
    expect(pool.snapshot().usedMb).toBe(1850);
    expect(pool.snapshot().queuedTotal).toBe(0);

    claude.release();
    agy.release();
    codex.release();
    opencode.release();
    expect(pool.snapshot().usedMb).toBe(0);
    expect(pool.snapshot().activeTotal).toBe(0);
  });

  it('honors legacy *_MAX_CONCURRENT as an extra upper limit without blocking other programs', async () => {
    const { pool, queueFor } = makePool(2048, { CLAUDE_CODE_MAX_CONCURRENT: '1' });
    const claude = queueFor('claude-code'); // 800
    const agy = queueFor('agy-cli'); // 350

    await claude.acquire(undefined, 1000); // 800 used, 1/1 claude

    let claude2Admitted = false;
    const claude2Wait = claude.acquire(undefined, 5000).then(() => {
      claude2Admitted = true;
    });
    await Promise.resolve();
    expect(claude2Admitted).toBe(false);

    // Agy still runs in the remaining 1248 MB even though Claude2 is waiting on CLAUDE_CODE_MAX_CONCURRENT=1
    await agy.acquire(undefined, 1000);
    expect(agy.inUse()).toBe(1);
    expect(pool.snapshot().usedMb).toBe(1150);

    // Once Claude1 finishes, Claude2 takes the claude cap immediately alongside agy (350 + 800 = 1150 <= 2048)
    claude.release();
    await claude2Wait;
    expect(claude2Admitted).toBe(true);
    expect(claude.inUse()).toBe(1);
    expect(pool.snapshot().usedMb).toBe(1150);

    claude.release();
    agy.release();
    expect(pool.snapshot().usedMb).toBe(0);
  });

  it('runs a step larger than the whole budget alone', async () => {
    const { pool, queueFor } = makePool(500); // smaller than claude-code (800 MB)
    const claude = queueFor('claude-code');
    const agy = queueFor('agy-cli'); // 350 MB

    // Light step runs first
    await agy.acquire(undefined, 1000);
    expect(pool.snapshot().usedMb).toBe(350);

    // Oversized claude (800 > 500) must wait until activeTotal === 0
    let claudeAdmitted = false;
    const claudeWait = claude.acquire(undefined, 5000).then(() => {
      claudeAdmitted = true;
    });
    await Promise.resolve();
    expect(claudeAdmitted).toBe(false);

    // Releasing agy empties the pool -> claude runs alone
    agy.release();
    await claudeWait;
    expect(claudeAdmitted).toBe(true);
    expect(pool.snapshot().activeTotal).toBe(1);
    expect(pool.snapshot().usedMb).toBe(800);
    expect(pool.snapshot().availableMb).toBe(0);

    // While oversized claude is running, even a tiny step must wait
    let agy2Admitted = false;
    const agy2Wait = agy.acquire(undefined, 5000).then(() => {
      agy2Admitted = true;
    });
    await Promise.resolve();
    expect(agy2Admitted).toBe(false);

    claude.release();
    await agy2Wait;
    expect(agy2Admitted).toBe(true);
    agy.release();
  });

  it('keeps waiting fair so light steps never starve a queued heavy step', async () => {
    const { pool, queueFor } = makePool(1000);
    const claude = queueFor('claude-code'); // 700
    const agy = queueFor('agy-cli'); // 350

    // 1 agy active (350 MB used, 650 MB remaining)
    await agy.acquire(undefined, 1000);

    const order: string[] = [];
    // Heavy claude (700 MB) cannot fit yet (350 + 700 > 1000) -> queues at head
    const heavyWait = claude.acquire(undefined, 5000).then(() => order.push('claude'));

    // Two light agy steps arrive afterward; even though 350 + 350 <= 1000, they
    // MUST NOT overtake the queued heavy step.
    const light1Wait = agy.acquire(undefined, 5000).then(() => order.push('agy-1'));
    const light2Wait = agy.acquire(undefined, 5000).then(() => order.push('agy-2'));

    await Promise.resolve();
    expect(order).toEqual([]);
    expect(pool.snapshot().queuedTotal).toBe(3);

    // Active agy releases -> heavy claude is admitted FIRST (light ones still wait because 700 + 350 > 1000)
    agy.release();
    await heavyWait;
    expect(order).toEqual(['claude']);
    expect(pool.snapshot().activeTotal).toBe(1);

    // Heavy claude releases -> both waiting light agys fit together (350 + 350 = 700 <= 1000)
    claude.release();
    await Promise.all([light1Wait, light2Wait]);
    expect(order).toEqual(['claude', 'agy-1', 'agy-2']);

    agy.release();
    agy.release();
  });

  it('unblocks queued light steps immediately when a head-of-line heavy waiter aborts or times out', async () => {
    vi.useFakeTimers();
    const { queueFor } = makePool(1000);
    const claude = queueFor('claude-code'); // 700
    const agy = queueFor('agy-cli'); // 350

    await agy.acquire(undefined, 1000);

    const ac = new AbortController();
    const heavyAborted = claude.acquire(ac.signal, 60_000);
    let light1Done = false;
    const light1 = agy.acquire(undefined, 60_000).then(() => {
      light1Done = true;
    });

    await Promise.resolve();
    expect(light1Done).toBe(false);

    // Aborting the head heavy waiter immediately admits light1 (350 + 350 <= 1000)
    ac.abort();
    await expect(heavyAborted).rejects.toMatchObject({ name: 'AbortError' });
    await light1;
    expect(light1Done).toBe(true);

    // Now test timeout unblocking: 800 used, heavy2 queues, tiny (150) queues behind it
    const { queueFor: queueFor2 } = makePool(1000, { OPENCODE_CLI_MEMORY_MB: '150' });
    const claude2 = queueFor2('claude-code');
    const opencode2 = queueFor2('opencode');
    await claude2.acquire(undefined, 1000); // 800 used, 200 free

    const heavyTimedOut = claude2.acquire(undefined, 5_000);
    let tinyDone = false;
    const tiny = opencode2.acquire(undefined, 60_000).then(() => {
      tinyDone = true;
    });
    const assertion = expect(heavyTimedOut).rejects.toMatchObject({ code: 'claude-code_queue_timeout' });

    await vi.advanceTimersByTimeAsync(5_000);
    await assertion;
    await tiny;
    expect(tinyDone).toBe(true);

    claude2.release();
    opencode2.release();
    agy.release();
    agy.release();
  });

  it('emits progress heartbeats across mixed waiters and notifies change listeners', async () => {
    vi.useFakeTimers();
    const { pool, queueFor } = makePool(1000);
    const changes: number[] = [];
    const unsub = pool.onChange(() => changes.push(pool.snapshot().usedMb));

    const claude = queueFor('claude-code');
    const agy = queueFor('agy-cli');

    await claude.acquire(undefined, 1000); // 700
    const ticks: string[] = [];
    const waiting = agy.acquire(undefined, 10 * SLOT_WAIT_PROGRESS_INTERVAL_MS, (r) => ticks.push(r));

    await vi.advanceTimersByTimeAsync(2 * SLOT_WAIT_PROGRESS_INTERVAL_MS);
    expect(ticks).toEqual([
      'waiting for a CLI slot (1 ahead)',
      'waiting for a CLI slot (1 ahead)',
    ]);

    claude.release();
    await waiting;
    agy.release();
    unsub();

    expect(changes.length).toBeGreaterThanOrEqual(4);
    expect(changes[changes.length - 1]).toBe(0);
  });
});

describe('copilot-sdk shares the process-wide CLI memory pool', () => {
  it('blocks copilot-sdk on the shared budget held by claude-code and releases on completion', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-shared-budget-'));
    process.env.REDBTN_RUN_DIR_ROOT = root;
    process.env.CLI_MEMORY_BUDGET_MB = '1100'; // claude (800) + copilot (450) = 1250 > 1100

    let changeEvents = 0;
    const unsub = onCliBudgetChange(() => {
      changeEvents += 1;
    });

    const acquireLease = vi.fn(async () => ({
      startRenewal: vi.fn(),
      assertOwned: vi.fn(async () => true),
      release: vi.fn(async () => undefined),
    }));

    const deps: CopilotSdkDependencies = {
      acquireLease: acquireLease as never,
      startBridge: (async () => ({
        mcpConfig: { mcpServers: { redbtn: { command: process.execPath, args: ['/fake/bridge.js'], env: {} } } },
        toolNames: [],
        close: vi.fn(async () => undefined),
      })) as never,
      createClient: (() => ({
        start: vi.fn(async () => undefined),
        createSession: vi.fn(async () => ({
          sessionId: 'sess-1',
          on: vi.fn(() => () => undefined),
          sendAndWait: vi.fn(async () => ({ data: { content: 'done', model: 'gpt-5' } })),
          abort: vi.fn(async () => undefined),
          disconnect: vi.fn(async () => undefined),
        })),
        stop: vi.fn(async () => []),
        forceStop: vi.fn(async () => undefined),
      })) as never,
    };

    try {
      await acquireClaudeSlot(undefined, 1000);
      expect(__claudeCodeSlotsInUse()).toBe(1);
      expect(getCliBudgetSnapshot().usedMb).toBe(CLAUDE_CODE_WEIGHT_MB);

      // Start copilot-sdk while claude holds 700/1000 MB -> must wait before taking a fleet lease
      const copilotPromise = runCopilotSdkStep({
        config: { outputField: 'data.answer', userPrompt: 'hi', tools: [], timeoutMs: 10_000 } as never,
        state: { runId: 'run-cop-1', data: {} },
        neuronCfg: {
          provider: 'copilot-sdk',
          model: 'gpt-5',
          secretName: 'COPILOT_GITHUB_TOKEN',
          apiKey: 'fake-token-1234',
        },
        neuronId: 'copilot-gpt-5',
        callRunId: 'run-cop-1',
        abortSignal: undefined,
        emitUsage: vi.fn(),
        dependencies: deps,
      });

      await new Promise((r) => setTimeout(r, 30));
      expect(acquireLease).not.toHaveBeenCalled();
      expect(getCliBudgetSnapshot().queuedTotal).toBe(1);

      // Releasing claude admits copilot-sdk, which then acquires the lease, finishes, and frees its slot
      releaseClaudeSlot();
      const out = await copilotPromise;
      expect(out['data.answer']).toBe('done');
      expect(acquireLease).toHaveBeenCalledTimes(1);
      expect(__copilotSdkSlotsInUse()).toBe(0);
      expect(getCliBudgetSnapshot().usedMb).toBe(0);
      expect(changeEvents).toBeGreaterThan(0);
    } finally {
      unsub();
      while (__claudeCodeSlotsInUse() > 0) releaseClaudeSlot();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
