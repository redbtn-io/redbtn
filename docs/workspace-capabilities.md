# Workspace capabilities (engine 0.0.296-alpha; PR-base rule 0.0.297-alpha)

A managed workspace (`ws_…`) can hold zero to ten GitHub repositories. Each has
its own configured branch. Operators can grant access to a workspace without
granting `exec:*`.

Code: `src/lib/permissions/workspace-grants.ts` (identities, decisions, derived grants),
`workspace-address.ts` (dispatch-time addressing), `tool-map.ts` (rules),
`nodes/universal/executors/neuronExecutor.ts` (`acquireWorkspaceForStep`: gate + derive),
`tools/native/workspace-{get,for-repo,by-name,ship,merge,task}.ts`, `get-workspace-task.ts`,
`save-file-to-library.ts`, `ops/workspace-task/`, `ops/run-agent/`.

## 1. Resource and actions

`resource: "workspace"`, FAIL-CLOSED (an unprofiled run gets none of it — exactly as when
these tools were `exec` tools). Actions form the redOps mode ladder; each is independent,
grant every one you need:

| action | tools / operations |
|---|---|
| `read` | `workspace_get`, `get_workspace_task` |
| `execute` | `workspace_for_repo`, `workspace_by_name`, `workspace_task`, and **checking the workspace out** (the neuron-step producer, `state.data.workspaceId`) — which DERIVES exec on that checkout, §4 |
| `write` | `workspace_ship` (push the checkout's branch, open a PR into the workspace's base; another base needs `write` on `<o>/<r>@<thatBase>`, §3b) |
| `control` | `workspace_merge` (merge a PR into its base branch) |

## 2. Selectors

The workspace must belong to the run's effective user, including the verified
caller on a delegated run. Organization runs use the organization principal
(`org:<id>`). A repository grant alone cannot confer another user's checkout or
GitHub installation. Workspace lookups treat foreign ids like missing ids.
When a step joins or ships from a checkout, its grants must cover both the
repositories held by the checkout and the current configuration.

A grant on the workspace id covers the workspace. Otherwise the profile must
cover **every configured repository** for the requested action. Separate grants
can combine. For example, `acme/web@beta` and `tools/api` together cover a workspace
containing `acme/web@beta` and `tools/api@main`. Neither grant suffices alone. A
scratch workspace has only its id. Repository identities match case-insensitively
and workspace ids match exactly.

Changing the list requires execute access to the current workspace and a
repository grant for each addition, including a change of base branch. The same
rule applies when `workspace_for_repo` binds an unused scratch workspace. That
tool refuses an existing workspace with multiple repositories.

| identity | example |
|---|---|
| workspaceId | `ws_0DA2G6LbYX3t` |
| canonical name `github.com/<o>/<r>@<base>` | `github.com/XiroEx/become@beta` |
| repo | `github.com/XiroEx/become`, `XiroEx/become` |
| repo at base branch | `XiroEx/become@beta` |

A workspace's free-form `name` is NOT an identity: `workspace_for_repo {name}` and
`workspace_by_name {name}` let the caller choose it, so otherwise a run could create a
workspace for any repository (or a repo-less workspace) and name it after one it holds a
grant on.

Selector syntax is the usual one: exact, `p*` (prefix), `p/*` (prefix jail), `*`, `none`.

## 3. How each call is addressed

