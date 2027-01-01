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
| `/publish` | computer | `{pipelineId, replaces, version?, draft:{kind, sessionId, revision, digest, text}}` | `{approvalId}` |
| `/abort` | computer | `{revision, approvalId?}` | `{aborted:true}` |
| `/outcome` | computer | `{approvalId, version?, draft?:{revision, digest, sessionId}}` | the closed outcome |
| `/pending` | phone | `{}` | `{serverNowMs, review}`; `review` is null or the fields to sign, never the text |
| `/preview` | phone | `{approvalId, version?}` | the complete text and the fields to sign |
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

## Version 2: words with a rejection

Switch: `ARTIFACT_REVIEW_WORDS=true` beside `ARTIFACT_REVIEW` (default off). It needs the migration `20270101120000_artifact_draft_words`
and the grants script run again; with it on, start-up refuses a pairing role that may not write the two columns.

Version 2 is **a rejection with words and nothing else**. An approval, a rejection without words and a withdrawn review are version 1
everywhere, byte for byte as above, also between two clients that know version 2. Nobody is asked for words that nobody will read:

1. The computer adds `version: "artifact-review.v2"` to `/publish`: it can show words.
2. The phone adds the same field to `/preview`: it can sign them. The answer has `version: "artifact-review.v2"` only when phone, computer
   and switch agree, and is otherwise the version 1 answer. Only then does the phone offer a field for words.
3. `/decide` takes `confirmation: {version: "artifact-review.v2", complete: true, revision, digest, decision: "REJECTED", words, envelope}`.
   The envelope is `braavo.signed-approval` with `version: 2`; its payload has one field more, `wordsDigest`, and the signed array begins
   with `"braavo.signed-approval",2,"ES256"` and ends with `"REJECTED",wordsDigest`. The receipt has `version: 2` and `wordsDigest`.
4. The computer adds `version: "artifact-review.v2"` to `/outcome`. The answer to a rejection with words then has that version and two
   fields more, `words` and `wordsDigest`. Show the words only when their SHA-256 is `wordsDigest`, and as the words of the person.

A client may always name version 2 to a server that has this page; one with the switch off answers in version 1. An older server refuses the
field. Clients are released after the server.

- **Words.** 1 to 1000 characters (Unicode code points), not only blanks. Refused: half pairs, signs that turn the writing direction, and
  every control character except tab and line feed. They are sent exactly as signed: no trimming, no normalising afterwards. `wordsDigest` is
  the SHA-256 of their UTF-8 bytes in lower-case hex. An outcome with words can have about 4,500 bytes. Signs without width (U+200B)
  are no blanks here: a phone that wants to refuse words nobody can see does so before it signs.
- **Once.** The transaction that answers `/outcome` with the words erases them. Asked again, `words` is null and `wordsDigest` still says
  that there were some. A computer that does not name version 2 takes nothing away.
- **Kept** for five minutes after the decision at most, by the database clock. After that `words` is null even where nothing has erased them
  yet; a timer, the person's next publish and the hourly sweep erase them, also with both switches off. They go with the account.
  The hourly sweep finds them at any age, also after days without a server.
  The digest stays, like the digest of the draft. No log, audit line, trace or error report carries the words.
- **Vectors:** `__tests__/artifact-review-vectors.json` holds version 1, version 2 and the allowed and refused words. Both clients copy
  it unchanged.
