/**
 * Worker-wide CLI memory budget and fair slot queue shared by all five CLI
 * executors (claude-code, agy-cli, codex-cli, opencode, copilot-sdk).
 *
 * All CLI child processes compete for the same container memory limit. Each
 * program carries a default weight in MB (overridable by env var), and the
 * shared budget is the container's cgroup memory limit minus a reserve for the
 * worker process itself (or CLI_MEMORY_BUDGET_MB when set explicitly).
 *
 * Legacy *_MAX_CONCURRENT env vars still work as optional per-program upper
 * limits on top of the shared memory budget. A step heavier than the whole
 * budget still runs, alone, once the pool is idle. Memory waiters are served
 * in strict FIFO order so lighter arrivals cannot starve a heavy step.
 */

import * as fs from 'fs';
import * as os from 'os';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyObject = Record<string, any>;

/**
 * How often a queued step says it is still queued so the run-level progress
 * watchdog (30-minute idle window) knows the run is alive while waiting.
 */
export const SLOT_WAIT_PROGRESS_INTERVAL_MS = 60 * 1000;

/**
 * Below this wait duration, a step did not meaningfully queue.
 */
export const SLOT_ADMISSION_LOG_THRESHOLD_MS = 1000;

export const CLI_PROVIDERS = [
  'claude-code',
  'agy-cli',
  'codex-cli',
  'opencode',
  'copilot-sdk',
] as const;

export type CliProvider = (typeof CLI_PROVIDERS)[number];

const CLI_PROVIDER_SET: ReadonlySet<string> = new Set(CLI_PROVIDERS);

export function isCliProvider(value: unknown): value is CliProvider {
  return typeof value === 'string' && CLI_PROVIDER_SET.has(value);
}

/**
 * Default memory weights in MB per CLI program (child process plus stdio MCP
 * bridge shim). Sized with headroom above measured production peaks (Claude
 * peaks around 670 MB resident; Codex peaks around 170 MB resident on a small
 * prompt). On a 3 GB worker with a 1024 MB reserve (2048 MB shared budget),
 * two Claude children (1600 MB) plus one lighter CLI (300 to 400 MB) fit
 * cleanly, while three Claude children (2400 MB) or 2+2+2 mixed CLIs cannot
 * overload the container.
 */
export const CLAUDE_CODE_WEIGHT_MB = 800;
export const AGY_CLI_WEIGHT_MB = 350;
export const CODEX_CLI_WEIGHT_MB = 300;
export const OPENCODE_WEIGHT_MB = 400;
export const COPILOT_SDK_WEIGHT_MB = 450;

export const DEFAULT_CLI_WEIGHTS_MB: Readonly<Record<CliProvider, number>> = Object.freeze({
  'claude-code': CLAUDE_CODE_WEIGHT_MB,
  'agy-cli': AGY_CLI_WEIGHT_MB,
  'codex-cli': CODEX_CLI_WEIGHT_MB,
  opencode: OPENCODE_WEIGHT_MB,
  'copilot-sdk': COPILOT_SDK_WEIGHT_MB,
});

/** Memory reserved for the Node worker process and non-CLI runs (MB). */
export const DEFAULT_WORKER_MEMORY_RESERVE_MB = 1024;

export const CLI_WEIGHT_ENV_VARS: Readonly<Record<CliProvider, readonly string[]>> = Object.freeze({
  'claude-code': ['CLAUDE_CODE_MEMORY_MB'],
  'agy-cli': ['AGY_CLI_MEMORY_MB'],
  'codex-cli': ['CODEX_CLI_MEMORY_MB'],
  opencode: ['OPENCODE_CLI_MEMORY_MB', 'OPENCODE_MEMORY_MB'],
  'copilot-sdk': ['COPILOT_SDK_MEMORY_MB'],
});

