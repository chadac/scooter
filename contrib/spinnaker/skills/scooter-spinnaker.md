---
name: scooter-spinnaker
type: knowledge
version: 1.0.0
triggers:
- spinnaker
- pipeline execution
- deploy pipeline
- spinnaker execution
- rolling deploy
- canary
---

# Spinnaker (scooter-spinnaker)

`$SPINNAKER_GATE_URL` is Gate, Spinnaker's API, signed in for you; the broker adds the
session, so send no cookie or token. `agent-broker spinnaker/<path>` is the same.
It is **read-only** unless the deployment allows writes: triggering, cancelling or
editing a pipeline, evaluating an expression and `/proxies/` come back 403 with
`X-Scooter-Policy`; tell the user, don't retry. Never call `/auth/logout`: it is
always refused, as are encoded paths and `;` in a path.

A Deck link maps to Gate like this:
`https://<deck>/#/applications/<app>/executions/<id>?pipeline=<p>&stage=<n>`

```bash
G=$SPINNAKER_GATE_URL
curl -s "$G/pipelines/<id>" | jq '{name, status, startTime, endTime}'                 # the execution
curl -s "$G/pipelines/<id>" | jq '.stages[<n>] | {name, type, status, context, outputs}' # stage n
curl -s "$G/pipelines/<id>" | jq -r '.stages[] | select(.status|test("TERMINAL|FAILED")) | "\(.name) \(.status) \(.context.exception.details.errors // [] | join("; "))"'
curl -s "$G/applications/<app>/pipelines?limit=10" | jq -r '.[] | "\(.id) \(.name) \(.status)"'   # recent
curl -s "$G/applications/<app>/pipelineConfigs/<p>" | jq '.stages[] | {name, type}'         # definition
```

A stage of type `pipeline` runs a child pipeline: its execution id is in
`.context.executionId`; read that one the same way. `FAILED_CONTINUE` means the stage
failed and the parent carried on.

A 302, a login page or any HTML body means the session lapsed: tell the user to redo
their SSO sign-in for Spinnaker (the refresh picks it up within about a minute), then
retry. Don't try to sign in yourself.
