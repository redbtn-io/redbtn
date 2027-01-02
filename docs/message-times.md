# Send times in model requests

Set `config.messageTimes` on the graph or on a neuron step. Each step field overrides the same graph field. No setting means off. This example enables the defaults for user messages.

```json
{
  "messageTimes": {
    "enabled": true,
    "roles": ["user"],
    "format": "12h",
    "defaultTimeZone": "UTC"
  }
}
```

Use `12h` for `[Fri, Jan 1, 2:20 PM]` or `24h` for `[Fri, Jan 1, 14:20]`. Choose `user`, `assistant` or both. An empty list or `enabled: false` disables it. Use a step override to leave out any graph-specific title or summary steps. System messages, tool results and generated prompts have no send time.

## Which time

The chat service saves each user message before dispatch. The context tool reads `user_conversations.messages[].timestamp`, including the latest message. The context join keeps that stored copy. If sending input directly, take **one** receipt time at ingress, store it with the message and pass the same value in `input.messages[].timestamp` or `input.messageTimestamp` for a single `input.message`. The engine cannot supply a missing receipt time later. A graph that loads no history needs this input from its caller.

Use a Date, positive epoch milliseconds or ISO date and time with Z or an offset. The engine skips missing or unusable times. The history loader and input sanitizer carry milliseconds in `sentAtMs`. Prebuilt message arrays also accept `timestamp`. A build-messages template can set `timestamp` from a stored field. Use a bare array reference such as `{{state.data.messages}}` to keep message boundaries. A scalar question can use the time of the matching current input.

The run reads the person's account from the accounts database. A delegated run uses the caller. No time zone field was declared in this engine. The reader accepts `settings.timeZone`, `settings.timezone`, `timeZone` and `timezone` in that order. Use an IANA name such as `America/New_York`. A missing or invalid setting falls back to `defaultTimeZone`, then UTC. The host's zone is never used. A time zone change can re-render old messages once and cause a cache miss. Changing format or roles also changes the prefix.

The model sees the time before the text or media. The engine adds it to a copy before joining adjacent turns. API resume records keep raw text and milliseconds. CLI tools get text under their existing media rules. For example, Copilot still rejects new audio or image input. Chat, titles, summaries and search read the original text. The fixed instruction in `prompts.memory.messageTimeInstruction` tells the model to leave times out of replies. No reply text is stripped.

## Studio

The shared response node seed exposes `parameters.messageTimes` as JSON, default `{}`. Its neuron step binds `config.messageTimes` to `{{parameters.messageTimes}}`. Existing database nodes can use the same parameter definition and binding from `data/nodes/respond.json`. Graph overrides for a bound node go in `nodes[].config.parameters.messageTimes`. Publishing must keep that value on the published node. Graph defaults work independently of the seed.

The Studio source is outside this repository. Verify that its node editor displays and saves the JSON parameter as an object. For a dedicated editor, bind the graph default to `config.messageTimes` and the neuron override to `steps[i].config.messageTimes`. Offer inherit, on and off, a 12h or 24h selector, user and assistant checkboxes and an IANA zone field. Inherit removes the override. Keep a parameter reference intact when editing a bound node. Reopen and publish a test graph and check what the worker reads.

## Rollout and reversal

1. Complete the [graph prompt migration](agent-prompts.md) first. Deploy workers with this feature off. Verify the account field and that the direct flow loads the newest stored turn or passes its receipt time.
2. There is no shared text graph seed here. In the worker database, select the system graph that the current version of the app's flow record names. For the redchat direct flow that is `app-flows-redchat-direct-v4` today. `red-agent` is a private graph and the script refuses it. Set only `config.messageTimes` to the object above. Verify the ID against the live route. The script reports date slots, skips existing settings and refuses missing, ambiguous, private or forked targets. Set `MONGODB_URI` and replace NAME with the worker database.

```sh
node ops/migrations/message-times.mjs --db NAME --graph app-flows-redchat-direct-v4 --dry-run
node ops/migrations/message-times.mjs --db NAME --graph app-flows-redchat-direct-v4 --apply
```

3. Invalidate the graph cache or wait five minutes. Check two turns through the deployed model, including one across midnight. Compare the first request with the start of the second, and check that neither reply copies the label. Check chat text, the saved question, title, summary and search results. To run the optional two-turn test against a compatible chat endpoint, set `MESSAGE_TIMES_TEST_URL` to its OpenAI-compatible base URL, `MESSAGE_TIMES_TEST_MODEL` to its model and `MESSAGE_TIMES_TEST_KEY` if needed. Run `npm test -- tests/conversation/message-times-live.test.ts`. It asks for a sum and the elapsed minutes, then checks both answers and rejects copied labels.
4. PR #797 supplies `Today is {{date}}.` in `config.nodeSystemPrefix` for eligible graphs with neurons. Its legacy `config.initialSystemMessage` also has `Current date: {{date}}` for graphs reading that field. Explicit templates can differ. These still change at server midnight. After verifying message times, save the templates and remove just those date clauses on the enabled graph. Keep the rest intact. Refresh caches and check again across midnight. Leave graphs without message times alone.

To undo, restore any later template edits first. Preview the restore, then apply. Refresh caches. The backup in `graph_seed_backups` restores only an unchanged config. If it has changed, review the diff and remove just `config.messageTimes` manually. Undo this migration before undoing #797.

```sh
node ops/migrations/message-times.mjs --db NAME --graph app-flows-redchat-direct-v4 --undo
node ops/migrations/message-times.mjs --db NAME --graph app-flows-redchat-direct-v4 --undo --apply
```