export const CLI_MAX_CONCURRENT_ENV_VARS: Readonly<Record<CliProvider, string>> = Object.freeze({
  'claude-code': 'CLAUDE_CODE_MAX_CONCURRENT',
  'agy-cli': 'AGY_CLI_MAX_CONCURRENT',
  'codex-cli': 'CODEX_CLI_MAX_CONCURRENT',
  opencode: 'OPENCODE_CLI_MAX_CONCURRENT',
  'copilot-sdk': 'COPILOT_SDK_MAX_CONCURRENT',
});

export type CliBudgetLimitSource = 'env' | 'cgroup-v2' | 'cgroup-v1' | 'host';

export interface ContainerMemoryLimit {
  limitBytes: number;
  source: Exclude<CliBudgetLimitSource, 'env'>;
}

export interface CliMemoryBudgetInfo {
  budgetMb: number;
  reserveMb: number;
  containerLimitMb: number;
  limitSource: CliBudgetLimitSource;
}

export interface CliBudgetSnapshot extends CliMemoryBudgetInfo {
  usedMb: number;
  availableMb: number;
  activeTotal: number;
  queuedTotal: number;
  queuedMb: number;
  activeByProvider: Record<CliProvider, number>;
  weightsMb: Record<CliProvider, number>;
  providerCaps: Partial<Record<CliProvider, number>>;
}

export interface CgroupMemoryReader {
  readFileSync?: (filePath: string) => string;
  hostTotalBytes?: () => number;
}

const CGROUP_V2_MEMORY_MAX = '/sys/fs/cgroup/memory.max';
const CGROUP_V1_MEMORY_LIMIT = '/sys/fs/cgroup/memory/memory.limit_in_bytes';
const CGROUP_CACHE_TTL_MS = 5_000;
const BYTES_PER_MB = 1024 * 1024;

let cachedContainerLimit: { value: ContainerMemoryLimit; at: number } | null = null;

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseNonNegativeInt(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * Parse a cgroup v2 (`memory.max`) or v1 (`memory.limit_in_bytes`) value.
 * Returns null for "max", non-numeric content, or huge sentinel values that
 * are at or above host total memory.
 */
export function parseCgroupMemoryLimitBytes(raw: string, hostTotalBytes: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === 'max') return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const bytes = Number(trimmed);
  if (!Number.isSafeInteger(bytes) || bytes <= 0) return null;
  if (hostTotalBytes > 0 && bytes >= hostTotalBytes) return null;
  return bytes;
}

/**
 * Detect the container memory limit from cgroup v2, then cgroup v1, falling
 * back to host total memory when uncapped or outside Linux containers.
 */
