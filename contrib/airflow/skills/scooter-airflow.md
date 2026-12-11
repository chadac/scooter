---
name: scooter-airflow
type: knowledge
version: 1.0.0
triggers:
- airflow
- dag
- dagrun
- dag run
- task instance
- airflow logs
- airflow variable
---

# Airflow (scooter-airflow)

The broker calls Airflow's stable REST API (`/api/v1`) as the user, adding their
credential; send no cookie or token. The deployment's permissions decide what
you may do: by default reads go through, and writes need a person's approval.

```bash
agent-broker airflow/api/v1/<path>
```

Query strings pass through. Over HTTPS, the Airflow URL itself works too
(`curl "$url/api/v1/dags?limit=1"`).

## Rules

- By default, GET and HEAD are allowed, except connections, config, users and roles,
  which carry credentials: those need approval. So does every write (trigger, clear,
  pause or mark runs, set a variable). A deployment can change either.
- Make a change only when the user wants it, and say what you will do first. It comes
  back 403 with `ask:` in its message and puts an approval card in the conversation:
  tell the user you are waiting, and retry once it is approved. A plain 403 with an
  `X-Scooter-Policy` header is a denial: describe the action and hand it to a person.
- Always pass `limit` on list endpoints.
- Variables may hold SQL, config or secrets. Quote only what you need, and never
  paste anything that looks like a credential.

## When it fails

| status | meaning |
|--------|---------|
| 403 | denied, or waiting on approval (`ask:`; `X-Scooter-Policy`) |
| 401 | no credential, or an expired one |
| 404 | no such DAG, run or task |

An expired credential may make the broker ask the user to sign in again, then retry
once, so a first request after a quiet spell can take a few minutes. If it still fails,
report it and stop retrying.

## Recipes

```bash
# DAG definition and schedule
agent-broker airflow/api/v1/dags/<dag_id>

# Latest runs, or failed ones only
agent-broker 'airflow/api/v1/dags/<dag_id>/dagRuns?order_by=-execution_date&limit=5'
agent-broker 'airflow/api/v1/dags/<dag_id>/dagRuns?state=failed&order_by=-execution_date&limit=10'

# Task states and durations for one run (URL-encode run ids: + → %2B, : → %3A)
agent-broker 'airflow/api/v1/dags/<dag_id>/dagRuns/<run_id>/taskInstances?limit=100'

# One try's task log
agent-broker 'airflow/api/v1/dags/<dag_id>/dagRuns/<run_id>/taskInstances/<task_id>/logs/<try>?full_content=true'

# DAG source (file_token is in the dags/<dag_id> response)
agent-broker airflow/api/v1/dagSources/<file_token>

# A variable, e.g. SQL a task runs
agent-broker airflow/api/v1/variables/<key>

# Broken DAG files
agent-broker 'airflow/api/v1/importErrors?limit=20'
```

To compare a task's runtime over time, fetch the last N runs, then each run's task
instances, and tabulate `start_date`, `end_date`, `duration` and `state`.
