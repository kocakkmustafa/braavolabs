# Plan and spec review on the phone (KOD-07)

Mounted at `/api/v1/artifact-review/v1`. The computer publishes one complete plan or spec, the linked phone reads all of it and
signs APPROVED or REJECTED, the computer reads the outcome. **A decision starts nothing.** Every outcome says `executes: false`.

Switch: `ARTIFACT_REVIEW=true` on the API, together with the pairing executor (`PAIRING_PASSWORD_SESSIONS`, `PAIRING_DATABASE_URL`).
Off, or without the executor: every route answers 404. Run `packages/db/scripts/artifact-review-grants.sql` first; with the switch
on, start-up refuses a pairing role that lacks one of these grants.

Every request is a JSON `POST` with the sign-in token and the pairing handle in `x-braavo-pairing-handle`. Everything refused
answers the same `403 {"error":"denied"}`, `Cache-Control: private, no-store`, 120 requests a minute per person.

| Route | Side | Body | Answer |
|---|---|---|---|
| `/publish` | computer | `{pipelineId, replaces, draft:{kind, sessionId, revision, digest, text}}` | `{approvalId}` |
| `/abort` | computer | `{revision, approvalId?}` | `{aborted:true}` |
| `/outcome` | computer | `{approvalId, draft?:{revision, digest, sessionId}}` | the closed outcome |
| `/pending` | phone | `{}` | `{serverNowMs, review}`; `review` is null or the fields to sign, never the text |
| `/preview` | phone | `{approvalId}` | the complete text and the fields to sign |
| `/decide` | phone | `{approvalId, confirmation}` | the receipt |

- `kind` is `PLAN` or `SPEC`; `text` is 1 to 32768 characters; `digest` is its SHA-256; text with signs that turn the writing direction is refused, because the phone never shows it; `draft.sessionId` is the computer's own
  work session and part of what is signed; `replaces` is null or the open review this one takes the place of.
- **Run.** A review hangs on a run row `pdr_…` of the named workflow, which the person must be able to see in an active company. It is
  an anchor: no worker, resume, retry or step gate touches it, it costs no quota, is left out of usage, report and summary counts (the plain run list shows it) and never holds the
  workflow's schedule back, and it closes with the review.
- **Lifetime.** Five minutes, never past the end of either pairing session. The database clock decides.
- **Text.** Stored only while it can be signed. It is erased by the decision (same transaction), an abort, a replacement, or at the
  latest by a timer after the lifetime; when the process went away before that, by the person's next publish or the hourly sweep
  (also with the switch off again, as long as the pairing executor is there). The digest stays. No trace or error report carries it.
- **Limit.** 200 published drafts per person in 24 hours, replaced, withdrawn and refused ones included.
  With `APPROVALS_WAIT` (default OFF) the same draft (session, kind, digest) published again under a new revision counts once; there are at most 2,000 publishings a day.
- **Nobody answered.** The same timer and sweep close the review, and the computer then reads INVALIDATED.
- **Order.** The live draft row orders an abort against a decision: either the decision committed first and stands, or it finds no
  draft and is refused. An abort after a decision is refused too: `{aborted:true}` always means that nobody signed. A revision is published once; when nothing was published it may be sent again.
- **Outcome later.** The publishing session reads it with `approvalId` alone. A later sign-in of the same person on the computer adds
  `draft`; all three values must match what was published. Revoking the publishing session (sign-out, password change) ends that;
  running out does not.
- `lock_artifact_review` and `artifact_decision_audited` answer only the pairing role.
