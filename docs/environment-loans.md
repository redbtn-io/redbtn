# Environment loans for Run an agent

A loan lets a person give one run and its in-process subgraphs access to one or more connected Environments. The selection starts empty on every new request. A message in the same conversation, a continuation, a new run ID, a graph started as a separate run and an automation each have their own lifetime.

## Submitting a selection

Use the [run input and ownership contract](run-input-and-ownership.md). The form's `use` field represents a one-time choice. The authenticated server passes the confirmed selection as a **sibling** of the input bags. For example, after verifying the owner and the selection for this run, the web app can enqueue the following job.

```ts
const job = await prepareRunJob(redis, {
  runId, userId, graphId: 'run-agent', trigger: { type: 'chat' },
  use: ['env_pc', 'env_chrome', 'env_board'],
  runtimeInput: { task: 'Playtest the build', where: 'repo:acme/game@beta' },
})
await enqueue(job)
```

Keep this sibling on queue redelivery. The worker calls `prepareWorkerRun(redis, job)` and passes its returned input and options to `run`. For a direct server call the field is `RunOptions.use`. Omit it or use `[]` for a workspace-only run. Never promote a value from merged input, saved settings, schema defaults, automation mappings, a trigger body, a model, graph state or checkpoints. The engine drops the input field, including on legacy jobs. An old client sending only `input.use` will get no loan.

Only the owner can lend on a direct launch. A start from a running graph or native tool pass carrying a selection fails even when it names an entirely different machine. Delegation, capability overrides, automation jobs, scheduled jobs and continuations cannot request loans. `invoke_graph`, `workspace_task`, `trigger_automation` and `call_automation` must never copy or forward the selection. A subgraph shares the parent's live invocation. A timed-out subgraph loses access even while its parent continues.

The worker resolves exact IDs before case-insensitive whole names and collapses duplicate selections. Every target must be owned, active, uniquely identified and online. SSH-only machines and workspace installations are ineligible. One bad choice rejects the whole selection before graph execution. Use an exact ID to disambiguate names.

MongoDB collection `runEnvironmentSelections` stores the first selection, including an empty list, under `_id = runId` with the owner scope and canonical IDs. Keep these records for as long as a delivery can be retried. Reuse a run ID only for a retry of that same execution. The worker rechecks current ownership, capabilities and presence and refuses a missing ID. A name change cannot redirect the retry. Each execution attempt gets a fresh random `loanId` for cleanup. Neither the selector nor the live authorization belongs in templates or graph checkpoints.

## Actions and limits

| Target | Explicit tool argument | Available on loan |
| --- | --- | --- |
| Desktop app | `environmentId` | Screen inspection, mouse input, typing, key press and release, input batches, enabled commands and folder-scoped files |
| CLI connector | `environmentId` | Enabled commands and folder-scoped files |
| Browser extension | `environmentId` | Inspect tabs and pages, navigate, click, drag, type, scroll, press and release, record, run input timelines and inspect network method and status |
| Device | `device` | Passive description, typing, keys and the keyboard and mouse HID commands in the loan schema |

Use only exact IDs in tool arguments. Connector identity is pinned to the selected installation. Tool dispatch still applies the capability gate, kill switch, rate limit and audit. The checkout keeps its own permissions. Library saves, shipping and asynchronous shell jobs stay in the checkout.

The file tools read, write, edit and list through the connector. `workspace_copy` copies one regular file up to 8 MiB, subject to smaller connector limits, and returns the byte count. Pass `environmentId`, `direction` (`to_machine` or `to_workspace`), `workspacePath` under `/workspace/` and `machinePath` in an allowed folder. The destination is overwritten. Shell-based glob and grep are excluded on loan. A command runs with the connector's OS privileges. Folder validation on file operations alone cannot confine a shell. Use an isolated account and enforce local process restrictions before offering commands.

Loans exclude settings or consent changes, pairing, firmware and software updates, sign-ins, cookies, stored passwords and credential-bearing headers. Page evaluation, evaluation events in timelines, raw network bodies, console access, extension reload and manual lock controls are unavailable. Network inspection disables headers and persistent watching and returns only method and status. A signed-in page can still act as its user. Keyboard input from a board affects whichever app has focus on its paired host.

## Exclusive turns and handoff

