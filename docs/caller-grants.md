# Caller grant rollout

Start workers with `REDBTN_CALLER_GRANTS=audit` (the default). Existing graph and engine override checks stay in effect. The worker separately evaluates the proposed account ceiling. This phase leaves existing permissions available. Child isolation, session ownership and identity pinning are always active.

Count JSON events named `caller_grant_would_deny` by tool, resource and action across worker logs. For logs containing one JSON object per line, use

```sh
jq -Rr 'fromjson? | select(.event == "caller_grant_would_deny") | [.tool,.resource,.action] | @tsv' worker.log | sort | uniq -c | sort -rn
```

Counts are gate checks. A checkout can be checked more than once, and later runtime checks may also refuse a call. Include scheduled jobs, resumed lanes, linked chats, organization runs and nested graphs over a representative period. No arguments, identities, selectors or credentials are included. Voice dispatch outside run() continues to use its server-provided profile.

## What changes under enforcement

* The worker reads the verified connection caller's account at run start, or the owner for ordinary runs. A missing account, failed lookup or malformed profile denies mapped operations. Check organization and service principals that have no user document.
* A graph or engine override requesting exec, computer, environment, workspace, browser or device access needs corresponding account grants. A missing account profile grants none of those. A workspace checkout also needs execute permission. Verified checkouts can still derive scoped execution access.
* Explicit account profiles narrow data actions and selectors too. This includes global state via templates and transforms. An unprofiled account and graph retain ordinary data access.
* A nested graph cannot widen its parent's allowance or discard a restriction by mapping inputs. A parent with no profile passes an empty ceiling to profiled children. Delegated child runs retain the caller for connections. A continuation for a different recorded caller starts without the previous transcript.

Provision the necessary selectors on operator-managed accounts and graph declarations. Set `REDBTN_CALLER_GRANTS=enforce` and restart a canary worker. Repeat the representative workloads and check actual denials. Existing PERMISSIONS_SHADOW does not override caller enforcement. Return to audit to restore the earlier grant decisions.
