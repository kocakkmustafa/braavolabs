# Goal verification and the budget posture (EK2-02 d, BRA-415)

A local daemon finishes a goal; an independent reviewer looks at the evidence and
publishes one record per goal with `scripts/goal-verification.mjs` into a mount the
API can only read. `POST /api/v1/jobs/goal-verification` returns that record.

Before v2 the record covered the daemon's budget posture only as a hash the daemon
had computed. Nobody compared it with anything. v2 checks it.

## Contract

- `GET /goals/:id` of the daemon carries `goal.reviewBudget` (the exact JSON text of a
  `budget-posture-v2`) and `goal.reviewBudgetHash` (its SHA-256).
- The reviewer passes the platform company id from trusted records. The publisher
  hashes the text again, requires the same hash, the v2 version and that company, and
  writes `version: "goal-verification.v2"` and `budgetSha256` into the record.
- The request is strict: `{ version, goalId, companyId, revision, nonce, budgetPosture }`.
  `companyId` is the daemon's own id. Access is decided on `budgetPosture.companyId`,
  the platform company; the reviewed hash ties the two together.
- Answer: `{ result: <record + nonce> }`, or `{ result: null, refused: <code> }`.
- v1 requests get 400, v1 records are never read as valid. Nothing is upgraded.

The review and the budget are checked twice, before and after the audit row
(`job.goal_verification_read`), so a withdrawal or new spend in between wins. The record
is read once more after the last budget check, so one that expired or was withdrawn
during that check is not returned.

## What the server compares (`goal-budget-check.ts`)

| Code | Refused because |
|---|---|
| `no-review` | no current record for exactly this goal, revision and posture |
| `ledger-off` | `PROVIDER_SPEND_CAP` is not `true`: nothing to compare with |
| `posture-invalid` | not a strict `budget-posture-v2` |
| `period` | not the server's current UTC month |
| `participant` | an agent twice, a route that does not fit its provider, an Ollama cloud model, or its own budget line does not hold |
| `company` | the platform company is not active or the caller is not a member |
| `budget-mismatch` | the stated company budget is not the stored one |
| `budget-unreadable` | the stored budget is no valid amount, or any read failed |
| `reports-mismatch` | the usage reports under the posture's `source` differ in count, cost, unknown-cost count, company, route or reporter; or customer-key spend is stated and nothing was reported this month |
| `unknown-cost` | any unsettled unknown-cost report of this month in the tenant |
| `budget-used` | the company's or tenant's server total has reached the budget |

The server total is run and step costs or settled holds of the month's runs
(whichever is larger), holds settled this month for older runs, open holds at their
worst case, and client reports.

## Limits

- With `PROVIDER_SPEND_CAP` off, which is today's default, every review is refused.
- `ENV/compose.prod.yaml` mounts the review directory read-only into the API from the host
  path `GOAL_REVIEW_DIR`. Unset, the default, there is no directory and every review is refused.
  Use an absolute path. The publisher always writes to `/run/braavolabs/goal-verification`
  on its own host, so name that path when it runs beside the API.
- Create the directory before the API starts, owned by the reviewer; Docker would create it
  for root. Records are written with mode 0640, so the API's user (uid 1001) needs traverse
  right on the directory and read right on each new file, for example by a default ACL
  (`setfacl -m u:1001:rx,d:u:1001:r <dir>`), and no write right.
- A daemon that hides a call cannot be found out here. Reports carry no agent, so
  per-agent budgets and spend, and the daemon's dollar figures, stay its own word.
- The daemon's reports and their audit rows are found by call id prefix, read as a byte
  range from the two prefix indexes, so the cost follows this daemon's reports, not the tenant's.
- With usage reports on, a goal call the provider refused with a 4xx other than 408, or never
  received, is neither charged nor reported by the daemon. Any other failure keeps its
  estimate and is reported as of unknown cost, which refuses the review until it is settled.
- The check reads one point in time. It reserves nothing and grants nothing.
