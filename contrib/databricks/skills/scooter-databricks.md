---
name: scooter-databricks
type: knowledge
version: 1.0.0
triggers:
- databricks
- dbsql
- unity catalog
- databricks sql
- spark job
- cloud.databricks.com
---

# Databricks workspaces (scooter-databricks)

Your workspace reaches the user's Databricks workspaces as the user. The broker's
forge proxy adds a short-lived token for each workspace's `/api/` and
`/serving-endpoints/` paths, and for every path of the Databricks Apps in
`DATABRICKS_APPS` (`{"<name>": ["https://<app>.databricksapps.com"]}`, e.g.
`$APP/logz/batch`, `POST $APP/invocations`). There is no token to find, and
`DATABRICKS_TOKEN` is a placeholder the proxy replaces. `"*"` in that list means
every app the workspace had when the broker started. Other app hosts are
unreachable: ask the user to add them (or, with `"*"`, to restart the broker).

```bash
echo "$DATABRICKS_WORKSPACES" | jq .     # {"<name>": "https://…", …}
H=$(echo "$DATABRICKS_WORKSPACES" | jq -r .dev)
curl -s "$H/api/2.0/clusters/list" | jq '.clusters[].cluster_name'
curl -s "$H/api/2.0/sql/warehouses" | jq '.warehouses[] | {id, name, state}'
```

The SDK and CLI work with `DATABRICKS_HOST=$H` (the placeholder token is already
set): `DATABRICKS_HOST=$H python -c 'from databricks.sdk import WorkspaceClient; print(WorkspaceClient().current_user.me().user_name)'`.
`agent-broker databricks-<name>/api/2.0/…` works too.

**Workspaces in `DATABRICKS_PATH_ONLY` work only through `agent-broker`.** They
are extra identities (another user, a service principal) on a host that another
workspace owns, so `curl "$H/…"` and the SDK act as *that* workspace. Use
`agent-broker databricks-<name>/api/2.0/… [curl args]`, e.g.
`agent-broker databricks-<name>/api/2.0/apps/<app> -X PATCH -H 'content-type: application/json' -d '{…}'`.
Their Databricks Apps aren't reachable from the workspace.

**Pick the workspace deliberately.** Ask which one if the user hasn't said. Never
write to, run jobs in, or change a production workspace without the user saying
so in this conversation. A SQL statement is a POST either way, so treat any
production statement that isn't a plain `SELECT` as a write.

**Access may need the user's approval.** A 403 with `X-Scooter-Policy` saying
"waiting for the user to allow … access" means an approval card is in front of the
user: stop, tell them which workspace and why, and retry when you're told they
approved. Reads (GET) and read-write (anything else, including running SQL) are
approved separately, so a first write may ask again. If they deny it, don't retry
or work around it.

A call can take a few minutes when the token has expired: the user may be asked to
sign in again before it goes through. A 401 means that workspace's token is missing
or expired and no new one came: tell the user, don't retry. A 403 means they lack
the permission.
