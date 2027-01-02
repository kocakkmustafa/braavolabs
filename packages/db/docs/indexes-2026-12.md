# Twelve indexes with a measured gain (GUV-05)

Nine in the migrations `20261225100000` to `20261225100800`, three more in `20261228020100` to `20261228020300` (their own section). Each index names the query it serves; one that showed no gain stayed out.

## How it was measured

PostgreSQL 18.6 on a Mac with other work running, made-up rows: 200 tenants (one of them with 10 % of all runs), 200,000 runs over
180 days, 800,000 steps, 960,000 tool calls, 150,000 memory items, 200,000 edges, 133,000 loop receipts, 133,000 tool
completions, 40,000 reviews, 20,000 hand-overs. The queries were sent through Prisma with the where-clauses of the code. Time is
the median of 7 (deletes: 3, rolled back) after one warm round. Pages (8 kB, read or found in memory) do not depend on the load
of the machine and are the better number. The first eight indexes were there together in the "after" column; the ninth (`memory_items`) was
measured after them, pages only.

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
| `memory_items(company_id, status, last_used_at DESC, created_at DESC)` | the next ten items for a step (`memory/prompt-memory.ts`, behind a switch; read backwards, never used and longest unused each in one read), company with 15,000 items | | | 6,165 | 32 |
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
| `runs(status, created_at)` | measured again on 2026-12-28, see below: not used in ordinary operation |
| `memory_items(company_id, status, updated_at DESC, id DESC)` | would serve the memory list (6,199 pages to 5), which a person opens now and then; every recall changes `updated_at`, and one index of that kind is enough |
| `tenant_connectors(connector_id)` | measured on 2026-12-28, see below: a walk through the unique index of the table is enough at this size |
| other foreign keys to users, agents, companies and connectors | one read of a small table for a rare deletion; not measured |

`runs(pipeline_id)`, `tool_calls(tool_name)` and `memory_items(company_id)` are covered by the new indexes now: each is the first
column of one of them. They stay: dropping an index is a separate step, after the new ones were seen in use. The ninth has a price: a recall
changes `last_used_at` of up to ten items, and each change now writes the index.

## Three more, measured on 2026-12-28

Migrations `20261228020100` to `20261228020300`, with their own limits file `20261228020000_index_build_limits_2` directly before them: what the next sections
say about the nine and `20261225090000` holds for these three and that file in the same way.

PostgreSQL 16 (the major version of `ENV/compose.prod.yaml`) with made-up rows: 200 tenants (one with 10 % of the runs), 1,000 people,
1,000 companies, 200,000 runs, 200,000 approvals (four of five decided by a person), 6,000 connector installs, 50,000 images, 20,000 reports on
6,000 skill versions. Queries, medians and page counts as above; the page counts are those of the statement on the table itself, the time is
the whole operation. On PostgreSQL 18 the same plans and nearly the same pages.

| Index | Query | ms before | after | pages before | after |
|---|---|---|---|---|---|
| `approvals(decided_by)` | delete a person (`user/user.router.ts`) | 28.9 | 4.2 | 13,678 | 4,249 |
| | decisions of a person for the export (`user/personal-export.ts`), small tenant | 4.4 | 1.5 | 4,434 | 906 |
| | the same, large tenant | 19.5 | 14.6 | 96,228 | 20,304 |
| `skill_reports(version_id)` | open reports on the page of a skill (`skills-registry/skills.router.ts`) | 1.1 | 0.6 | 960 | 25 |
| | close the reports of a version | 1.5 | 1.0 | 955 | 6 |
| | delete a package with three versions (foreign key; no route does it today) | 3.7 | 1.2 | 958 for each version | 12 |
| `media_assets(company_id)` | delete a company, 50,000 images | 35.5 | 34.8 | 911 | 288 |
| | the same, 500,000 images | 22.4 | 5.9 | | |

The two rows of `media_assets` are two runs and compare only within a row; the second ran without the plans being written. With 50,000 images the
gain is not seen in the whole deletion, with ten times as many it is: the read grows with the images of all customers.

Not taken, with their numbers:

