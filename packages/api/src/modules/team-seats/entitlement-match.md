# Team seats · term and past entitlements (EK4-04, BRA-376)

`entitlement-match.ts` answers one question, read-only: given a tenant's entitlement
ledger, its historical plan and its current seat holders, which seats work now, which
are suspended, and may a manager add seats?

It builds on what is merged: the Codex local seat roster (`local.ts`, #718) and the
entitlement reducer (`billing/entitlement-reducer.ts`). It changes no store product,
price, plan or subscription, writes no row, has no route and no flag.

## Rules

| State | When | Seats | New seats |
| --- | --- | --- | --- |
| `team-active` | governing stream grants Team and renews | first `capacity` in assignment order | yes, below capacity |
| `team-ending` | Team paid, auto-renew off, before `endsAt` | same | yes, below capacity |
| `team-grace` | provider in payment grace | same | no |
| `team-legacy` | no ledger history, `tenant.plan` maps to Team (e.g. `PRO`) | same | no (no verified term) |
| `not-team` | anything else (expired, refunded, revoked, Individual, review) | all suspended | no |

- The governing stream is chosen by the same fold the paid gates use (`foldStream`,
  `combineStreams`, `resolveEntitlement`): order-independent, highest effective tier,
  expiry checked at `now`. Ledger history, once present, wins over `tenant.plan`.
- Past entitlements: historical tiers map through `normalizePlanForEntitlement`
  (`PRO` → Team); ended (refunded or revoked) streams are counted. Suspension never
  deletes an assignment, so a later restore or renewal re-activates the same seats.
- Capacity is supplied by the caller (trusted roster or billing contract) and is never
  inferred from price or a client purchase claim. Seats over capacity are suspended,
  earliest assignment kept.
- `monthlyUsdEstimate` multiplies active seats by the existing catalog figure; it is a
  display estimate, not a charge.

## Database read

`readSeatEntitlement(tenantId, seats, now)` reads `tenants.plan` and the tenant's
`entitlement_events` in one `tenantTx` (RLS bound) and refuses to run unless the
caller is already in that tenant's context. Tested as the schema owner and as the
restricted runtime role `aicos_app` (`__tests__/db/ek4-04-seat-match.db.test.ts`); under
`aicos_app` one case proves that row-level security alone hides another tenant's ledger.
`team-legacy` also covers a tenant whose plan is literally `TEAM` without ledger history;
`past.legacyPlanMapped` is true whenever the historical plan name was mapped (any tier).

## Open

- No caller yet: membership refresh, persistent seat revisions, the seat-capacity
  source (Stripe quantity or store product) and billing contracts must be agreed
  before wiring (same gap as #718).
- Store support, product IDs, sale and live evidence stay founder decisions (pricing HOLD).
- Live evidence under the production `aicos_app` cutover waits for EKP-01 BRA-174.