All workers and voice dispatchers must use the same Redis deployment. The native registry locks the canonical target after alias resolution. Runs hold a screen, browser or device from the first interactive call until teardown. Standalone calls, including voice, hold it through the handler. Direct browser sessions take the same turn. A lent run can use only the checked native browser tools. Two separate slots per lent machine limit concurrent commands and file operations. Passive fleet listings acquire no screen.

Redis uses `environment:turn:desktop:<environmentId>` and `environment:turn:desktop-command:<environmentId>:<slot>`. The wait budget is 60 seconds. Status and timeout messages identify the holder kind and UTC start time without account, conversation or run details. The lease renews every 15 seconds, expires 55 seconds after its last renewal and is checked before dispatch. A later call can try again after a timeout, Redis failure or lost lease.

Each lent relay command on `desktop:cmd:<userId>:<installId>` carries a top-level `loanId` assigned by the engine. This includes `computer`, `device`, `browser`, `exec` and file operations. At success, cancellation, step failure or timeout, the worker stops admitting calls and sends one cleanup request per contacted installation. This request also cancels outstanding actions. The earlier action need not have replied yet.

```json
{ "kind": "loan_end", "id": "request-id", "loanId": "attempt-id", "runId": "run-id" }
```

After stopping the attempt's actions, releasing held input and stopping its recordings and scripts, the connector sends the following final reply on `desktop:reply:<id>`.

```json
{ "kind": "loan_ended", "id": "request-id", "ok": true }
```

Return a terminal reply for each canceled action too. A receipt acknowledgement alone does not confirm cleanup. The engine waits for in-flight handlers and cleanup replies concurrently, with one ten-second deadline for all installations. On missing or failed confirmation it writes a warning to the run log and releases the turn. A timeout leaves the actual machine state unknown. Cleanup is idempotent and applies only to the specified attempt, even on delayed or reordered delivery.

## Integration contract before enabling loans

These components live outside this package. Deploy the relay and connector support first, then the updated workers and the seeded `ops/run-agent/run-agent.graph.json`. Keep selection disabled for incompatible clients. Test cancellation, worker loss, reconnect and a competing voice call end to end before enabling the form.

### Web app and hub

- Show connected choices with name, kind and ID in an initially empty multiselect. Require a fresh owner confirmation bound to the run ID and exact targets outside any machine or browser the agent controls. An authenticated session on a lent machine alone cannot establish that a person requested a second loan.
- Enforce origin on every server route, including API, CLI, gateway, tool and automation starts. Reject selections from agents, tool passes and their descendants. Never let a request supply its own origin, owner, grants, installation or confirmation. Send the verified job shape above, preserve 711's identity fields, and show wait status, terminal errors, cleanup warnings and the usage report.
- Route all interactive calls through the native registry. For voice, bind the authenticated session and capability profile with `withRunPublisher`. Forward the separate loan ID and cleanup frames unchanged to the pinned connection, including boards. Keep a lease watchdog for worker loss and stop expired activity before accepting another holder. Reject stale frames and never route by account alone.

### CLI

- Collect one element per explicit `--use` flag, preserving quoted names. For example, `redbtn lane "Playtest the build" --use "Home PC" --use env_chrome`. Send the current selection for server confirmation and show waiting, refusal and cleanup messages. Never read flags from stored chat values or reuse them for a new run.
- As a connector, enforce local command enablement and folder boundaries on every operation, including link resolution and writes. Keep credentials and connector management inaccessible to lent processes. Tag work by loan ID, cancel it on end or lease expiry and implement the final reply.

### Desktop app and device bridge

- Enforce screen, input, command, folder and consent settings locally on each operation. Keep management, updates, pairing, credential stores and sign-in surfaces outside agent control. Stop on local takeover.
- Track held keys and buttons per loan, including partial batches and board HID input. Process cleanup independently of the active queue. Cancel queued and running actions, release only this attempt's held input, stop its scripts and recordings, and confirm after the device has stopped. Implement the same behavior on disconnect and lease expiry.

### Browser extension

- Bind actions, pressed keys, buttons, input timelines and recordings across tabs to the loan ID. Reject privileged URLs, sign-in and password surfaces, cookie access, arbitrary JavaScript and credential disclosure. Enforce these checks across redirects, frames, snapshots and input actions. Omit credential-bearing headers at the source.
- On end, disconnect or lease expiry, cancel pending input, abort timelines, release held controls and discard unfinished recordings owned by the attempt. Leave unrelated activity alone. Reject subsequent commands for the ended attempt and acknowledge only when cleanup is complete.
