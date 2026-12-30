# Run input and ownership contract

## Choosing the input contract

The presence of `runtimeInput`, even `{}`, selects the split contract below.
Without it the engine uses the merged input as 0.0.354-alpha did. It applies
schema defaults only for usable chat IDs, then conversation inputs, automation
mappings and the job input. It resolves secrets before state. Saved automation
and conversation overrides take precedence over merged overrides. The engine
does not infer where values in a merged job came from. It logs each legacy
producer once per process by trigger, source and dispatch type.

In both formats missing or expired state expands to an empty string.
Split jobs report unavailable explicitly named secrets. Merged jobs keep the
alpha behavior, including refusals for missing delegated and organization secrets.
Run identity and the restrictions on child dispatch apply to both formats.

## Enqueuing a run

The web app and scheduler call `prepareRunJob` from `@redbtn/redbtn`.
Use a new server-generated run ID and the authenticated owner's ID.
Select the graph and the trigger on the server. Pass the original
owner-authored settings, including saved model choices in
`storedInput._configOverrides`, separately from the runtime payload.
The helper reserves Redis state and returns the job including the
transitional merged `input` for older consumers.

```ts
const job = await prepareRunJob(redis, {
  runId, userId: ownerUserId, graphId, trigger, conversationId, automationId,
  storedInput, runtimeInput, authorizedAttachmentIds,
  connectionIdentityUserId, connectionOrgId, secretsOrgId,
  secretsIdentity, orgStamp, runsAsIdentityId,
})
await enqueue(job)
```

`runId`, `userId`, `graphId`, `trigger` (including `type`) and
`runtimeInput` (even an empty object) are required for new submissions.
Omit unused optional fields. Preserve `messageId`, `threadId`,
`automationRunId`, `resumeFromRunId`, `stream` and `timeoutMs` when set.
Set `connectionIdentityUserId` to the verified delegated caller.
For organization connections use `connectionOrgId` and the matching
`org:<id>` principal. Set `secretsOrgId` for organization secrets.
For user delegation forward the automation's `secretsIdentity` selection.
Forward the server's `orgStamp` and `runsAsIdentityId` unchanged.
Handle a reservation conflict as HTTP 409. If enqueue fails after reservation,
call `publishRunError(redis, job.runId, message, job)`.

The producer must preserve the current merge order, including request overrides.
Select configuration before interpolation. A value derived from a message,
event, form, model, expression or state belongs in `runtimeInput`. Treat a mixed
or unknown source as runtime data in its entirety. Never spread an HTTP request
into the job or take the sibling fields or identity from its payload.

With `runtimeInput` present, including `{}`, the engine ignores the entire
merged `input`. Precedence from lowest to highest is graph schema defaults,
saved chat inputs, verified automation mappings, `storedInput`, then
`runtimeInput`. A runtime key, including null or an identical string, suppresses
lookup of any shadowed placeholder. Server-owned graph defaults and defaults
on the executing owner's graph can expand placeholders. Saved chat values
stay literal unless the producer can prove who wrote them and supplies the
owner-authored settings through `storedInput`. A chat's owner ID alone cannot
identify which participant edited a field.

Only top-level configuration strings undergo substitution, once. Exact and
inline state substitutions produce text, with JSON for structured values.
The `_state` map keeps the native values. Verified automation secret names
and references from graph and parser settings still populate `_secrets`
using the current job's identity.

## Producer changes in redbtn-io/webapp

The following inventory uses the contracts in this package and the supplied
route review. The web app and worker sources are separate checkouts. In
particular the package does not identify the state and event producer files
or document a distinct state-trigger job layout.

