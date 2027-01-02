# Team seats · term and past entitlements (EK4-04, BRA-376)

`entitlement-match.ts` answers one question, read-only: given a tenant's entitlement
ledger, its historical plan and its current seat holders, which seats work now, which
are suspended, and may a manager add seats?

It builds on what is merged: the Codex local seat roster (`local.ts`, #718) and the
entitlement reducer (`billing/entitlement-reducer.ts`). The file itself
writes no row; who calls it is described under "Callers".

## Rules

| State | When | Seats | New seats |
| --- | --- | --- | --- |
| `team-active` | governing stream grants Team and renews | first `capacity` in assignment order | yes, below capacity |
| `team-ending` | Team paid, auto-renew off, before `endsAt` | same | yes, below capacity |
| `team-grace` | provider in payment grace; with `NO_PAYMENT_GRACE` on this is `not-team`, or the state of the paid period while only a change within it is unpaid | same | no |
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
- Capacity not known yet (`null`): nobody is suspended and no seat can be added.
- `monthlyUsdEstimate` multiplies active seats by `TEAM_SEAT_MONTHLY_USD`; without that
  setting there is no estimate. It is a display figure, not a charge.

## Database read

`readSeatEntitlement(tenantId, seats, now)` reads `tenants.plan` and the tenant's
`entitlement_events` in one `tenantTx` (RLS bound) and refuses to run unless the
caller is already in that tenant's context. Tested as the schema owner and as the
restricted runtime role `aicos_app` (`__tests__/db/ek4-04-seat-match.db.test.ts`); under
`aicos_app` one case proves that row-level security alone hides another tenant's ledger.
`team-legacy` also covers a tenant whose plan is literally `TEAM` without ledger history;
`past.legacyPlanMapped` is true whenever the historical plan name was mapped (any tier).

## Callers (switch `TEAM_SEATS`, off by default; the same on API and worker)

Off: the routes answer 404 and nothing below runs. On:

- `store.ts` keeps revisions and counted capacities as append-only `activity_log` rows.
  Before the first revision every open member holds a seat in the order of joining. A
  change names the revision it was made on; an older one is refused.
- Capacity comes from the provider: the quantity of the Stripe Team item (`stripe-seats.ts`)
  or the seat count of the App Store group purchase (`apple-seats.ts`), counted at purchase,
  at every provider notification and by "count again".
- Membership: a member who leaves or closes the account gives the seat back in the same
  transaction; the App Store is told after the commit and again later if it did not answer.
- A seat the App Store takes back is accepted at once. When a claim still waits for its answer, the
  message is kept as a row of its own (`team_seats.unclaimed`); the member loses the seat when the
  answer names it. No message has to be repeated for that.
- A store purchase without a seat number counts as one seat when it became Team on or after
  `TEAM_SINGLE_SEAT_SINCE`; otherwise its number stays unknown and nobody is refused. The
  store's own day of purchase decides, because a restore records an old purchase late. That
  day is the start of the store's whole chain; when an earlier row of ours shows Individual
  on the same subscription, our first Team row decides instead. Not seen: an Individual time
  our ledger has no row of, and an old Team buyer who ended it and came back; both keep an
  unknown number. The server does not start with `TEAM_SEATS` on and the date empty.
- The first seat stays with the buyer only in an App Store group purchase. The buyer of an
  ordinary purchase starts with the seat and may pass it on.
- A free test purchase of a store (TestFlight, App Review, licence tester) gives no Team plan:
  a new one is refused with `TEAM_TEST_PURCHASE`, and recorded ones are left out wherever the
  ledger is folded (`billing/test-purchases.ts`). Excepted are the workspaces named in
  `TEAM_SEATS_REVIEW_TENANTS`. A row without a recorded environment keeps counting.
- Nothing is sold beside a plan that is already paid: the web checkout answers
  `PLAN_ALREADY_PAID`, and `unrecordedPlan` tells the phone about a plan our other answers do
  not name: no ledger row, or money returned while the Stripe subscription still runs (end the
  subscription first). A web subscription on record that Stripe proves to be over stands in nobody's
  way, for the phone as for the checkout; without that proof nothing is sold. When Stripe does not
  know the ids on record the checkout answers 409 instead of 503: a person has to look. Two checkouts opened at the same time are not prevented.
- A full refund ends the plan of the subscription its invoice names, and later changes of that
  subscription give Team back only for a period that began after the refund; an event that does not say when its
  period began gives nothing back. A refund of an invoice whose lines all paid for time that was already over leaves the
  running period alone: that one has its own invoice. While that
  invoice is unpaid, Stripe's own events (failed payment, end) decide. A change that arrives before the refund of its
  period is ended when the refund arrives. The invoice's own end decides what "over" means: after a switch from month to
  year within a month, a full refund of that month's invoice before its end ends the plan too. Newer Stripe event versions do not name the invoice of a refund; then every
  full refund ends the plan. To move a refunded customer to another
  Team price in the same period, end the subscription and sell a new one. The exception is
  a refund of an invoice that only changed the number of seats on one Team price: the plan
  stays, and those seats count until the number is lowered, because Stripe bills them at the
  renewal.
- More Stripe seats are invoiced at once and count when paid; fewer are credited on the next
  invoice. While a payment fails no seat can be added.
- `gate.ts` refuses starting work without a working seat: runs, reruns, retries, resumed and
  continued runs, jobs, the pipeline builder, and setting up work that starts by itself (schedules, triggers, enrolling a contact in a mail sequence, letting a step of a schedule use the own computer; the last one is asked again at every scheduled run). So does every request that asks a
  model or a paid service on its own: research, comparison and chat (`/research`, `/cascade`), media generation, an
  outgoing call, the explanation of a failed run, and drafting or editing an agent in words.
  Planning a job (`/jobs/plan`) too. Approving a takeover (`HANDOFF`: another model goes on with a failed run) starts work
  as "continue" does: `/approvals/:id/decide` asks for the seat before it saves the yes, so the card stays open for somebody
  with a seat. Reading, stopping, pausing, refusing a takeover and deciding every other approval stay open, and so do words sent to
  a run that already works, searching and storing memory (one embedding each), and the short test of a model key.
- `/billing/seats` is the API of the panel on the billing page.

Prices, products and the sale itself are settings outside this code.
