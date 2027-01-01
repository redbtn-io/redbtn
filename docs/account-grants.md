# Account grants

`account.capabilityProfile` is what an account may do. It sits on the account
document (`loadAccountDoc`), is managed by an operator, and has the shape of a
graph's `capabilities`:

```json
{ "capabilityProfile": { "name": "ops", "capabilities": [
  { "resource": "exec", "actions": ["execute"], "selector": "env_abc123" },
  { "resource": "state", "actions": ["read", "write"], "selector": "*" }
] } }
```

Only operators write this field. The hub must keep it out of anything a user can
edit.

## What a run gets

Read at the start of every run, for `connectionIdentityUserId ?? userId`:

graph declaration ∩ engine override (if any) ∩ account grants

| Account | `exec`, `computer`, `environment`, `workspace`, `browser`, `device` | Other resources |
|---|---|---|
| no `capabilityProfile` | denied | as the graph declares (none declared: unrestricted) |
| has one | only what the graph (or override) and the account both grant | only what every declaring side grants |
| malformed, or unreadable | denied | denied |

A graph that declares nothing gets no fail-closed resource from its account.
An account's `exec:execute@*` covers workspace grants, as it does elsewhere. A
workspace grant by `ws_` id and one by repository name do not overlap: name the
workspace the same way on both sides.

## Nested graphs

A subgraph, a graph used as a tool and an `invoke_graph` child never get more
than their caller. A graph's own declaration can only narrow. Grants derived
during a run (a workspace checkout's `exec`) are not handed on to a nested graph
that declares its own profile, or to a child run.

## Before deploying

Give every account that runs agents a `capabilityProfile` first. Without one,
graphs that declare `exec` and the other fail-closed resources stop getting them.
Org principals (`org:<id>`) have no account document, so their runs get none.

## Outside this check

- `PERMISSIONS_SHADOW=true` still only logs a fail-closed denial.
- A neuron step of an unprofiled run still checks out its owner's workspace
  (see [workspace-capabilities.md](workspace-capabilities.md), section 6).
- Calls made outside `run()` (voice and stream sessions) are not checked against
  the account.
