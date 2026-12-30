# Lending Environments to Run an agent

## CLI and web contract

Submit the usual authenticated, direct run for graph `run-agent`. Add **one string array** called `use` beside `task` and `where` in the run input. Omit it or send `[]` for a workspace-only run. Do not persist the selection as a default, copy it from a previous run, parse it from the task or automatically retry with a different selection.

```sh
redbtn lane "Playtest the build" --use alphaSystem --use env_chrome --use Controller
```

```json
{
  "graphId": "run-agent",
  "input": {
    "task": "Playtest the build",
    "where": "repo:acme/game@beta",
    "use": ["alphaSystem", "env_chrome", "Controller"]
  }
}
```

Each repeated CLI flag contributes one element, preserving spaces in quoted names. The web form should render the optional `environments` field as a multi-select of the signed-in user's connected Machines, Browsers and Devices. Show the name, kind and ID, submit the exact `environmentId` strings, and start each form empty. Clients supply no identity, installation ID, capability profile, grant, tools or lock settings. The engine receives `run(red, input, options)` with the authenticated user and graph ID in options. Use the normal direct chat/API trigger. Child, model-driven, scheduled, override and delegated runs cannot request loans.

Surface the run's terminal error and `status` events, including the description of a wait. A missing, ambiguous, unsupported or offline selection fails the entire request before any workspace or library step. Exact IDs take precedence over case-insensitive whole names. Duplicate selections collapse to one ID. A public Environment owned by another account never qualifies.

## Access and turns

The worker reads the owner's active Environment rows and checks the gateway's live Redis presence for the installation. SSH-only `self-hosted` machines require a stored secret, have no such live presence, and can reuse a pooled SSH session. Connect the machine using redAgent or `redbtn connect` instead.

The worker derives exact grants in a separate scope per selected ID on the run control context. Only the original invocation can apply one, for a permitted tool after checking its explicit target. A normal profile lookup, checkpoint, subgraph or child never receives the loan. API neurons and the CLI socket share the native registry gate, including connector binding, kill switch, rate limit and audit. A change to the stored connector fails closed. A grant does not enforce filesystem or OS isolation on a personal machine. Shell access has the privileges of its connector, and a Browser can act in a signed-in session. Lend only accounts suitable for the task.

| Environment | Explicit argument | Tools |
| --- | --- | --- |
| Machine | `environmentId` | Commands and file tools on exec connectors. Desktop screen and input tools on a capable desktop agent. The CLI connector is headless. |
| Browser | `environmentId` | Targeted page, tab, recording and evaluation tools. No fleet listing, extension reload or manual lock management. |
| Device | `device` | Passive `device_describe`, `device_type`, `device_key` and the explicit HID command list in `device_run`. |

Device details come from the verified selection without sending even a status, functions or describe request to the board. Both dispatch and the wire command gate exclude system commands, firmware start acknowledgements, installs, restart, release and Wi-Fi changes. HID keyboard and mouse input affects the focused application on the Bluetooth-connected computer or phone. The board does not show the agent that screen.

Turns use the engine's Redis `RunLock` with resource key `desktop:<environmentId>` from the first interactive call through run teardown. Two separate command slots per machine are held per command or file operation. A busy call waits up to 60 seconds. Token-checked leases renew every 20 seconds and expire within 90 seconds of the last renewal after worker loss. Cancellation and normal or exceptional teardown stop renewal and release the locks. A lost token blocks further dispatch. Already delivered input or commands may have effects after cancellation.

## File transfers and reporting

`save_file_to_library` stays pinned to the checkout. `ssh_copy` accepts inline, URL or library sources and cannot directly pull a machine file into the checkout. Use `workspace_copy` for a direct binary transfer through the worker over the sessions' SFTP operations.

```json
{
  "environmentId": "env_pc",
  "direction": "to_machine",
  "workspacePath": "/workspace/build.zip",
  "machinePath": "C:\\playtest\\build.zip"
}
```

Use `to_workspace` to reverse the same path pair. The checkout comes from the engine's active checkout record. Each call copies one regular file of at most 8 MiB, subject to smaller connector limits, overwrites the destination and returns only the byte count. Use the checkout's existing save and shipping tools for artifacts and PRs.

The saved report records Environment names and IDs and attempted operations, including edited paths and transfer direction. The agent describes actual changes, cleanup and any remaining effects in its report. A tool invocation alone does not establish that a change succeeded.

Deploy the engine and reseed `ops/run-agent/run-agent.graph.json` together before enabling either client control.