export function readContainerMemoryLimit(reader?: CgroupMemoryReader): ContainerMemoryLimit {
  const now = Date.now();
  if (!reader && cachedContainerLimit && now - cachedContainerLimit.at < CGROUP_CACHE_TTL_MS) {
    return cachedContainerLimit.value;
  }

  const hostTotalBytes = reader?.hostTotalBytes ? reader.hostTotalBytes() : os.totalmem();
  const readText = (filePath: string): string | null => {
    try {
      return reader?.readFileSync
        ? reader.readFileSync(filePath)
        : fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
  };

  let result: ContainerMemoryLimit = { limitBytes: hostTotalBytes, source: 'host' };

  const v2Raw = readText(CGROUP_V2_MEMORY_MAX);
  if (v2Raw !== null) {
    const parsed = parseCgroupMemoryLimitBytes(v2Raw, hostTotalBytes);
    if (parsed !== null) {
      result = { limitBytes: parsed, source: 'cgroup-v2' };
    }
  }

  if (result.source === 'host') {
    const v1Raw = readText(CGROUP_V1_MEMORY_LIMIT);
    if (v1Raw !== null) {
      const parsed = parseCgroupMemoryLimitBytes(v1Raw, hostTotalBytes);
      if (parsed !== null) {
        result = { limitBytes: parsed, source: 'cgroup-v1' };
      }
    }
  }

  if (!reader) {
    cachedContainerLimit = { value: result, at: now };
  }
  return result;
}

/** Clear cached cgroup limit (test helper). */
export function __resetContainerMemoryLimitCache(): void {
  cachedContainerLimit = null;
}

/** Resolve one CLI program's weight in MB from env or its named default. */
export function resolveCliWeightMb(
  provider: CliProvider,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const envVars = CLI_WEIGHT_ENV_VARS[provider];
  for (const name of envVars) {
    const parsed = parsePositiveInt(env[name]);
    if (parsed !== undefined) return parsed;
  }
  return DEFAULT_CLI_WEIGHTS_MB[provider];
}

/**
 * Resolve optional legacy per-program count cap (`*_MAX_CONCURRENT`).
 * Returns undefined when unset so the shared memory budget is the primary limit.
 */
export function resolveProviderMaxConcurrent(
  provider: CliProvider,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  return parsePositiveInt(env[CLI_MAX_CONCURRENT_ENV_VARS[provider]]);
}

/**
 * Compute the worker's shared CLI memory budget in MB.
 *
 * Precedence:
 *   1. CLI_MEMORY_BUDGET_MB (explicit override)
 *   2. Container cgroup limit (v2, then v1) minus CLI_WORKER_RESERVE_MB
 *   3. Host os.totalmem() minus CLI_WORKER_RESERVE_MB
 */
export function resolveCliMemoryBudget(
  env: NodeJS.ProcessEnv = process.env,
  reader?: CgroupMemoryReader,
): CliMemoryBudgetInfo {
  const reserveMb = parseNonNegativeInt(env.CLI_WORKER_RESERVE_MB) ?? DEFAULT_WORKER_MEMORY_RESERVE_MB;
  const explicitBudgetMb = parseNonNegativeInt(env.CLI_MEMORY_BUDGET_MB);
  if (explicitBudgetMb !== undefined) {
    return {
      budgetMb: explicitBudgetMb,
      reserveMb,
      containerLimitMb: explicitBudgetMb + reserveMb,
      limitSource: 'env',
    };
  }
  const container = readContainerMemoryLimit(reader);
  const containerLimitMb = Math.max(0, Math.floor(container.limitBytes / BYTES_PER_MB));
  return {
    budgetMb: Math.max(0, containerLimitMb - reserveMb),
    reserveMb,
    containerLimitMb,
    limitSource: container.source,
  };
}

export interface CliSlotQueueOptions {
  /** Provider name, used in abort messages and shared pool accounting. */
  provider: CliProvider;
  /**
   * Optional per-program count cap, read at acquire time. Returns undefined
   * when no per-program cap is configured.
   */
  maxConcurrent?: () => number | undefined;
  /** Optional weight resolver in MB. Defaults to resolveCliWeightMb(provider). */
  weightMb?: () => number;
  /**
   * Provider-specific error thrown when waiting runs out of time.
   * `maxConcurrent` is undefined when the wait was bounded by memory budget
   * rather than an explicit *_MAX_CONCURRENT cap.
   */
  queueTimeoutError: (maxWaitMs: number, maxConcurrent: number | undefined) => Error;
  /** Optional pool override (test isolation). Defaults to sharedCliMemoryPool. */
  pool?: CliMemoryPool;
}

export interface CliSlotQueue {
  acquire(
    abortSignal: AbortSignal | undefined,
    maxWaitMs: number,
    onWaiting?: (reason: string) => void,
  ): Promise<void>;
  release(): void;
  /** Current occupancy for this provider. */
  inUse(): number;
}

export interface CliMemoryPoolOptions {
  env?: () => NodeJS.ProcessEnv;
  reader?: CgroupMemoryReader;
  resolveBudget?: () => CliMemoryBudgetInfo;
  resolveWeightMb?: (provider: CliProvider) => number;
  resolveProviderCap?: (provider: CliProvider) => number | undefined;
}

interface WaiterEntry {
  provider: CliProvider;
  weightMb: number;
  maxConcurrent: () => number | undefined;
  admit: () => void;
}

export interface CliMemoryPool {
  acquire(args: {
    provider: CliProvider;
    weightMb: number;
    maxConcurrent: () => number | undefined;
    queueTimeoutError: (maxWaitMs: number, maxConcurrent: number | undefined) => Error;
    abortSignal: AbortSignal | undefined;
    maxWaitMs: number;
    onWaiting?: (reason: string) => void;
  }): Promise<void>;
  release(provider: CliProvider): void;
  inUse(provider?: CliProvider): number;
  canFit(provider: CliProvider, weightMb?: number, maxConcurrentOverride?: number | undefined): boolean;
  snapshot(): CliBudgetSnapshot;
  onChange(listener: () => void): () => void;
  resetForTests(): void;
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function emptyProviderCounts(): Record<CliProvider, number> {
  return {
    'claude-code': 0,
    'agy-cli': 0,
    'codex-cli': 0,
    opencode: 0,
    'copilot-sdk': 0,
  };
}

/**
 * Create a shared memory-budget pool for CLI steps. Production uses the module
 * singleton `sharedCliMemoryPool`; tests can construct isolated instances.
 */
export function createCliMemoryPool(options: CliMemoryPoolOptions = {}): CliMemoryPool {
  const getEnv = options.env ?? (() => process.env);
  const getBudget = options.resolveBudget ?? (() => resolveCliMemoryBudget(getEnv(), options.reader));
  const getWeight = options.resolveWeightMb ?? ((p: CliProvider) => resolveCliWeightMb(p, getEnv()));
  const getCap = options.resolveProviderCap ?? ((p: CliProvider) => resolveProviderMaxConcurrent(p, getEnv()));

  const heldWeightsByProvider = new Map<CliProvider, number[]>();
  const waiters: WaiterEntry[] = [];
  const listeners = new Set<() => void>();
  let activeTotal = 0;
  let usedMb = 0;

  const providerCount = (provider: CliProvider): number =>
    heldWeightsByProvider.get(provider)?.length ?? 0;

  const isProviderCapFull = (provider: CliProvider, cap: number | undefined): boolean =>
    typeof cap === 'number' && Number.isFinite(cap) && cap > 0 && providerCount(provider) >= cap;

  const canAdmitNow = (
    provider: CliProvider,
    weightMb: number,
    cap: number | undefined,
    budgetMb: number,
  ): { ok: true } | { ok: false; reason: 'provider-cap' | 'memory' } => {
    if (isProviderCapFull(provider, cap)) {
      return { ok: false, reason: 'provider-cap' };
    }
    if (weightMb > budgetMb) {
      return activeTotal === 0 ? { ok: true } : { ok: false, reason: 'memory' };
    }
    return usedMb + weightMb <= budgetMb ? { ok: true } : { ok: false, reason: 'memory' };
  };

  const recordAcquire = (provider: CliProvider, weightMb: number): void => {
    let list = heldWeightsByProvider.get(provider);
    if (!list) {
      list = [];
      heldWeightsByProvider.set(provider, list);
    }
    list.push(weightMb);
    activeTotal += 1;
    usedMb += weightMb;
  };

  const notify = (): void => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* a listener failure must never break slot accounting */
      }
    }
  };

  const hasMemoryBlockedWaiter = (): boolean => {
    for (const waiter of waiters) {
      if (!isProviderCapFull(waiter.provider, waiter.maxConcurrent())) {
        return true;
      }
    }
    return false;
  };

  const drainWaiters = (): boolean => {
    let changed = false;
    let index = 0;
    while (index < waiters.length) {
      const entry = waiters[index]!;
      const budgetMb = getBudget().budgetMb;
      const check = canAdmitNow(entry.provider, entry.weightMb, entry.maxConcurrent(), budgetMb);
      if (check.ok) {
        waiters.splice(index, 1);
        recordAcquire(entry.provider, entry.weightMb);
        entry.admit();
        changed = true;
        continue;
      }
      if (check.reason === 'memory') {
        // Strict FIFO for memory: do not let later light steps jump past a
        // heavy step that is already waiting for memory.
        break;
      }
      // Blocked solely by its own provider cap; another provider that fits may proceed.
      index += 1;
    }
    return changed;
  };

  return {
    inUse(provider?: CliProvider): number {
      if (provider) return providerCount(provider);
      return activeTotal;
    },

    canFit(
      provider: CliProvider,
      weightMb?: number,
      maxConcurrentOverride?: number | undefined,
    ): boolean {
      if (hasMemoryBlockedWaiter()) return false;
      const budgetMb = getBudget().budgetMb;
      const weight = weightMb ?? getWeight(provider);
      const cap = maxConcurrentOverride !== undefined ? maxConcurrentOverride : getCap(provider);
      return canAdmitNow(provider, weight, cap, budgetMb).ok;
    },

    snapshot(): CliBudgetSnapshot {
      const budget = getBudget();
      const activeByProvider = emptyProviderCounts();
      const weightsMb = emptyProviderCounts();
      const providerCaps: Partial<Record<CliProvider, number>> = {};
      for (const provider of CLI_PROVIDERS) {
        activeByProvider[provider] = providerCount(provider);
        weightsMb[provider] = getWeight(provider);
        const cap = getCap(provider);
        if (cap !== undefined) providerCaps[provider] = cap;
      }
      let queuedMb = 0;
      for (const waiter of waiters) queuedMb += waiter.weightMb;
      return {
        ...budget,
        usedMb,
        availableMb: Math.max(0, budget.budgetMb - usedMb),
        activeTotal,
        queuedTotal: waiters.length,
        queuedMb,
        activeByProvider,
        weightsMb,
        providerCaps,
      };
    },

    onChange(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    release(provider: CliProvider): void {
      const list = heldWeightsByProvider.get(provider);
      if (list && list.length > 0) {
        const releasedWeight = list.shift()!;
        activeTotal = Math.max(0, activeTotal - 1);
        usedMb = Math.max(0, usedMb - releasedWeight);
      }
      drainWaiters();
      notify();
    },

    async acquire(args): Promise<void> {
      const { provider, weightMb, maxConcurrent, queueTimeoutError, abortSignal, maxWaitMs, onWaiting } = args;
      if (abortSignal?.aborted) {
        throw abortError(`Run aborted before ${provider} slot acquired`);
      }

      const budgetMb = getBudget().budgetMb;
      if (!hasMemoryBlockedWaiter() && canAdmitNow(provider, weightMb, maxConcurrent(), budgetMb).ok) {
        recordAcquire(provider, weightMb);
        notify();
        return;
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: NodeJS.Timeout | null = null;
        let progressTimer: NodeJS.Timeout | null = null;

        const stopProgress = () => {
          if (progressTimer) clearInterval(progressTimer);
          progressTimer = null;
        };

        const unqueue = () => {
          const idx = waiters.indexOf(entry);
          if (idx >= 0) waiters.splice(idx, 1);
          if (timer) clearTimeout(timer);
          stopProgress();
        };

        const onAbort = () => {
          if (settled) return;
          settled = true;
          unqueue();
          // Removing a head-of-line waiter may unblock lighter waiters behind it.
          drainWaiters();
          notify();
          reject(abortError(`Run aborted while queued for a ${provider} slot`));
        };

        const entry: WaiterEntry = {
          provider,
          weightMb,
          maxConcurrent,
          admit(): void {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            stopProgress();
            abortSignal?.removeEventListener('abort', onAbort);
            resolve();
          },
        };

        if (onWaiting) {
          progressTimer = setInterval(() => {
            const queuedAhead = Math.max(0, waiters.indexOf(entry));
            try {
              onWaiting(`waiting for a CLI slot (${activeTotal + queuedAhead} ahead)`);
            } catch {
              /* a heartbeat that cannot be reported must not break the queue */
            }
          }, SLOT_WAIT_PROGRESS_INTERVAL_MS);
          progressTimer.unref?.();
        }

        if (Number.isFinite(maxWaitMs)) timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          unqueue();
          abortSignal?.removeEventListener('abort', onAbort);
          // Removing a timed-out head waiter may unblock waiters behind it.
          drainWaiters();
          notify();
          reject(queueTimeoutError(maxWaitMs, maxConcurrent()));
        }, maxWaitMs);
        timer?.unref?.();

        waiters.push(entry);
        abortSignal?.addEventListener('abort', onAbort, { once: true });
        notify();
      });
    },

    resetForTests(): void {
      heldWeightsByProvider.clear();
      waiters.length = 0;
      activeTotal = 0;
      usedMb = 0;
      cachedContainerLimit = null;
    },
  };
}

