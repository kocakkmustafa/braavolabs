# Guest approval (EKP-09)

Status: private module, flag `GUEST_APPROVAL` (OFF). No route, no client, no
approval status change, no execution authority.

A guest is someone without an account who may answer one approval card. The
module `packages/api/src/modules/approval/guest-approval.ts` limits that answer:

- **Low risk only.** The card must be a tool card (`SPEND` type) for a tool the
  registry marks `riskLevel: "low"` with no approval requirement, no money,
  no paid provider call, no cost estimate, no external control, no
  always-gated flag and no question interrupt. MCP tools, hierarchical
  delegations, paired phone deliveries (`p16_` ids), deploy/merge tool names
  and cards with an amount above zero are refused. The registry decides; the
  card's own `riskLevel` stamp must also be `low` (it can only narrow).
- **Signed issue (EKP-08 signing condition).** A grant exists only when an
  approver of the run's company (verified email, `approval:decide`, company
  member) signs it with their own enrolled phone key: the AJS-08 ES256
  envelope over the domain-separated fields `guest-approval:<id>`,
  `guest-issue`, the hash of the exact card content plus the token hash, and the
  window end. The key, both pairing sessions and the APPROVE-claimed intent must
  be live, as in EKP-08. The key is read through the `lock_ordered_review_signer`
  definer (database clock, credential and both sessions share-locked until
  commit), so this works under the restricted runtime role `aicos_app`. The
  caller's transaction must be bound to the tenant (`tenantTx` inside
  `runWithTenant`); a system-scoped or unbound transaction gets no key and is
  refused.
- **Short window.** At most 15 minutes, never past the card's own expiry, the
  decide path's implicit 24 hour card ceiling or the run's deadline. One grant
  per card, ever (an unused grant that expired also closes the guest path for
  that card). Time is the database clock.
- **Single use.** The guest presents the token from the link. The server only
  ever stores its domain-separated SHA-256 hash. Redemption rechecks the
  window, eligibility, the card content, the issuer's role and membership and
  the issuer's live key, then claims the answer by compare-and-set on the
  card's metadata. A second or concurrent redemption is refused.

The answer is recorded in `approvals.metadata.guestApproval` (`decision`,
`consumedAt`) and in `activity_log` (`approval.guest.issued`,
`approval.guest.APPROVED|REJECTED`). The card stays `PENDING`.

## Not done yet

- No public guest route, link format, rate limit or client screen; no decide
  path consumes the recorded guest answer; no run resumes from it.
- Today the executor opens no approval card for a low-risk tool (autonomy
  pauses only on medium/high risk or money), so no live card qualifies: the
  path is closed by construction. Which medium-risk actions count as
  "suitable" for a guest is a product decision.
- A refusal after a database error leaves the transaction aborted; a future
  route must not keep using it. A later decide path or cron that rewrites a
  stale metadata copy could drop the guest record (activity_log keeps it).
