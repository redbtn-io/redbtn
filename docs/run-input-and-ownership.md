# Run input and ownership contract

## Enqueuing a run

Keep original configuration and runtime data separate up to `enrichInput`.
`TriggeredRun` and `EnrichInputOptions` have one new optional field,
`storedInput?: Record<string, unknown>`, beside `input`. Only the trusted
producer sets it. Build the job by selecting fields explicitly. Never spread
a request into job options or read provenance from the payload.

```ts
const job = {
  runId, userId: ownerUserId, graphId, automationId, trigger,
  storedInput: { ...automation.defaultInput, ...automation.inputMapping },
  input: runtimeFields,
}
```

This example assumes both configuration objects are original owner-authored
literals. A field computed from an event, expression, state change, form or
request belongs in `input`, even if its destination key comes from a stored
mapping. If a single string mixes sources, send the whole result as data.
Keep the existing precedence among stored layers.
Remove a stored field from the runtime merge only by splitting at the source, never by comparing its text. For any field whose
provenance was lost, send its final value only in `input`. A raw key always
wins, even for equal strings or null, and suppresses lookup of the shadowed
placeholder. Do not send a second, flattened copy in `input`.

The engine merges graph schema defaults, conversation graph inputs, the
verified automation's stored mapping, explicit stored input, then runtime
input, in increasing priority. Only the mapping and explicit stored input
can expand top-level secret and state placeholders. Conversation and schema
values have no per-field authorship proof here. Exact state references keep
their native types. Substitution results are final. Explicit automation
secret names and graph and parser configuration references still populate
the secret map with the existing owner, caller and organization rules.

## Producer changes in redbtn-io/webapp

The following inventory uses the contracts in this package and the supplied
route review. The web app and worker sources are separate checkouts. In
particular the package does not identify the state and event producer files
or document a distinct state-trigger job layout.

| Path | Current handoff and required split |
| --- | --- |
| Manual/API automation and native `trigger_automation` | `src/app/api/automations/[automationId]/trigger/route.ts`, `src/lib/automations/trigger.ts` and `buildRunInputForAutomation` combine defaults, mappings and request overrides. Split before merging. Put stored defaults and literal mappings in `storedInput`. Keep body input, card text, form values and model-supplied arguments in `input`. Preserve the model-driven flag. |
| Chat and dispatch | In `run-conversation-agent.ts` and the chat dispatch route, use only the executing agent owner's verified saved inputs as `storedInput`. For saved node parameters use `storedInput._configOverrides`. Enforce owner-only edits and verify authorship before marking historical values. Keep messages, history, request `graphInputs`, attachments and other participants' fields in `input`. Never infer authorship from the conversation ID. |
| Webhooks and adapters | Keep payload, headers, query, email, Discord and values extracted from them in `input`. Separate literal automation defaults before composing the payload. Keep trigger metadata separate. |
| Cron, interval and delayed jobs | Split at schedule creation or reload the owner's original configuration when firing. Keep timestamps, runtime overrides and previously materialized job values in `input`. Refresh repeatable job templates. A schedule alone establishes no field provenance. |
| State changes and event subscriptions | Treat changed values, old and new state, event data, source metadata and derived fields as runtime data. Only separately loaded owner configuration goes in `storedInput`. Legacy event triggers normalize to webhook. |
| Stream startup and tool calls | `src/app/api/streams/[streamId]/sessions/route.ts` stores metadata as trigger data. Keep creator input, session data and tool `call.args` separate from stored stream defaults in `src/lib/streams/session-manager.ts` (`runStartupGraph` and `dispatchToolCall`). Today the startup graph receives a freshly built input and tool calls receive arguments plus session metadata. Neither currently spreads trigger data. |
| All queue producers | Add the sibling to `SubmitRunJobOptions` and serialize it in `submitRunJob` in `src/lib/queue/client.ts`. Carry it through retries, delayed jobs and recovery. Keep user, delegation, org identity, trigger and graph selection server-controlled. |

For authenticated hub images, verify that the sender can supply the specific
attachment to this run. Send those IDs separately as server-only
`authorizedAttachmentIds?: string[]`. Check the canonical ID in the hub URL,
including when both an ID and a URL exist. The hub still checks the run
owner at fetch time. Omit unverified IDs. Inline data and external image
URLs require no internal file read.

## Consumer changes in redbtn-io/redworker

Update the job type and the run processor (referenced here as
`processors/run.ts`), including graph and automation processor paths.
When constructing `fullInput`, merge `webhookPayload`, `eventData` and other
runtime fields only into `input`. Forward the original `job.data.storedInput`
separately to `enrichInput`. Use the returned input once for `run`. The low-level `run` entry point expects enriched engine input. Never pass an unsanitized request to it. Forward
the verified attachment list as `RunOptions.authorizedAttachmentIds`.
Retain the current identity gates and the separate secrets, connection and
organization options. Preserve both bags on retry. Never infer configuration
from job kind, keys, value equality or an old merged job.

