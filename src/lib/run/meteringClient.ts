/**
 * Process-singleton redToken metering bundle.
 *
 * One `UsageEventPublisher` (XADD to `usage:events`) + the per-surface clients,
 * shared across every run in this worker process (publishing is stateless
 * fire-and-forget). Lazily built on first run via `getOrCreateMeteringClient`.
 *
 * Two access patterns:
 *  - Within a run, executors resolve the bundle off the run context via
 *    `getMeteringClient(state)` (see contextLookup.ts) — that path also carries
 *    the bundle for unit tests / direct callers.
 *  - Outside a run (environment sessions closing on idle/shutdown, etc.), use
 *    `getProcessMeteringClient()` — it returns the already-built bundle without
 *    needing run state or a redis handle. Returns null until the first run has
 *    initialised it; callers must treat it as optional + fail-safe.
 *
 * Metering is strictly optional: any failure here is swallowed and disables
 * metering for the process — it must never affect a run.
 */
import type { NeuronUsageEvent, RecordNeuronCallInput, UsageEventInput } from '@redbtn/redtoken';
import { extractTokenBreakdown, partsOfTotals } from '../neurons/token-breakdown';
import { channelKey } from '../channel';

/**
 * The org stamp a run carries (Step 3 of the org ownership program,
 * shape shared with @redbtn/redtoken 0.0.9's OrgStamp plus the webapp
 * resolver's actingOrgId and identityId fields). Server set only: the
 * worker resolves it from server side records and passes it on
 * RunOptions; a caller supplied field is never copied into it.
 */
export interface RunOrgStamp {
  orgId?: string;
  actingOrgId?: string;
  identityId?: string;
  seatKind?: 'org';
  seatId?: string;
  seatedBy?: string | null;
  onBehalfOf?: string;
  billedTo?: string;
  seatTier?: string;
}

/**
 * Wrap a metering bundle so every record call on its surface clients
 * carries the run's org stamp. With no stamp (or no bundle) the bundle
 * is returned untouched, so unstamped runs emit byte identical events
 * to today. With a stamp, the wrapper returns a shallow copy whose
 * neuron, tool, and resource clients inject `orgStamp` into the input
 * object of their record methods; the underlying clients and publisher
 * are shared and unmodified.
 */
export function withOrgStamp(bundle: any, stamp?: RunOrgStamp | null): any {
  if (!bundle || !stamp || (!stamp.orgId && !stamp.actingOrgId)) return bundle;
  const wrapClient = (client: any) => {
    if (!client || typeof client !== 'object') return client;
    return new Proxy(client, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value === 'function' && typeof prop === 'string' && prop.startsWith('record')) {
          return (...args: any[]) => {
            if (args[0] && typeof args[0] === 'object' && !args[0].orgStamp) {
              args[0] = { ...args[0], orgStamp: stamp };
            }
            return value.apply(target, args);
          };
        }
        return value;
      },
    });
  };
  return {
    ...bundle,
    neuron: wrapClient(bundle.neuron),
    tool: wrapClient(bundle.tool),
    resource: wrapClient(bundle.resource),
  };
}

let _meteringClient: any = null;
let _meteringInitTried = false;

export function getOrCreateMeteringClient(redis: any): any {
  if (_meteringInitTried) return _meteringClient;
  // Don't latch on a missing redis — a later run with a real handle should still
  // get to initialise (otherwise a single early run without redis permanently
  // disables metering for the process).
  if (!redis) return null;
  _meteringInitTried = true;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const {
      UsageEventPublisher,
      NeuronMeteringClient,
      ToolMeteringClient,
      ResourceMeteringClient,
      USAGE_EVENTS_STREAM = 'usage:events',
    } = require('@redbtn/redtoken');
    const publisher = new UsageEventPublisher(redis, { streamKey: channelKey(USAGE_EVENTS_STREAM) });
    publisher.on?.('error', (err: unknown) => console.warn('[metering] publish error (non-fatal):', err));
    // A bundle of per-surface clients sharing one publisher. Executors reach the
    // surface they emit for: neuron (LLM), tool (native/MCP incl. scrape/search/
    // tts/stt/storage ops), resource (compute per-node, stream/env sessions, …).
    _meteringClient = {
      publisher,
      neuron: {
        recordNeuronCall(input: RecordNeuronCallInput) {
          // redToken 0.0.8 selects only the totals and serializes during publish.
          // Scope the adapter to this call so concurrent runs share no counters.
          const breakdown = extractTokenBreakdown(input.providerResponse);
          const client = new NeuronMeteringClient({
            publish(event: UsageEventInput) {
              const totals = event.payload as NeuronUsageEvent;
              return publisher.publish({ ...event, payload: { ...totals, ...partsOfTotals(breakdown, totals) } });
            },
          });
          return client.recordNeuronCall(input);
        },
      },
      tool: new ToolMeteringClient(publisher),
      resource: new ResourceMeteringClient(publisher),
    };
    console.log('[metering] redToken usage metering initialised (neuron + tool + compute + sessions)');
  } catch (err) {
    console.warn('[metering] init failed — usage metering disabled (non-fatal):', err);
    _meteringClient = null;
  }
  return _meteringClient;
}

/**
 * The already-built process metering bundle, or null if no run has initialised
 * it yet (or init failed). Does NOT build it — that's `getOrCreateMeteringClient`'s
 * job, called once per process at run start.
 */
export function getProcessMeteringClient(): any {
  return _meteringClient;
}
