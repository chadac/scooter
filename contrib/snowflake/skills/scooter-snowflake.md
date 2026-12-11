---
name: scooter-snowflake
type: knowledge
version: 1.0.0
triggers:
- snowflake
- snowflakecomputing.com
- warehouse
- query history
- query_history
- query profile
- merge into
- statement timeout
- snowsql
---

# Snowflake (scooter-snowflake)

The broker runs SQL against Snowflake for you with the operator's session
token injected. You never see the token. Send SQL, get rows back as JSON.

## Run a query

```bash
cat > /tmp/q.json <<'EOF'
{"sql": "select current_role(), current_warehouse(), current_version()"}
EOF
agent-broker snowflake/query -X POST -H 'Content-Type: application/json' -d @/tmp/q.json
```

Response:

```json
{"queryId": "01…", "columns": ["CURRENT_ROLE()", …], "rows": [["…", …]], "total": 1, "truncated": false}
```

Request fields:

| field       | default            | meaning                                          |
|-------------|--------------------|--------------------------------------------------|
| `sql`       | required           | one statement                                    |
| `role`      | operator's role    | another role; usually needs a person's approval  |
| `warehouse` | operator's default | `use warehouse` before the query                 |
| `timeout`   | broker default     | seconds to wait before returning the id          |
| `max_rows`  | broker maximum     | rows returned (capped); `truncated` says if cut  |

All values come back as strings (or `null`). Cast them yourself.

## Long queries

If the query is still running at `timeout`, you get
`{"queryId": "…", "status": "running"}`. The query keeps running. Poll it:

```bash
agent-broker snowflake/query/<queryId>
```

## Rules

- **One statement per request**, checked by its first keyword against the
  deployment's permissions. By default only reads run (SELECT, WITH, SHOW,
  DESCRIBE/DESC, EXPLAIN, LIST); writes, DDL, CALL, USE and SET get a 403.
  Do not try to get around this. If a fix needs a write, describe the
  statement and hand it to a human.
- **A 403 starting `ask:`** means a person must approve it (a write the
  deployment allows with approval, or another `role`). A card is in the
  conversation: stop, tell the user you are waiting, and retry the same request
  once it is approved.
- **Always `LIMIT`** exploratory queries and filter on dates or partitions.
  Every query costs warehouse credits.
- Prefer `count(*)`, `approx_count_distinct` and aggregates over pulling rows.
- The session is shared by every agent using the broker. Don't rely on
  `use database`/`use schema` from an earlier request. Use fully qualified
  names (`DB.SCHEMA.TABLE`).

## Errors

| status | meaning                                                          |
|--------|------------------------------------------------------------------|
| 400    | Snowflake rejected the SQL (syntax, privileges); see `error`     |
| 401    | token missing or expired, and no new one came from a sign-in     |
| 403    | denied by permissions, or waiting on an approval (`ask:`)        |
| 502    | Snowflake unreachable or returned something unexpected           |
| 504    | Snowflake timed out                                              |

A query can take a few minutes when the token has expired: the user may be asked
to sign in again before it goes through. A 401 means no new token came. It is
not something you can fix: report it and stop retrying.

## Investigating a slow or cancelled query

```sql
-- what happened to a query (needs monitor / account usage access)
select query_id, execution_status, error_message, warehouse_name, warehouse_size,
       total_elapsed_time/1000 as elapsed_s, queued_overload_time/1000 as queued_s,
       bytes_scanned, partitions_scanned, partitions_total,
       bytes_spilled_to_local_storage, bytes_spilled_to_remote_storage, rows_produced
from table(information_schema.query_history_by_warehouse(warehouse_name => '<WH>', result_limit => 100))
where query_id = '<query id>';
```

Use `SNOWFLAKE.ACCOUNT_USAGE.QUERY_HISTORY` for older queries (up to 45 min
lag, needs `IMPORTED PRIVILEGES` on the SNOWFLAKE database).

```sql
-- per-operator breakdown: which join or scan took the time
select operator_id, operator_type, execution_time_breakdown, operator_statistics
from table(get_query_operator_stats('<query id>'))
order by operator_id;

-- warehouse size, auto-suspend, cluster count, what's queued
show warehouses like '<WH>';

-- table size and clustering
show tables like '<TABLE>' in schema <DB>.<SCHEMA>;
select system$clustering_information('<DB>.<SCHEMA>.<TABLE>');
```

Signs to look for:

- `partitions_scanned` close to `partitions_total` means pruning isn't
  working. Look at join and filter predicates, e.g. `COALESCE` on cluster keys.
- Remote spill means the warehouse is too small for the join.
- A high `queued_overload_time` means the warehouse is contended.

If you get "does not exist or not authorized", the role can't see it. Say
which privilege is missing rather than guessing.
