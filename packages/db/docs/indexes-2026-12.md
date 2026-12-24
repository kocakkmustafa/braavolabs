# Eight indexes with a measured gain (GUV-05)

Migrations `20261225100000` to `20261225100700`. Each index names the query it serves; one that showed no gain stayed out.

## How it was measured

PostgreSQL 18.6 on a Mac with other work running, made-up rows: 200 tenants (one of them with 10 % of all runs), 200,000 runs over
180 days, 800,000 steps, 960,000 tool calls, 150,000 memory items, 200,000 edges, 133,000 loop receipts, 133,000 tool
completions, 40,000 reviews, 20,000 hand-overs. The queries were sent through Prisma with the where-clauses of the code. Time is
the median of 7 (deletes: 3, rolled back) after one warm round. Pages (8 kB, read or found in memory) do not depend on the load
of the machine and are the better number. All eight indexes were there in the "after" column.

Not measured: a server of the production size or version, and row-level security (the queries ran as the owner of the tables).
PostgreSQL 18 can skip over the first column of an index, 16 cannot, so the "before" of the receipt tables is not better on 16.

| Index | Query | ms before | after | pages before | after |
|---|---|---|---|---|---|
| `runs(pipeline_id, created_at DESC)` | runs of a tenant this month (`dashboard/router.ts`), large tenant | 48.8 | 4.4 | 20,484 | 2,960 |
| | the same, small tenant | 3.7 | 1.8 | 939 | 184 |
| | runs of a company in 7 days (`agent/registry.ts`) | 16.9 | 2.4 | 10,225 | 445 |
| | cost of the month (`billing/forecast.ts`) | 22.6 | 26.3 | 20,440 | 2,916 |
| | failure streak of a schedule (`pipeline/runner.ts`) | 8.3 | 2.5 | 2,262 | 815 |
| `run_steps(agent_id, created_at)` | steps per agent this month (`dashboard/router.ts`), small tenant | 232.7 | 3.5 | 48,012 | 93 |
| | tools per agent, small tenant | 451.3 | 4.2 | 49,798 | 1,110 |
| | delete an agent (`company/router.ts`) | 1,346 | 17 | 53,779 | 8,354 |
| `tool_calls(tool_name, created_at)` | calls of a tool in the last minute, before each limited call (`agent/tool-executor.ts`), common tool | 705.4 | 4.7 | 220,351 | 73 |
| | the same, rare tool | 22.4 | 4.4 | 10,005 | 66 |
| `memory_edges(to_id)` | incoming edges of a memory item (`memory/src/graph.ts`) | 95.8 | 2.0 | 53,101 | 87 |
| | delete 20 memory items (cascade of a company) | 3,309 | 2.9 | 39,753 | 452 |
| `handoff_ledger(run_step_id)`, `run_loop_receipts(run_id)`, `run_tool_completions(run_id)`, `artifact_reviews(run_id)` | delete 20 runs with their steps (cascade of a pipeline, `pipeline/router.ts`) | 2,218 | 16 | 66,692 | 3,032 |

The last four belong together: without them every deleted run or step reads the whole child table once. That was looked at
separately only for the reviews: with the other three in place, adding it took the same delete from 78 to 16 ms.

Cost: the eight take about 60 MB on this data. 20,000 inserted steps or tool calls showed no slower time with them than without; the
machine was too busy to name the difference.

## Left out

| Candidate | Why |
|---|---|
| `runs(status, created_at)` | the search for stuck runs already takes `runs(status)`: 233 pages before and after |
| `memory_items(company_id, status, last_used_at DESC)` | less than twice as fast; every recall writes `last_used_at` and would have to write the index too |
| `approvals(decided_by)` | only deleting a user reads it, once per deletion, 2,800 pages |
| `tenant_connectors(connector_id)`, `media_assets(company_id)`, `skill_reports(version_id)` and other foreign keys to users, agents, companies and connectors | one read of a small table for a rare deletion; not measured |

`runs(pipeline_id)` and `tool_calls(tool_name)` are covered by the new indexes now. They stay: dropping an index is a separate step,
after the new ones were seen in use.

## How it is built on a filled table

- Prisma sends a migration file as one query, and PostgreSQL runs several statements of one query in one transaction.
  `CREATE INDEX CONCURRENTLY` is refused inside a transaction. So each index stands alone in its file.
- `CONCURRENTLY` lets reads and writes go on. It reads the table twice and waits for transactions that are already open, so a long
  transaction holds it up, without blocking others. In the trial, writes to both tables went on while all eight were built (13 s).
- If a build breaks off, it leaves an index marked `INVALID`, which `IF NOT EXISTS` would take for a finished one. Look before the retry:
  `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` then `DROP INDEX CONCURRENTLY <name>;`.
- Way back: `DROP INDEX CONCURRENTLY <name>;`. No data and no code depends on them.
