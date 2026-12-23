# Signed provenance of a reviewed run (MAL-12, BRA-502)

`braavo skills from-run` (CLI) turns a successful, independently reviewed run into a skill draft. This route says, from the
platform's own rows, that the run behind a playbook was such a run, and signs it with the skill registry's key.

`GET /marketplace/templates/playbooks/:id/provenance`, for a member of the playbook's workspace, behind `PLAYBOOK_CAPTURE`
(OFF: 404).

| Answer | Meaning |
|---|---|
| 200 `{ statement, signature }` | `statement` is canonical JSON text, `signature` is ed25519 over exactly that text (base64) |
| 404 | flag off, not a playbook, or not a workspace of the caller |
| 409 + `code` | the run cannot be confirmed; the codes are `REFUSALS` in `playbook-provenance.ts` |
| 503 `signing_unavailable` | `SKILL_REGISTRY_PRIVATE_KEY` is not set. Nothing unsigned is given out |

Refusals come before the key is looked at. Every signature writes a `playbook.provenance_signed` activity row with the hash of
the text. Both happen in `signedRunProvenance`; the rules are the pure function `runProvenance`.

## Statement `braavo.run-provenance.v1`

`contract`, `issuedAt`, `run` (id, completedAt, resultStatus, commits), `review` (reviewer, reviewedAt, startedBy, activityId,
reviewerSetUpAgents), `job` (id, createdBy), `playbook` (id, capturedBy, capturedAt, definitionDigest, agentsDigest),
`evidence` (packHash, receiptHash), `permissionsUsed`. Ids only, no names, addresses or text of the run.

The registry signs manifests and revocation lists with the same key. Neither has a `contract` field, and a reader of this
statement must require the exact contract, so one can never pass as another.

## What must hold

- The playbook was captured from this run: a user can send `config` when creating a pipeline, so the marker counts only
  together with the `playbook.capture` row that capture itself wrote, and the steps still have the captured digest.
- The run was started by a person, completed with every step, and every approval was approved (a site permission question is no gate of the run and does not count here). An UNVERIFIED result counts only when the run
  could not touch code (`run/machine-check.ts`, playbook.md); it is asked again for every signature, so an agent that gets a
  code tool later ends it with `no_machine_check`.
- The approver is not the owner or starter, did not hand the run over or take it over, did not ask for a site permission in it, did nothing else on the run except spend approvals and ordered-review verdicts,
  and no row says that they created or edited the job. Every action on the job counts except the few in `JOB_HARMLESS`
  (schedule pause, digest, budget), so an action added later refuses until somebody looks at it.
- Nothing changed after the approval, and the playbook was captured after it.
- Chat that reaches no agent (a message to a finished run, an edit of a message) counts neither as work nor as a change.
- The receipt says COMPLETED (needs `JOB_STATE_DUAL_WRITE`), the evidence pack is whole, tests passed when there were any,
  and at least one tool was used. A run with more than 200 different tools is refused with `too_large`, never judged by a part.

## Said, not refused

- `run.resultStatus` UNVERIFIED: the run could not touch code, so no diff, test or pull request confirmed its result. It rests on
  the review alone (see playbook.md).
- `job.createdBy` is null when no row names the creator (a template install, a plan card, an old job).
- `review.reviewerSetUpAgents`: the reviewer created or edited an agent that worked in the run, at any time. In a small team
  the reviewer is often the person who set up the agents; the reader decides. Null when no row names who made one of the
  agents (an import, a template, the company builder).

## Not covered

- One person with two accounts.
- What an activity row does not record. The statement is as good as `activity_log`. Known gap: `PATCH /pipelines/:id` saves,
  then updates the schedule in Redis, then writes its row; when Redis fails in between, that edit has no row.
- Revoking a statement. A signature stays valid when the run is changed later; asking again then gives 409.
- Installing anything: a signed statement is not a registry approval.

Tests: `__tests__/playbook-provenance.test.ts` (rules; `run-provenance.vector.json` is the same file as in the CLI's tests),
`src/__tests__/db/playbook-provenance.db.test.ts` (routes, tenants), `src/__tests__/db/reviewed-run-to-skill.db.test.ts` (the whole path
with the real runner and both switches on), `src/__tests__/db/run-tool-names.db.test.ts` (many calls: grouped and
limited by the database).
