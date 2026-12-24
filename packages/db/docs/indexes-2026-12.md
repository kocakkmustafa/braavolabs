# Nine indexes with a measured gain (GUV-05)

Migrations `20261225100000` to `20261225100800`. Each index names the query it serves; one that showed no gain stayed out.

## How it was measured

PostgreSQL 18.6 on a Mac with other work running, made-up rows: 200 tenants (one of them with 10 % of all runs), 200,000 runs over
180 days, 800,000 steps, 960,000 tool calls, 150,000 memory items, 200,000 edges, 133,000 loop receipts, 133,000 tool
completions, 40,000 reviews, 20,000 hand-overs. The queries were sent through Prisma with the where-clauses of the code. Time is
the median of 7 (deletes: 3, rolled back) after one warm round. Pages (8 kB, read or found in memory) do not depend on the load
of the machine and are the better number. The first eight indexes were there together in the "after" column; the ninth (`memory_items`) was measured after them, pages only.

Not measured: a server of the production size or version, and row-level security (the queries ran as the owner of the tables).
PostgreSQL 18 can skip over the first column of an index, 16 cannot, so the "before" of the receipt tables is not better on 16.

| Index | Query | ms before | after | pages before | after |
|---|---|---|---|---|---|
| `runs(pipeline_id, created_at DESC)` | runs of a tenant this month (`dashboard/router.ts`), large tenant | 48.8 | 4.4 | 20,484 | 2,960 |
| | the same, small tenant | 3.7 | 1.8 | 939 | 184 |
| | runs of a company in 7 days (`agent/registry.ts`) | 16.9 | 2.4 | 10,225 | 445 |
| | cost of the month (`billing/forecast.ts`) | 22.6 | 26.3 | 20,440 | 2,916 |
| `run_steps(agent_id, created_at)` | steps per agent this month (`dashboard/router.ts`), small tenant | 232.7 | 3.5 | 48,012 | 93 |
| | tools per agent, small tenant | 451.3 | 4.2 | 49,798 | 1,110 |
| | delete an agent (`company/router.ts`) | 1,346 | 17 | 53,779 | 8,354 |
| `tool_calls(tool_name, created_at)` | calls of a tool in the last minute, before each limited call (`agent/tool-executor.ts`), common tool | 705.4 | 4.7 | 220,351 | 73 |
| | the same, rare tool | 22.4 | 4.4 | 10,005 | 66 |
| `memory_items(company_id, status, last_used_at DESC, created_at DESC)` | the ten items an agent gets with every step (`agent/context-builder.ts`), company with 15,000 items | | | 6,165 | 13 |
| `memory_edges(to_id)` | incoming edges of a memory item (`memory/src/graph.ts`) | 95.8 | 2.0 | 53,101 | 87 |
| | delete 20 memory items (cascade of a company) | 3,309 | 2.9 | 39,753 | 452 |
| `handoff_ledger(run_step_id)`, `run_loop_receipts(run_id)`, `run_tool_completions(run_id)`, `artifact_reviews(run_id)` | delete 20 runs with their steps (cascade of a pipeline, `pipeline/router.ts`) | 2,218 | 16 | 66,692 | 3,032 |

The minute of the tool limit was empty in this data. With 500 calls in it the count read about 4,000 pages, because each call is
followed to its company.

The last four belong together: without them every deleted run or step reads the whole child table once. Dropped one at
a time, each made its foreign-key check of this delete take 72 to 1,593 ms instead of 2 to 24 ms.

Cost: the first eight take 79 MB on this data. 20,000 inserted steps or tool calls showed no slower time with them than without; the
machine was too busy to name the difference.

## Left out

| Candidate | Why |
|---|---|
| `runs(status, created_at)` | the search for stuck runs keeps using `runs(status)` when this one is there too |
| `memory_items(company_id, status, updated_at DESC, id DESC)` | would serve the memory list (6,199 pages to 5), which a person opens now and then; every recall changes `updated_at`, and one index of that kind is enough |
| `approvals(decided_by)` | read when a user is deleted or exports the personal data, once each, 2,800 pages |
| `tenant_connectors(connector_id)`, `media_assets(company_id)`, `skill_reports(version_id)` and other foreign keys to users, agents, companies and connectors | one read of a small table for a rare deletion; not measured |

`runs(pipeline_id)` and `tool_calls(tool_name)` are covered by the new indexes now. They stay: dropping an index is a separate step,
after the new ones were seen in use. The ninth has a price: a recall changes `last_used_at` of up to ten items, and each change now writes the index.

## How it is built on a filled table

- Prisma sends a migration file as one query, and PostgreSQL runs several statements of one query in one transaction.
  `CREATE INDEX CONCURRENTLY` is refused inside a transaction. So each index stands alone in its file.
- `CONCURRENTLY` lets reads and writes go on. It reads the table twice and waits for transactions that are already open, so a long
  transaction holds it up, without blocking others. In the trial, writes to steps and tool calls went on while eight were built (13 s).
- These files cannot set time limits of their own, and `migrate deploy` uses one connection: limits set for the session by an earlier
  migration of the same run stay in force (`20261224000800` sets 3 s for locks and 30 s for statements). A long transaction or a large
  table then breaks the build off. So apply these nine in a run after the earlier migrations, or build them by hand first under the
  same names; `IF NOT EXISTS` then passes over them (`docs/runbooks/deploy-rollback.md`).
- If a build breaks off, it leaves an index marked `INVALID`, which `IF NOT EXISTS` would take for a finished one. Look before the retry:
  `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` then `DROP INDEX CONCURRENTLY <name>;`.
  Prisma refuses the next run (P3009) until `prisma migrate resolve --rolled-back <migration>`; the runbook says who decides that.
- Way back: `DROP INDEX CONCURRENTLY <name>;`. No data and no code depends on them.