| Path | Current handoff and required split |
| --- | --- |
| Manual/API automation and native `trigger_automation` | `src/app/api/automations/[automationId]/trigger/route.ts`, `src/lib/automations/trigger.ts` and `buildRunInputForAutomation` combine defaults, mappings and request overrides. Split before merging. Put stored defaults and literal mappings in `storedInput`. Keep body input, card text, form values and model-supplied arguments in `runtimeInput`. Preserve the model-driven flag. |
| Chat and dispatch | In `run-conversation-agent.ts` and the chat dispatch route, use only the executing agent owner's verified saved inputs as `storedInput`. For saved node parameters use `storedInput._configOverrides`. Enforce owner-only edits and verify authorship before marking historical values. Keep messages, history, request `graphInputs`, attachments and other participants' fields in `runtimeInput`. Never infer authorship from the conversation ID. |
| Webhooks and adapters | Keep payload, headers, query, email, Discord and values extracted from them in `runtimeInput`. Separate literal automation defaults before composing the payload. Keep trigger metadata separate. |
| Cron, interval and delayed jobs | Split at schedule creation or reload the owner's original configuration when firing. Keep timestamps, runtime overrides and previously materialized job values in `runtimeInput`. Refresh repeatable job templates. A schedule alone establishes no field provenance. |
| State changes and event subscriptions | Treat changed values, old and new state, event data, source metadata and derived fields as runtime data. Only separately loaded owner configuration goes in `storedInput`. Legacy event triggers normalize to webhook. |
| Stream startup and tool calls | `src/app/api/streams/[streamId]/sessions/route.ts` stores metadata as trigger data. Keep creator input, session data and tool `call.args` separate from stored stream defaults in `src/lib/streams/session-manager.ts` (`runStartupGraph` and `dispatchToolCall`). Today the startup graph receives a freshly built input and tool calls receive arguments plus session metadata. Neither currently spreads trigger data. |
| All queue producers | Add all three siblings to `SubmitRunJobOptions` and serialize them in `submitRunJob` in `src/lib/queue/client.ts`. Carry them through retries, delayed jobs and recovery. Keep user, delegation, org identity, trigger and graph selection server-controlled. |

For authenticated hub images, verify that the sender can supply the specific
attachment to this run. Send those IDs separately as server-only
`authorizedAttachmentIds?: string[]`. Check the canonical ID in the hub URL,
including when both an ID and a URL exist. The hub still checks the run
owner at fetch time. Include verified IDs from earlier messages when sending
history. The worker passes an empty allowlist if a split job omits the list.
Merged jobs retain the hub's existing on-behalf-of check. Inline data and external image
URLs require no internal file read.

## Consumer changes in redbtn-io/redworker

In `processors/run.ts`, forward the serialized job unchanged. Include new
webhook or event fields in the runtime bag. Keep legacy merged jobs in their
original shape. The helper maps the connection subject to the secret
lookup subject, performs enrichment once, and publishes terminal errors on
preparation failure. Stop on rejection. Supply worker services separately.

```ts
const { input, options, timeoutMs } = await prepareWorkerRun(redis, job)
const result = await run(red, input, { ...options, connectionFetcher })
```

Apply the returned timeout using the worker's existing scheduling policy.
Use the low-level `run` only with enriched input.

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

For example, a Studio preview or a stream callback with an authenticated
account can invoke a node directly.

```ts
await withRunPublisher({ user: authenticatedUserId }, () => universalNode(nodeState))
```

Pass `userId` to the `RunPublisher` constructor. A plain publisher object
exposes the authenticated ID as `user`.
Outside a run, server-built contexts for direct web routes, Studio, workers,
CLI bridges and voice sessions can still supply identity through state, even
when `publisher` and `runId` are null. Keep HTTP, socket and model payloads out
of that server context. Prefer an authenticated publisher for new dispatchers.
A standalone Mongo saver without `user_id` operates on unstamped records only.
A standalone Global State client can instead use a login token alone. The
no-options helpers need a bound user. Never pass graph data as client options.

### Voice sessions and gateway tools

In the web app's `src/lib/streams/session-manager.ts`, bind the verified
session around each `dispatchToolCall`, including calls from asynchronous
callbacks. Import `withRunPublisher` from `@redbtn/redbtn`. Use the account,
stream, session and capability profile from the server's session record.
The native dispatcher can still suppress progress and run without a graph.

```ts
const publisher = {
  user: authenticatedUserId, sessionId, streamId, capabilityProfile,
}
return withRunPublisher(publisher, () => registry.callTool(name, call.args, {
  publisher: null, runId: null, nodeId: null, toolId, abortSignal,
  state: { userId: authenticatedUserId, sessionId, streamId },
  untrustedCaller: true,
  meta: name === 'search_tools' || name === 'call_tool'
    ? { mintGatewayToken, allow, prepareNative, claimGatewayCall }
    : undefined,
}))
```

Alternatively, pass that same object as `context.publisher` on each direct
call. Keep the session fields in state for tools that use them as targets.
Keep the
signer and policy hooks on `context.meta` for `search_tools` and `call_tool`.
Mint a short-lived bearer for the verified actor. Never accept a signer,
token, profile or delegation from the client, model or tool arguments.
The profile must grant tool read on `search_tools`, tool execute on
`call_tool` and tool execute on each allowed `gateway:<namespace>/<name>`.
The session's `allow` hook can restrict these grants further. Keep passing
`privateDesktopStream` separately for private desktop calls.