/** Process-wide shared memory pool used by all five CLI executors. */
export const sharedCliMemoryPool: CliMemoryPool = createCliMemoryPool();

export function getCliBudgetSnapshot(): CliBudgetSnapshot {
  return sharedCliMemoryPool.snapshot();
}

export function canFitCliProvider(provider: CliProvider, weightMb?: number): boolean {
  return sharedCliMemoryPool.canFit(provider, weightMb);
}

export function onCliBudgetChange(listener: () => void): () => void {
  return sharedCliMemoryPool.onChange(listener);
}

/** Build a provider handle backed by the worker's shared CLI memory pool. */
export function createCliSlotQueue(options: CliSlotQueueOptions): CliSlotQueue {
  const {
    provider,
    maxConcurrent = () => resolveProviderMaxConcurrent(provider),
    weightMb = () => resolveCliWeightMb(provider),
    queueTimeoutError,
    pool = sharedCliMemoryPool,
  } = options;

  return {
    inUse(): number {
      return pool.inUse(provider);
    },

    release(): void {
      pool.release(provider);
    },

    async acquire(
      abortSignal: AbortSignal | undefined,
      maxWaitMs: number,
      onWaiting?: (reason: string) => void,
    ): Promise<void> {
      return pool.acquire({
        provider,
        weightMb: weightMb(),
        maxConcurrent,
        queueTimeoutError,
        abortSignal,
        maxWaitMs,
        onWaiting,
      });
    },
  };
}

/**
 * Shared `onWaiting` callback passed by CLI executors so queued runs keep
 * their progress heartbeat alive via `RunPublisher.nodeProgress`.
 */
export function slotWaitReporter(args: {
  publisher: AnyObject | undefined;
  currentNodeId: () => string | undefined;
  stepId: string;
  runId: string;
  logPrefix: string;
}): ((reason: string) => void) | undefined {
  const { publisher, currentNodeId, stepId, runId, logPrefix } = args;
  if (!publisher?.nodeProgress) return undefined;
  return (reason: string) => {
    const nodeId = currentNodeId() || stepId;
    void Promise.resolve(
      publisher.nodeProgress(nodeId, reason, { data: { stepId, phase: 'queued' } }),
    ).catch((err: unknown) => {
      console.warn(`[${logPrefix}] queued-progress publish failed for run ${runId}:`, err);
    });
  };
}

/**
 * Log one line when a step actually queued past the threshold.
 */
export function logSlotAdmission(logPrefix: string, stepId: string, queuedMs: number): void {
  if (queuedMs <= SLOT_ADMISSION_LOG_THRESHOLD_MS) return;
  console.warn(`[${logPrefix}] step '${stepId}' admitted after ${queuedMs} ms waiting for a CLI slot`);
}
