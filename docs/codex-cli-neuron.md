# `codex-cli` Neuron Provider

`codex-cli` runs an OpenAI Codex CLI (`codex exec`) child process on a flat-rate ChatGPT subscription instead of paying per token on the OpenAI API. The child runs with a strict environment allowlist, a private per-step `HOME` and `CODEX_HOME`, every built-in ability disabled or denied, and only the run's own tools exposed through the per-run Unix-socket MCP bridge (`redbtn`).

## 1. Sign in for the worker

Create a dedicated sign-in for the worker. Never copy `~/.codex/auth.json` from a person's workstation: OpenAI rotates refresh tokens on single use, so sharing a sign-in between a laptop and workers will invalidate both as soon as either side refreshes.

Run `codex login --device-auth` into an empty `CODEX_HOME` with file credential storage forced:

```bash
WORK_HOME="$(mktemp -d)"
chmod 700 "$WORK_HOME"
cat > "$WORK_HOME/config.toml" <<'EOF'
cli_auth_credentials_store = "file"
forced_login_method = "chatgpt"
EOF

CODEX_HOME="$WORK_HOME" codex login --device-auth
```

Complete the device-code flow in a browser signed into the ChatGPT account dedicated to the worker. When login succeeds, `$WORK_HOME/auth.json` holds the OAuth credential (`auth_mode: "chatgpt"`, `tokens.access_token`, `tokens.refresh_token`, `tokens.id_token`, `tokens.account_id`, `last_refresh`).

Store the entire contents of `$WORK_HOME/auth.json` in RedSecrets (for example under the name `CODEX_AUTH_JSON`), then remove the temporary directory:

```bash
rm -rf "$WORK_HOME"
```

### How refresh works across multiple workers

- Workers coordinate OAuth token refresh through a Redis lock (`REDIS_URL` must be configured on every worker).
- Before spawning a child, the executor checks whether `tokens.access_token` outlives the step (with margin) and whether `last_refresh` is safely inside Codex's 8-day refresh window.
- When a refresh is needed, one worker acquires the Redis lock, re-reads the secret fresh from RedSecrets, calls OpenAI's OAuth token endpoint once, writes the rotated `auth.json` back to RedSecrets, and only then releases the lock.
- The child's private `$CODEX_HOME/auth.json` is written with `refresh_token: ""` so a child process can never rotate or leak the shared refresh token.
- Workers need write permission in RedSecrets for that one secret. In service mode the worker's grant is read-only by default, so add a grant with `actions: ["write"]`, `appName: "redbtn"` and this `secretName`. A worker checks this before it refreshes: without it the step fails with `codex_secret_write_failed` and the sign-in stays intact.
- Beta and production keep separate secret stores. Give each its own sign-in; never store the same `auth.json` in both.

## 2. Create the neuron

There is no hardcoded model list in the engine. Set `model` to any model id supported by the ChatGPT Codex subscription (for example `gpt-6-sol` or `gpt-6.3-astra`). Set `parameters.effort` to control `model_reasoning_effort` if desired.

Example `create_neuron` config:

```json
{
  "neuronId": "codex-gpt-6-sol",
  "config": {
    "name": "Codex GPT-6 Sol",
    "provider": "codex-cli",
    "endpoint": "codex-cli://worker",
    "model": "gpt-6-sol",
    "secretName": "CODEX_AUTH_JSON",
    "role": "worker",
    "parameters": {
      "effort": "high"
    }
  }
}
```

Pair the step with `fallbackNeuronId` if you want runs to fall back to a metered neuron when the subscription hits its usage limit:

```json
{
  "type": "neuron",
  "config": {
    "neuronId": "codex-gpt-6-sol",
    "fallbackNeuronId": "sonnet-5",
    "userPrompt": "{{state.data.prompt}}",
    "outputField": "data.answer"
  }
}
```

### Worker environment variables

- `CODEX_CLI_BIN`: path to the `codex` binary (default: `codex` on `PATH`).
- `CODEX_CLI_MAX_CONCURRENT`: maximum concurrent Codex CLI children per worker replica (default: `2`).
- `CODEX_CLI_QUEUE_WAIT_MS`: maximum wait time in the per-worker slot queue (default: the step's timeout).
- `REDIS_URL`: required for coordinated OAuth refresh across workers.

## 3. Error codes

| Error code | Fallback hop? | Meaning and action |
|---|---|---|
| `codex_no_token` | No | `secretName` did not resolve an `auth.json` payload. Set `secretName` on the neuron and add the secret to RedSecrets. |
| `codex_invalid_auth` | No | The secret is not a valid ChatGPT `auth.json` (malformed JSON, missing `tokens.access_token`, or contains an `OPENAI_API_KEY` / `auth_mode: "apikey"`). Store the output of `codex login --device-auth`. |
| `codex_auth_required` | No | The ChatGPT sign-in expired, was revoked, or its refresh token was reused/invalidated. Re-run `codex login --device-auth` in an empty `CODEX_HOME` and update the secret in RedSecrets. |
| `codex_secret_write_failed` | No | An OAuth refresh was required, but the engine could not persist the rotated token back to RedSecrets or could not coordinate via `REDIS_URL`. Check worker RedSecrets write permissions and `REDIS_URL`. |
| `codex_bad_model` | No | The neuron's `model` is missing/invalid or Codex rejected the model or `parameters.effort` for the ChatGPT account. Edit the neuron document. |
| `codex_prompt_too_large` | No | Combined system and user prompt exceeded the 4 MiB sanity cap. Shorten the prompt. |
| `codex_bad_structured_output` | No | The step declared `structuredOutput`, but Codex returned text that did not parse as JSON. |
| `codex_tool_denied` | No | Security guard tripped: the CLI attempted a forbidden built-in ability (shell, file edit, web search, sub-agent, image view) or a non-`redbtn` MCP server. The child was killed immediately and the event was audited on the run record. |
| `codex_bridge_invalid` | No | Internal error: the per-run MCP bridge config did not contain only the private `redbtn` server. |
| `codex_spawn_failed` | Yes | The `codex` binary could not be spawned (not installed or not executable on this worker). |
| `codex_rate_limited` | Yes | ChatGPT subscription usage limit or HTTP 429 rate limit reached. Configure `fallbackNeuronId` to continue on another neuron. |
| `codex_queue_timeout` | Yes | The step waited out its queue budget for a local worker slot. Raise `CODEX_CLI_MAX_CONCURRENT` or add workers. |
| `codex_refresh_lock_timeout` | Yes | Timed out waiting for Redis or another worker's OAuth refresh lock. |
| `codex_timeout` | Yes | The step exceeded its wall-clock `timeoutMs` budget and the child process group was killed. |
| `codex_failed` | Yes | The CLI exited without a `turn.completed` event or exceeded the 32 MiB stdout limit. |
| `codex_error_result` | Yes | Codex reported `turn.failed` for an upstream operational error (such as a 5xx or disconnected stream). |