Graph neurons and CLI agents use the active run and subgraph grants.
In `processors/run.ts`, supply a fresh verified actor bearer as
`RunOptions.gatewayToken` alongside `connectionFetcher` when needed. A resolved connection can also provide a per-call bearer in
`context.credentials.headers.Authorization`. Only a run acting as its owner
can fall back to the owner's `RunOptions.authToken`. Setting an Authorization
header in a neuron's `toolCredentials` requires a caller credential for the
native gateway even on an owner run. Header templates remain available to
explicitly attached MCP servers. Keep both sign-ins out of job input,
graph state and queued payloads. Supply fresh credentials on continuation.

## Step outputs and target checks

Steps can write `data.userId`, `data.token`, `data.identity`, `data.runId`
and other application values. Subsequent templates see those values. The
server binds the owner, acting principal and job separately in `run/identity.ts`.
The same holds for the account tier, the secrets identity, the capability scope
of a child graph, the run to continue from and the chat of the run: a graph can
store and read values under these names, and none of them is taken from state.
The scope travels with the execution, also outside a run. In a session a child
graph can narrow the session's profile, never widen it.
Standalone voice dispatch uses its server-provided parent context. In a run
parser outputs cannot change the bound identity. Child graphs owned by the
same user and system graphs inherit secrets when the selection is omitted.
Other graphs receive only explicitly selected names. An empty list selects none.

A step may also write into `state.data` directly, at any depth. The next step and
node see it, whichever step of the node or loop wrote it and also when the step
then fails. This does not apply to engine fields.
`tests/run/run-data-and-subjects.test.ts` checks these rules with whole runs.

A reserved write fails the step and names the field. The reserved paths in
`run/state-updates.ts` cover engine bookkeeping, root service handles and authored
`parameters`. Unchanged copies are accepted. Step outputs named `memory`,
`logger` and `publisher` are application data under `data`. JSON values
preserve `constructor` and `prototype` and discard `__proto__`. A loop or child graph returning inherited bookkeeping is
a snapshot. Each step inside it is checked when it executes.

Paths below are relative to `src/lib`. Tool arguments can also be rendered
from any field by a template. The native registry checks the grant for the
resolved target, then the handler checks access locally or via the hub.

| Selection | Consumers and checks |
| --- | --- |
| `workspaceId`, `ws`, `workspaceCheckout`, `checkoutId` and `environmentId` in data or parameters | `nodes/universal/executors/neuronExecutor.ts` acquires for the actor or checks workspace ownership, run, live lease and supplied checkout/environment before binding. An explicit workspace step template is also supported. Use `data.workspaceId` for mixed worker versions. `attachRunArtifacts` uses `workspaces/workspace-pull-requests.ts` to scope history by actor and run. |
| `data.ws` for shipping and merge history | `permissions/workspace-address.ts` resolves the grant. `tools/native/workspace-ship.ts` checks the actor and active checkout, then routes to the stored node and working copy. Both ship and `workspace-merge.ts` call `workspace-common.ts` to update the matching owner, run and checkout in `WorkspaceRepository.noteCheckoutShip`. |
| Standalone environment, including `data.ws.environmentId` | The neuron tool loop and the Claude Code, Agy, Codex, Copilot and OpenCode executors pass the selected environment to tools through the resolver or `mcp/run-bridge.ts`. Workspace tree hints set local display paths. `tools/native-registry.ts` supplies defaults for `run-command.ts`, `view-image.ts` and `save-file-to-library.ts` (via `library-upload.ts`). These handlers and the file and SSH tools call `environments/loadAndResolveEnvironment.ts` with the actor before opening a session. Private environments require ownership. |
| `runId` and `previousRun.runId` | `run/contextLookup.ts` uses the bound registration for infrastructure, grants, signals, tools and artifacts. A standalone state ID cannot select someone else's registered publisher. `run.ts` verifies the owner of `resumeFromRunId` once and keeps it in the run identity. `data.previousRun` is a copy for templates. `run/step-resume.ts` keys and verifies transcripts with the owner and delegation, and with the child graph for its steps. `get-run.ts` calls the owner-scoped hub route. `read-component-events.ts` checks the saved owner for overrides. `get-workspace-task.ts` checks the owner and acting workspace principal. |
| Chat and thread | `push-message.ts` defaults to the bound chat. Named destinations need owner or member access in `_conversation-access.ts`, as for `store-message.ts`. `get-context.ts` checks read access. `tools/elements-access.ts` checks the registered turn against the actor and conversation. Child checkpoint threads in `graphExecutor.ts` use fresh IDs and the bound owner. |
| Stream and session | `push-stream-event.ts` accepts an argument, input, trigger metadata or the session on state. It sends the bound user to the stream-events route. Start, get, list and end session tools use the hub's authenticated stream routes. `run/private-desktops.ts` checks the dispatcher's stream and session pair or current run registration before forwarding the actor. |

