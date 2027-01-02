# Graph identity and model prompts

## Upgrade an existing installation

**Run the migration first, then deploy the code.** The old workers supply defaults that the new workers read from graph config.

1. Check every caller, including chat, API clients, queued jobs and automations. For each account, resolve `RunOptions.graphId` or the account's `defaultGraphId` and verify that the graph exists and the caller can load it. Fix missing choices before rollout. A fallback alone cannot start a run. Automations need access to the selected graph even when chat has a fallback.
2. Pause graph edits, imports, publishing and seed jobs. Keep them paused through the deploy. **No graph edits through old writers** after migration. An old schema can drop the new fields when saving a graph.
3. Set `MONGODB_URI` and `NAME` for the worker database. Supply the previous `SYSTEM_PROMPT` environment value if set. Preview, review all “supply”, “review only” and “unresolved nodes” lines, then apply with the same flags.

   ```sh
   node ops/migrations/agent-prompts.mjs --db "$NAME" --legacy-images --dry-run
   node ops/migrations/agent-prompts.mjs --db "$NAME" --legacy-images --apply
   ```

4. Repeat the preview. Resolve skipped edits or remaining eligible changes before starting new workers. Upgrade workers and all graph writers, invalidate graph caches or wait five minutes, then verify a chat and an automation before reopening edits.

The scan follows published nodes, registry references, single and nested steps, and parameter values. It ignores the implicit error handler and write destinations. Check dynamically constructed references manually. Only system graphs without fork metadata are selected automatically. For a reviewed user graph, add `--include GRAPH_ID` to preview and apply. Explicit values, including empty strings, survive migration.

A graph that is only listed for review loses the old sentence, and today's date with it. Add `--nameless all` to give those graphs the date and the old rules without the name. Use `--nameless GRAPH_ID` for a shared flow that answers as many agents, so none of them is told it is Red. A graph named both ways gets the nameless text.

Use `--legacy-images` on upgrade to keep the previous software-engineering wording. Omit it for neutral image descriptions on a fresh install. If an existing prompts record differs, the flag stops the run before any writes. Set `image.prompt` manually or undo an unchanged seed before retrying.

### Rollback

Pause edits and stop new workers. Preview the undo before applying it. Keep edits paused until the previous code is back in place.

```sh
node ops/migrations/agent-prompts.mjs --db "$NAME" --undo
node ops/migrations/agent-prompts.mjs --db "$NAME" --undo --apply
```

Both previews are read-only. The script saves changes in `graph_seed_backups` before writing. Undo restores the prior graph config and removes a seeded prompts record only while each still matches its backup. It skips changed or missing documents. The prompts record's `_seedId` distinguishes this insert from another writer's.

### Shipped graphs

| Seed | Prefix consumer |
| --- | --- |
| autonomous-workspace-agent | workspace-execute |
| run-agent | run |
| workspace-task | task |
| Red Coordinator (tHXXSTFtOuM9, after) | red-ops-triage via registry |
| claude-agent | None. This graph calls HTTP and receives no prefix. |

The coordinator “before” file is a historical snapshot. Standalone node definitions are shared. Their callers own the prefix. No shipped graph reads the run-start systemMessage. The shared respond node reads it, so the scan supplies it to eligible graphs that use that node. The redbtn-cli-router node writes its own value.

## How prompts combine

For API steps using a message array such as `{{state.data.messages}}`, the plain call and native tool loop use the same rule. A nonempty step `config.systemPrompt` has always replaced the first system message. This override stays in place for nodes such as `respond` and `planner` that supply instructions alongside history. Omit it or leave it empty to keep the first system message. The graph's `nodeSystemPrefix` goes before the resulting text, separated by a blank line. Elements guidance follows it. History text, including literal `{{`, stays data. System text blocks are joined in order.

A child graph with no `initialSystemMessage` keeps an explicit `inputMapping` such as `{ "systemMessage": "state.data.systemMessage" }`. An implicit copy of parent data does not inherit that message. A child's own template wins, including an explicit empty string.

**Cache warning.** Migration preserves the old prefix byte for byte, including `{{ordinal}}`. Each return to a node in a graph loop can change that number at the start of the prompt and invalidate the cached prefix. For cache reuse, omit the ordinal and keep the opening text stable, for example `You are a {{nodeName}} node.` The date also changes at midnight.

For Copilot SDK, set `config.prompts.copilot.replaceIdentity` to `true` on a graph or step to replace the SDK's identity preamble with the engine's system text. SDK safety rules and tool controls stay in place. The default is `false` so existing graphs still append their instructions. SDK runtimes that lack the preamble section can fall back to appending it.

## Owner settings

See [send times in model requests](message-times.md) for the optional graph and neuron setting and when to remove the system date.

* Set graph config.nodeSystemPrefix with {{nodeName}}, {{ordinal}} and {{date}}. Set config.initialSystemMessage with {{device}}, {{application}} and {{date}} for steps that read data.systemMessage. Both are empty by default. Slots are substituted once without executing expressions.
* RunOptions.graphId selects the requested graph. The account defaultGraphId supplies an omitted choice and the fallback for chat. RunOptions.fallbackGraphId selects a different backup, or null to disable. Only a missing or denied graph gets a second lookup. Automations and compilation errors fail directly.
* Open engineConfig with _id equal to prompts. The full shipped record lives in src/lib/config/prompts.defaults.json. Copy just the sections or fields you want into graph config.prompts or a step's config.prompts. Step values win over graph values, then system values. Invalid fields inherit. Database changes refresh within a minute.
* resume controls continuation, notices, transcript markers and timing. Set noticeEnabled to false to keep history without an interruption heading. continueInterrupted on the step still takes precedence when false. empty controls the retry text, retries after the first call, and final error. Configure the error text alongside a different retry count. A CLI that ran tools is never restarted for an empty reply. completion supplies defaults for steps using completion.requireMatch.
* lane controls idleMs, graceMs, retries and the follow-up. Disabling the follow-up preserves the inactivity timeout. Time is in milliseconds except ttlSeconds. memory controls history summary inclusion, formatting, interrupted turns and background summary instructions. Background jobs without a graph use the system values.
* Set image.prompt and image.context in the prompts record. The image model remains engineConfig.models media.describeImage, subject to VIEW_IMAGE_DESCRIBE_MODEL. These system settings cover native tool results, the CLI bridge and view_image.


For example, put this in the graph's config to change only empty replies and check-ins. A neuron step can have its own prompts object with the same shape.

```json
{
  "prompts": {
    "empty": {
      "retries": 2,
      "prompt": "Please give a short answer to the latest question.",
      "error": "No reply arrived after three attempts."
    },
    "lane": {
      "idleMs": 900000,
      "graceMs": 120000,
      "prompt": "No activity for {{minutes}} minutes. Please report progress."
    }
  }
}
```