In-process subgraphs bypass queue enrichment. `graphExecutor.ts` passes
parent data or maps paths and adds runtime input from `parserExecutor.ts`
and `tool-resolver.ts`. Keep graph-step configuration separate. The native
`invoke-graph.ts` calls `run` directly in both wait modes. Neither route
re-expands arguments. `workspace-task.ts` builds a fixed child input.
Keep model-origin restrictions and delegated identities intact.

## Dispatch outside a graph

The engine binds the server-provided run options for the lifetime of a
graph. Tools use the owner for data and model access and the selected
connection principal for connections, environments and workspaces. Keep
the secret selection and organization stamp alongside those subjects.

For direct native calls from the hub, streams or scheduled jobs, pass the
authenticated publisher as NativeToolContext.publisher. Its user property
identifies the owner. A dispatcher that suppresses progress can supply the
registered run ID on the context. For standalone executors and asynchronous
callbacks, use withRunPublisher(publisher, execute) from the package entry
point. Supply any verified delegation, organization and conversation fields
on that publisher. Never construct it from tool arguments or graph data.
Calls that require an account fail without a trusted source.

Run fields in prompts are read-only mirrors. The engine logs and drops
writes to reserved fields, including inside an entire data update. To
select a workspace dynamically, set the neuron step's workspaceId to a
template referencing the selection result. Refresh installed copies of
run-agent, workspace-task and autonomous-workspace-agent from the bundled
definitions when upgrading.

## Run reservation and continuation

* Replace the web app's local initial state write with the package export
  `initializeRunState(redis, { runId, userId, graphId, graphName, input, conversationId })`.
  Use the execution owner for `userId`. Reserve before enqueue, stream
  publication, pointer updates and other run-specific writes. Handle
  `status === 'conflict'` as HTTP 409 without publishing or changing the
  existing run. Both `created` and `retry` return the initialized state.
  Redis errors must stop submission. Use fresh server-generated IDs for
  new runs, including after cache expiry. A Redis reservation lasts only
  for the state TTL and cannot check historical archives.
* The worker must treat `RUN_STATE_CONFLICT` from publisher initialization
  as terminal for that job without writing an error to that run. Pass the
  owner to `publishRunError` on other failures. Use the guarded helper for
  any worker-side initialization. Never follow a conflict with a plain SET.
* In both automation and chat dispatch, call `verifyRunReadAccess` for
  `resumeFromRunId` before enqueue and check execution-owner compatibility.
  Keep caller access checks even for runs with the same execution owner.
  The engine independently requires that owner for snapshots, crash
  recovery and step transcripts. It starts without prior context if
  ownership cannot be established. Low-level checkpoint clients must pass
  `configurable.user_id`. Thread deletion requires the owner as third argument.

## Rollout and checks

Deploy the engine with the worker reader first, drain old workers, then
enable the split in the producers. Coordinate the web app reservation and
resume changes immediately. An engine upgrade alone cannot protect writes
or queueing performed by another repository. Old consumers do not understand
the sibling and can lose stored fields. On updated consumers, merged jobs
keep their values literally and emit an aggregate warning for placeholders.
Look for the `[enrich-input]` warning mentioning `storedInput`. No values
are printed. Unverified raw overrides and hub image reads are omitted.
Refresh saved jobs from their sources. Old step transcripts without owner
stamps are ignored. Direct log queries omit rows without owner scope. Legacy checkpoints
without an owner column require a matching owner in the server's runEvents
record for that thread. A run interrupted before its first checkpoint needs live
owner-matched Redis state for step continuation.

| Engine path | Legitimate behavior checked |
| --- | --- |
| `enrich-input.ts`, `input-data.ts`, node overrides, graph and tool boundaries | Owner mappings, delegated and org resolution, graph and parser declarations, exact and inline state, request precedence, child linkage, model flags and secret subsets. |
| `templateRenderer.ts`, conditional and transform executors | Authored expressions, nested parameter prompts, numeric comparisons, item filters and user-scoped Global State. Runtime operands remain data. |
| `attachmentImages.ts` and neuron input | Approved hub images still load as data URLs. Absolute images pass through. |
| `run-state.ts`, publisher, heartbeat and orphan reaper | First claim, same-owner retry and TTL, competing clients, error handling, progress, terminal state and conversation pointers. |
| `read-component-events.ts`, `query-logs.ts`, `write-log.ts` and publisher | Active inbox, same-owner inbox override and owner-scoped run and conversation logs. |
| `run.ts`, `MongoCheckpointer.ts`, `step-resume.ts` | Conversation and flat checkpoints, pending writes, blob restoration, streaming and non-streaming execution, API and CLI continuation. |

Connection and provider IDs are rendered from graph configuration in
`connectionExecutor.ts` and `toolExecutor.ts`. `ConnectionManager` checks
the selected identity. Environment and workspace selection in
`neuronExecutor.ts` uses step configuration, node parameters or a verified checkout. An ordinary input
field is nested under `state.data.input`. File and library tools require
explicit invocation and retain their permission and identity checks.
No generic resolver scans these input IDs. A graph that deliberately maps
request data to a tool selector, destination, state key or credential still
delegates that choice. Review such mappings against the graph's grants.