The hub routes live in the web app repository. The engine tests use HTTP
fixtures to verify the outgoing principal and refusal handling. To repeat
the node comparisons, unpack the published alpha inside the checkout and
set `REDBTN_ALPHA_DIR` to its package directory when running
`tests/graphs/step-state-compatibility.test.ts`.

## Run reservation and continuation

* Replace the web app's local initial state write with the package export
  `initializeRunState(redis, { runId, userId, graphId, graphName, input, conversationId })`.
  Use the execution owner for `userId`. Include the same server-selected
  `connectionIdentityUserId`, `connectionOrgId`, `secretsOrgId`,
  `runsAsIdentityId` and `orgStamp` as the worker when applicable.
  Reserve before enqueue, stream publication, pointer updates and other
  run-specific writes. Handle
  `status === 'conflict'` as HTTP 409 without publishing or changing the
  existing run. Both `created` and `retry` return the initialized state.
  Redis errors must stop submission. Use fresh server-generated IDs for
  new runs, including after cache expiry. A Redis reservation lasts only
  for the state TTL and cannot check historical archives.
* The worker must treat `RUN_STATE_CONFLICT` from publisher initialization
  as terminal for that job without writing an error to that run. Pass the
  `userId` and the same delegation and organization fields to
  `publishRunError` on other failures. Older calls without a user recover
  the owner from the saved Redis run envelope and compare it on write.
  Workers without an existing reservation can report failure without creating
  an owner. A rejected delivery for a different chat releases only its own
  matching pointer and sends the error there. Use the guarded helper for
  any worker-side initialization. Never follow a conflict with a plain SET.
* In both automation and chat dispatch, call `verifyRunReadAccess` for
  `resumeFromRunId` before enqueue and check execution-owner compatibility.
  Keep caller access checks even for runs with the same execution owner.
  Redis stores a small owner record and revision at `run:owner:{runId}`.
  State and reservation expire together. Older envelopes can be adopted when
  both run and user IDs match and the envelope is unchanged. Older checkpoints,
  transcripts and logs require matching server records in Redis or MongoDB.
  Modern records must match the full delegation and organization scope.
  A queue reservation starts a fresh replay list. Initializing the worker
  publisher preserves events already published. For direct checkpoint operations,
  use `configurable: { user_id: owner.userId, ...checkpointScope(owner) }`. The checkpointer propagates both in its returned
  configs. The engine checks the saved identity after cache expiry and
  scopes step transcripts to it too. A continuation uses the newly enriched
  job's credentials. Retain the original configuration sources for that job.
  The saver checks older conversation checkpoints against the conversation
  owner if the run envelope has expired. It selects the newest applicable
  checkpoint across both formats, including pending writes from either.
  API and CLI transcripts keep ordinary history and redact resolved secrets.
  The log index retains the newest 10,000 entries per execution owner at the
  first trim of each run.

## Rolling deployment

Workers can upgrade while producers still submit merged jobs. Keep sending
`input` alongside the split fields while alpha workers can receive jobs.
Only upgraded workers enforce the split. Refresh repeatable schedules at
the producer when the original settings are available. Use the legacy
producer logs to track remaining callers.

Both versions use the same conversation lock. An upgraded worker recognizes
a duplicate delivery to a running alpha job by its conversation pointer
and run envelope. On alpha workers, use `lockBusyRetry` for deliveries
that may overlap a live run. Alpha otherwise reports a busy lock as a
run error even on a duplicate.

Alpha workers use one Redis field per node and step index. The newest
transcript remains at that field for rollback. When parent and child steps
share an index, the new engine also keeps their distinct histories. An
alpha reader can see only the most recent one.

After `npm run build`, run `npm test` to replay the published comparison.
Regenerate its fixture with `node tests/compat/record-alpha.cjs`. For the
live restart tests, also set `TEST_REDIS_URL`, `TEST_MONGO_URI` and
`REDBTN_ALPHA_DIR` (an unpacked alpha package under the checkout).

## Checks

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
`neuronExecutor.ts` uses step configuration, node parameters or step data. An ordinary input
field is nested under `state.data.input`. File and library tools require
explicit invocation and retain their permission and identity checks.
No generic resolver scans these input IDs. A graph that deliberately maps
request data to a tool selector, destination, state key or credential still
delegates that choice. Review such mappings against the graph's grants.
