# Offline conversion funnel (YENI-27)

This is a working definition for synthetic analysis. It adds no tracking or data
source. The [product event allowlist](../../packages/api/src/lib/product-events.ts)
has no joinable history. In the [schema](../../packages/db/prisma/schema.prisma),
a plan, a mobile subscription and even a production entitlement purchase do
not establish a positive payment. Never infer cash collection from them.

## Example

From the repository root with the project's Node version, pass one JSON
fixture on stdin (up to 4 MiB). Use invented values only. Never pass customer
data, real identifiers, receipts or secrets. No database or credentials required.

```sh
node scripts/conversion-funnel.mjs <<'JSON'
{
  "registeredFrom": "2026-01-01T00:00:00.000Z",
  "registeredBefore": "2026-02-01T00:00:00.000Z",
  "observedBefore": "2026-03-01T00:00:00.000Z",
  "tenants": [
    {
      "ordinal": 1,
      "registeredAt": "2026-01-02T00:00:00.000Z",
      "runs": [{"status": "COMPLETED", "completedAt": "2026-01-03T00:00:00.000Z"}],
      "payments": [{"kind": "settled_charge", "at": "2026-02-04T00:00:00.000Z", "storeEnvironment": "production", "amountMinor": 100}]
    },
    {
      "ordinal": 2,
      "registeredAt": "2026-01-07T00:00:00.000Z",
      "runs": [{"status": "FAILED", "completedAt": "2026-01-08T00:00:00.000Z"}],
      "payments": []
    }
  ]
}
JSON
```

Expect 2 registered, 1 activated and 1 paid after activation. Rates are fractions
of the named denominator, respectively 0.5, 1 and 0.5. Zero denominators yield
`null`. Set the first tenant's `payments` to `null` to model missing evidence.
Then the paid count and both paid rates become `null`, while activation stays 0.5.

## How to interpret the result

- **Registered** counts new tenants created at signup, once per fixture-local
  positive integer ordinal. Memberships, additional seats and logins do not
  add registrations. Include the full registration cohort, even inactive tenants.
  Registration starts at `registeredFrom` inclusive and ends at `registeredBefore`
  exclusive. Use UTC timestamps with milliseconds throughout.
- **Activated** counts registered tenants with a first successful native pipeline
  run. Use the tenant's complete run history via Run → Pipeline → Company → Tenant.
  Use RunStatus and completion time. Only `COMPLETED` counts. It requires a
  completion timestamp at or after registration. Other statuses may have a
  null timestamp. Exclude external runs.
- **Paid after activation** counts activated tenants whose first positive
  production settlement came strictly after that first success. Use payment
  time, independent of webhook delivery. Ties and earlier payments cannot
  convert via subsequent renewals. This measures first payment, regardless
  of later refunds, cancellation or current access.
- **Payment evidence** is an input assumption. Each array asserts complete
  history, including payments before activation. An empty array means known
  absence. Use `null` for any missing or incomplete history. Even one such
  tenant in the cohort suppresses all paid metrics. Only `settled_charge`
  with `storeEnvironment` equal to `production` and positive integer
  `amountMinor` qualifies. A `grant`, a zero amount, or an environment of
  `sandbox`, `test`, `other` or `null` cannot convert. The script cannot
  independently verify settlement, completeness or tenant ownership.
- Both later stages end at `observedBefore` exclusive. It must be at least
  `registeredBefore`. Later registrations have less observation time, so
  compare cohorts with similar follow-up. There is no fixed per-tenant horizon.

Invalid fixtures fail without printing the input or a partial report.
