# Run input and ownership contract

## Enqueuing a run

Build jobs from explicit, server-selected fields. `TriggeredRun` and
`EnrichInputOptions` recognize four siblings. Keep their provenance intact on
retries, scheduled deliveries and recovery.

```ts
const storedInput = { ...automation.defaultInput, ...literalOwnerMappings }
const runtimeInput = { ...requestFields, ...eventFields }
const job = {
  runId, userId: ownerUserId, graphId, automationId, trigger,
  input: { ...storedInput, ...runtimeInput }, // transitional copy for older workers
  storedInput, runtimeInput, authorizedAttachmentIds,
}
```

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
owner at fetch time. Omit unverified IDs. Inline data and external image
URLs require no internal file read.

## Consumer changes in redbtn-io/redworker

Update graph and automation jobs and the processor in `processors/run.ts`.
Forward all four siblings. Merge `webhookPayload`, `eventData` and other
runtime fields into `runtimeInput` on split jobs and into `input` on legacy
jobs. Preserve absence of `runtimeInput` on old jobs. Forward the verified
list as `RunOptions.authorizedAttachmentIds` and the result of `enrichInput`
once to `run`. The low-level entry point expects enriched engine input.
Retain the separate secrets, connection and organization options.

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
  required `userId` and the same delegation and organization fields to
  `publishRunError` on other failures. Use the guarded helper for
  any worker-side initialization. Never follow a conflict with a plain SET.
* In both automation and chat dispatch, call `verifyRunReadAccess` for
  `resumeFromRunId` before enqueue and check execution-owner compatibility.
  Keep caller access checks even for runs with the same execution owner.
  Redis stores a small owner record and revision at `run:owner:{runId}`.
  State and reservation expire together. A live state without the owner record
  cannot be claimed. Let old reservations drain before cutover.
  A retry starts a fresh replay list. For direct checkpoint operations,
  use `configurable: { user_id: owner.userId, ...checkpointScope(owner) }`. The checkpointer propagates both in its returned
  configs. The engine checks the saved identity after cache expiry and
  scopes step transcripts to it too. A continuation uses the newly enriched
  job's credentials. Retain the original configuration sources for that job.
  A CLI session used with a secret map starts fresh on continuation. The API
  path also starts fresh if its transcript contains a resolved credential.
  Both paths keep ordinary application history. The log index retains the
  newest 10,000 entries per execution owner.

## Release order

1. Publish the engine package.
2. Release the web app with the dual job shape above. Keep the old merged
   `input` for every live worker. Include `runtimeInput` even for empty
   requests, `storedInput` for verified settings and `authorizedAttachmentIds`
   for approved images. Reserve with the same identity the worker will use.
3. Drain pre-transition waiting, delayed, in-flight and retry jobs. Recreate
   repeating jobs from their original configuration. Verify that new jobs
   retain the sibling fields across retries.
4. Release the worker with the new reader. The previous worker's behavior
   stays in effect until this cutover. Verify chat model selection, an
   approved hub image and an automation using a stored secret.
5. Once every consumer understands the split, remove the merged copy from
   producers. Continue sending `runtimeInput` for empty requests.

### If an old job still arrives

Absence of `runtimeInput` selects legacy handling. The worker keeps ordinary
merged fields as literal data, including messages, model arguments, attachment
references and placeholder text. It ignores `storedInput` on that job. It
still loads defaults, verified automation mappings, declared secret names
and independently saved settings from their normal sources. Merged values
win over those defaults. Embedded placeholders stay literal even if their
text equals a stored default. Raw `_configOverrides`, `_secrets` and other
engine slots are discarded. Verified attachment IDs still work when supplied.
Without them hub images are omitted. Inline and external URLs still work.
Expect a single aggregate `[enrich-input]` warning for unverified placeholders.
To recover stored-only model settings, placeholders or images, recreate the
job from its original sources and recheck the attachment IDs.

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
`neuronExecutor.ts` uses step configuration, node parameters or a verified checkout. An ordinary input
field is nested under `state.data.input`. File and library tools require
explicit invocation and retain their permission and identity checks.
No generic resolver scans these input IDs. A graph that deliberately maps
request data to a tool selector, destination, state key or credential still
delegates that choice. Review such mappings against the graph's grants.
