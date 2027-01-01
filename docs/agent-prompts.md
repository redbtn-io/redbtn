# Graph identity and model prompts

## Upgrade an existing installation

Use the same MongoDB database the worker uses. Set MONGODB_URI in the environment. Run the preview first and check every “supply”, “review only” and “unresolved nodes” line.

```sh
node ops/migrations/agent-prompts.mjs --db NAME --legacy-images --dry-run
node ops/migrations/agent-prompts.mjs --db NAME --legacy-images --apply
node ops/migrations/agent-prompts.mjs --db NAME --undo
node ops/migrations/agent-prompts.mjs --db NAME --undo --apply
```

The preview and undo preview are read-only. Install before starting the new workers. Invalidate the graph cache or wait five minutes on a running deployment. The script stores changed config in graph_seed_backups. Undo skips changed configs so a later edit is safe. For an installation that already has a prompts record, edits to that record are always manual. Omit --legacy-images on a new installation to start with a neutral description. The switch preserves the previous software-engineering wording on upgrade.

The scan uses published nodes when available, follows nodeId in nodes, and checks inline and nested steps. A neuron step consumed the prefix even if it had its own system prompt. A graph that reads systemMessage may also need the old run-start template. Supply the previous SYSTEM_PROMPT environment setting to the migration if applicable. Check dynamically constructed references manually. The script skips explicit config values, including empty ones. It offers changes automatically for system graphs without fork metadata. For a reviewed user graph that depends on the old behavior, add --include GRAPH_ID to preview and apply. A graph copied with an explicit prefix keeps that configuration until edited. Remove it to let the agent's own Identity and step prompts stand alone.

| Seed | Prefix consumer |
| --- | --- |
| autonomous-workspace-agent | workspace-execute |
| run-agent | run |
| workspace-task | task |
| Red Coordinator (tHXXSTFtOuM9, after) | red-ops-triage via registry |
| claude-agent | Only the implicit error_handler neuron. The normal HTTP invocation never reads the prefix. |

The coordinator “before” file is a historical snapshot. Standalone node definitions are shared. Their callers own the prefix. No shipped graph reads the run-start systemMessage. The shared respond node reads it, so the scan supplies it to eligible graphs that use that node. The redbtn-cli-router node writes its own value.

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