| Candidate | Measurement |
|---|---|
| `runs(status, created_at)` | the search for waiting runs (`run/pending-sweeper.ts`) keeps `runs(status)`: 40 pages and under 0.1 ms with 20 waiting runs, still not used with 200. It is used from about 2,000 waiting runs on and saves 1 ms there, 20 ms at 20,000, once per sweep; for that every run would write 6 MB more of index per 200,000 |
| `tenant_connectors(connector_id)` | the deletion of a connector finds its installs by walking the whole index `(tenant_id, connector_id, profile)`, which grows with all installs: 108 pages, 0.09 ms; with the index 62 pages, 0.02 ms; the whole deletion 1.7 and 1.4 ms |

Cost: 2 MB together on this data. 20,000 inserted approvals took 0.33 s with their index and 0.27 s without.

Tried on 2026-12-28 with the real files on that filled PostgreSQL 16, in one run behind a file that sets 3 s and 30 s, while another transaction
was open for 12 s: the first build waited for it, all three finished within 11 s and are valid. Approvals and reports were written all the
time; the slowest round of two writes took 61 ms, the start of `psql` included.

## One more, measured on 2027-01-02

Migration `20270102100100_artifact_drafts_left_words_idx`, with its own limits file `20270102100000_index_build_limits_3` directly before it. Partial:
`artifact_drafts(tenant_id, user_id) WHERE words IS NOT NULL`. Prisma cannot model the condition, so `schema.prisma` names it in a comment only.

PostgreSQL 16 in the cloud container, 200,000 made-up drafts of 200 tenants (one with 10 %), 50 of them with words; the queries as the pairing role,
row-level security on, pages and milliseconds of the statement alone.

| Query of the hourly clean-up (`approval/artifact-review-mount.ts`) | ms before | after | pages before | after |
|---|---|---|---|---|
| who has words left, large tenant | 14.4 | 0.1 | 6,270 | 2 |
| the same, small tenant | 3.1 | 0.1 | 909 | 1 |
| words of one person whose time is over, small tenant | 1.0 | 0.1 | 205 | 1 |

The index takes 16 kB here: a draft enters it with its words and leaves it when they are erased. Tried with the real files on that table while another
transaction was open for 8 s: the build waited for it past the 3 s of the files before, and is valid.

## How it is built on a filled table

- Prisma sends a migration file as one query, and PostgreSQL runs several statements of one query in one transaction.
  `CREATE INDEX CONCURRENTLY` is refused inside a transaction. So each index stands alone in its file.
- `CONCURRENTLY` lets reads and writes go on. It reads the table twice and waits for transactions that are already open, so a long
  transaction holds it up, without blocking others. In the trial, writes to steps and tool calls went on while eight were built (13 s).
- These files cannot set time limits of their own: a second statement in the file would put the build into a transaction.
- If a build breaks off, it leaves an index marked `INVALID`. Next section.
- Way back: `DROP INDEX CONCURRENTLY <name>;`. No data and no code depends on them.

## Time limits of the same run

`prisma migrate deploy` applies everything that is pending, in the order of the names, on one connection. A `SET` (not `SET LOCAL`)
in one file therefore holds for all files after it, until another file sets it again. No migration up to here resets it.
**The limits of the last file before the nine hold for all nine builds.**

`20261225090000_index_build_limits` stands directly before the nine and gives them 5 minutes to wait for a lock and 15 minutes to
build. A version of the code that holds this file needs neither of the two orders below for the nine. What stays true: no long transaction open
(a build still waits for it, now up to 5 minutes), and a build that takes longer than 15 minutes is cancelled as described below: for a
table of that size take order 2. The file helps only while it is pending together with the nine; on a database that has them it does nothing.
The nine share the 30 minutes of the deploy job, so for large tables order 2 stays the better one.
`scripts/deploy-platform.sh` takes a file with a `SET` for the whole connection only after a review by hand, as it does with every other pending file that sets
such limits. A deploy in which only the nine are pending passed that script without a review before this file and does not any more.
It does not help the three earlier concurrent builds named below. It sets long limits and not none because the check of the migrations
allows neither a `RESET` nor a missing limit, and because a build that waits for ever would hold the whole deploy.

The rest of this section describes a version without that file. These files of 2026-12-24 and 2026-12-25 run before the nine and set limits:

| Migration | `lock_timeout` | `statement_timeout` |
|---|---|---|
| `20261224000000_assignment_ended_reason` | 3 s | 30 s |
| `20261224000100_assignment_ended_reason_validate` | 3 s | 30 s |
| `20261224000300_paired_stop_executing_run` | 3 s | 30 s |
| `20261224000400_phone_installations` | 3 s | 30 s |
| `20261224000500_phone_installations_validate` | 3 s | 30 s |
| `20261224000600_watch_decision_commit` | 3 s | 30 s |
| `20261224000700_watch_decision_commit_validate` | 3 s | 30 s |
| `20261224000800_rls_fail_closed_switch` | 3 s | 30 s |
| `20261225000100_users_token_version` | 5 s | 60 s |
| `20261225000110_users_authority_version` | 3 s | 60 s |
| `20261225000200_second_steps` | 3 s | 30 s |

One of them pending in the same run is enough; with `20261225000200` among them it is 3 s and 30 s. Many older migrations set
such limits too, so the same is true for a database that is further behind. `20261225110000_run_owner`,
`20261225120000_outside_ask_type` and `20261225160000_approvals_wait` set limits as well, but run after the nine and do not touch them. `20261223002300`, `20261223002500` and
`20261224000200` are
concurrent builds too and stand under the limits of the files before them in the same way. So do older ones on a database that is
further behind: `rg -l CONCURRENTLY packages/db/prisma/migrations` names them all; treat every pending one like these three.

What follows: a build that takes longer than 30 s, or waits longer than 3 s for a transaction that is already open, is cancelled.
The run stops there (P3018), the files after it are not applied, and an index marked `INVALID` stays: no query uses it, writes may still pay for it.

**Two safe orders.** For both: no long transaction open, in any table of the database, a dump included; a build waits for it even on an empty table.

1. *Earlier migrations first.* One run with a version of the code that does not hold the nine yet, then a second run in which nothing
   that sets a limit is pending before them. With a version that holds all of them there is no first run: it applies everything at once.
   The three other concurrent builds named above are in that first run if they are pending: build them by hand first, as in order 2.
2. *The indexes by hand first.* Build each with the statement of its file, same name, `CONCURRENTLY`, one at a time, in a session
   without limits (`SHOW lock_timeout;` and `SHOW statement_timeout;` say 0). Check that none is `INVALID`, then deploy: `IF NOT EXISTS`
   passes over them. The same for the three others if they are pending. An index whose table or column does not exist there yet cannot be
   built by hand; the run builds it, on a new table within moments, but under the limits: that is why no long transaction may be open.

**Seeing and repairing a stopped build:**

1. `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;` lists it. Expected: no row. A build that is still
   running is listed too: `SELECT * FROM pg_stat_progress_create_index;` must be empty before anything is dropped.
2. `DROP INDEX CONCURRENTLY <name>;`, in a session without limits and outside a transaction. **Before** the next step: `IF NOT EXISTS` takes
   the broken index for a finished one, so without the
   drop the next run is green and the index stays `INVALID`.
3. Build it by hand as in order 2, or leave it to the next run. That run has no limits only if no file with a limit is pending before it.
4. Prisma refuses every run (P3009) until `prisma migrate resolve --rolled-back <migration>`; `docs/runbooks/deploy-rollback.md` says who
   decides that.
5. Run `migrate deploy` again, then the query of step 1 again.

Tried on 2026-12-26 with the real files, the Prisma of this repository and PostgreSQL 18, from `20261224000800` on in one run, while another
transaction was open for 12 s: without `20261225090000` the first build stood under 3 s and 30 s, was cancelled (P3018) and left
`INVALID`; with it all nine stood under 5 and 15 minutes, waited and finished, none `INVALID`. A database that already had every other
file took it as well. The tables were empty.

Tried before on 2026-12-26 with the Prisma of this repository and PostgreSQL 18 on small made-up tables: the limits of an earlier file were in force in a
later one; an open transaction stopped the build after 3 s (P3018) and left it `INVALID`; without the drop the next run was green and
the index still `INVALID`. Not tried: the 30 s limit on a large table, and PostgreSQL 16 for the first nine (the three of 2026-12-28 were tried on it, see their section).