| call | identities checked |
|---|---|
| `workspace_get {workspaceId}` | the workspace (+ its repo identities when it exists) |
| `workspace_for_repo {repo, branch?, name?}` | the workspace it finds (judged by its id and its REAL repo/branch, whatever `name` says); if none exists yet, the repo/branch it would be created with: `github.com/<o>/<r>@<branch>`, `github.com/<o>/<r>`, `<o>/<r>`, `<o>/<r>@<branch>` |
| `workspace_by_name {name}` | the workspace it finds (judged by its `ws_` id and its REAL configured repo/branch, never by `name`); if none exists yet, unscoped (needs `workspace:execute@*` or `exec:execute@*`) |
| checkout (producer) | the workspace doc (id + configured repo forms) |
| `workspace_task {workspaceId, …}` | the workspace. With `ship:true`, the parent also needs `write` on the entire workspace |
| `workspace_ship` | the workspace whose checkout THIS RUN holds in the bridge-pinned `environmentId` — recorded by the producer, or verified in Mongo (`activeCheckouts.$elemMatch {environmentId, runId}`). If `state.data.ws.workspaceId` names a different workspace, or no such checkout exists, the call is unscoped (needs `workspace:write@*`) |
| `save_file_to_library {path, libraryId, title?}` | dual check: `exec:execute` on the platform-pinned `environmentId` (never model-chosen; satisfied inside a checkout by §4's derived grant) **and** `knowledge:write` on `libraryId`. Only regular files inside the workspace directory (after remote `..` and symlink resolution) up to 25 MB by default |
| `workspace_merge {prUrl}` | `github.com/<o>/<r>` + `<o>/<r>` of the PR; if THIS run shipped the PR, also `<o>/<r>@<PR base>`, and — only when the PR targets the workspace's own base — the workspace's identities. So `workspace:control@ws_x` merges what the run shipped into ws_x's base; any other PR needs a repo-level selector |
| `get_workspace_task {runId}` | the task run's workspace |

## 3b. Pull requests into another base branch (0.0.297)

A write grant on the workspace (its ws_ id, or the bare repo) lets a run open pull
requests into the selected repository's configured base branch only.
A PR into ANY other branch, via `workspace_ship {base}` or `workspace_task {ship:true, base}`,
also needs a write grant naming that base: `<o>/<r>@<base>` or `github.com/<o>/<r>@<base>`
(or a wildcard / prefix selector covering it). Otherwise the call fails `FORBIDDEN` before
anything is pushed or started, and the denial is audited. `workspace:write@*` and the
legacy `exec:execute@*` are unchanged. A `workspace_task` child shipping into a non-default
base gets exactly `workspace:write@<o>/<r>@<base>` added to its derived profile.

## 4. Derived grants

When a run whose effective profile allows `workspace:execute` on a workspace checks it out
(the producer acquires a checkout, or binds to one Mongo says this run holds), the engine
adds `{resource:"exec", actions:["execute"], selector:"<checkout environmentId>"}` to the
profile scope in force (the run's, or a trusted subgraph's) and **drops it when the step
releases the checkout**. File and command tools (`run_command`, `read_file`, `write_file`,
`edit_file`, `glob`, `grep_files`, `list_dir`, `save_file_to_library`, `ssh_run_async`/`ssh_tail`/`ssh_kill`/
`ssh_jobs`) then work inside the checkout and nowhere else; every other environment stays
denied (exec is fail-closed). Grants are never derived from an `environmentId` that run
state merely claims. Derived state is per worker process and per run.

With multiple repositories, `workspace_ship` accepts a folder, `owner/name`,
`github.com/owner/name@branch`, or a GitHub HTTPS or SSH remote for `repo` and
each entry of `mergeOrder`. Matching ignores case and an optional `.git`.
Only `base` changes the pull request target. For a single repository the
tool ignores both `repo` and `mergeOrder`.

Without `repo`, checking multiple folders requires command access to this
checkout. Otherwise the tool asks for a repository. It can select one only
when exactly one has changes since checkout. The starting commit takes precedence
over the remote tracking branch in a kept working copy. It checks write permission for the whole workspace
before inspecting any folder or pushing. Call once per repository and pass the same `mergeOrder` array of
repository names on each call to include the set and merge order in every PR.
A merge uses the shipped repository's identities and base. It can annotate
the matching ship with a merge SHA but never adds a shipped URL.

Legacy single-remote configurations can include SSH users or HTTPS credentials.
The raw remote goes to the clone and push worker. The engine strips credentials
from repository metadata, tool results and prompts. New repository lists still
require credential-free GitHub HTTPS URLs.

Changing the repository list clears the parked runner reference. Shipping refuses
a folder that no longer matches the checkout. An explicit rename from the hub,
a different GitHub repository name in a checkout, or a PR for a different
repository requires manual review. Installation ids alone do not identify
repositories. They travel on the corresponding entries of the worker job only,
with the existing top-level id retained for single-repository operations.

## 5. `workspace_task` / `get_workspace_task`

`workspace_task {workspaceId, brief, ship?, base?, neuronId?}` starts a child run of the
system graph `workspace-task` (`ops/workspace-task/`, seeded with `seed.mjs`) and returns
`{runId, workspaceId, checkoutKey, ship, status: "queued"}` at once.

- Identity: the parent's owner, with the parent's run-as-caller delegation
  (`connectionIdentityUserId` / `secretsIdentity`), so the workspace, its GitHub
  installation and the checkout are the caller's.
- Profile: ENGINE-DERIVED, never broader than the parent —
  id grants cover that workspace and repository grants stay scoped to the
  configured repository and branch. Shipping adds write grants only for authorized
  targets (§3b). The worker profile is constrained by the worker
  graph's declared ceiling (`workspace:read/execute/write@*`). No `control`, no
  state/knowledge/exec grants; exec comes only from §4 on its own checkout. The override is
  a `run()` option only in-process engine code can set (`RunOptions.capabilityProfileOverride`).
- Worker: a CLI neuron (default `sonnet-5`, any neuron the owner has via `neuronId`) with
  the file/command tools (+ `workspace_ship` when shipping) given through `toolsFrom`,
  branch-mode checkout keyed `task-…`.
- **Not durable:** the child runs in-process (like `invoke_graph` wait:false). A worker
  redeploy kills it like any in-flight run and nothing requeues it.
- **Callable from a model (0.0.298):** the neuron tool-use loop and the CLI run bridge
  call native tools with `publisher: null`; `workspace_task`, `get_workspace_task` and
  `invoke_graph` then use the RUN's own publisher (run-control registry) for the child
  run's infrastructure. Before 0.0.298 they failed there with `UNAVAILABLE` /
  `parent_state_incomplete` and only worked from graph tool steps.

`get_workspace_task {runId}` → `queued | working | shipped | completed | failed |
interrupted | unknown`, the worker's summary and timestamps. A single-repository
task reports its newest pull request in `prUrl`. A multi-repository task returns
`prUrls` in ship order and the first PR in `prUrl`. Both the step and the status
tool read the stored checkout so earlier attempts survive a worker restart.
`interrupted` = the run was interrupted, or made no progress for 15 minutes (none since it
started, or since its last heartbeat: a killed worker): start the task again. Only
`workspace-task` runs of the same owner are visible.

## 6. Backward compatibility

- `exec:execute@*` passes every workspace action on every workspace (it could already do
  all of this): redboard-red, red-coder-ws-jail, red-ops-fleet-exec, exec-migration,
  redscan-pipeline, gemini-37-agent keep working unchanged.
- Unprofiled runs: workspace tools denied (as before, fail-closed); the producer still
  checks out (exec stays fail-closed for them, as before).
- Workspace tools stay under the exec runtime guard (kill switch, rate limit, durable
  audit; `workspace_for_repo`/`workspace_by_name`/`workspace_merge` audit-exempt as before) and are recorded in
  the hub's exec-attempt ledger as `exec`. `save_file_to_library` reads files on the pinned environment and stays under the full fail-closed exec runtime guard.

## 7. Declaring it on a graph (redOps "Workspace" attachment)

```json
{ "capabilities": { "name": "redops-op_…", "capabilities": [
  { "resource": "workspace", "actions": ["read"],    "selector": "ws_0DA2G6LbYX3t" },
  { "resource": "workspace", "actions": ["execute"], "selector": "ws_0DA2G6LbYX3t" },
  { "resource": "workspace", "actions": ["execute"], "selector": "github.com/XiroEx/become@beta" },
  { "resource": "workspace", "actions": ["write"],   "selector": "ws_0DA2G6LbYX3t" },
  { "resource": "workspace", "actions": ["control"], "selector": "github.com/XiroEx/become" }
]}}
```
View = read · Work = + execute (the id, plus the repo@branch form for
`workspace_for_repo`) · Ship = + write · Merge = + control. No `exec` grant is needed
for workspaces.

The hub accepts `workspace` grants once it pins engine 0.0.296. Like exec / computer /
environment they are PRIVILEGED: checking a workspace out runs an agent with a shell in
its container, so only an admin (accountLevel 0) can attach them to a graph, and a
non-admin's fork drops them unless their own user-level grants cover them.

## 7b. Desktop target hardening (same release)

Desktop tools resolve only the address the gate checked (`environmentId || machine`): an
`environmentId` that fails to resolve never falls back to `machine`; `environmentId` plus a
`machine` naming a different desktop is refused; a machine-only call under a scoped grant
needs an exact environmentId / installId / name (case-insensitive) match — fuzzy prefix /
substring lookup only for `'*'` grants, unprofiled runs or ungated tools.
