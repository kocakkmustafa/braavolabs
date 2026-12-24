# Outreach sequences: what is asked before a mail leaves

Off unless `OUTREACH_SEQUENCES_ENABLED` and `OUTBOUND_EMAIL_ENABLED` are both `true` and the sender address and opt-out text are set.
While something is missing, enrolling is refused and a queued step is dropped without sending.

## Enrolling (`enroll.ts`)

- A person enrolls through `POST /outreach/sequences/:id/enroll`; an agent through the tool `email_send_sequence`, which waits for a
  person's approval at every autonomy level.
- `consentBasis` (3 to 500 characters) is required: when and how the contact agreed. It is kept in the activity log (`outreach.enroll`).
- Refused: company or sequence not active, no email step, contact without an address, address opted out anywhere in the workspace,
  three unanswered sequences, already enrolled.
- The first step is queued with its own delay. If that fails, the enrollment is taken back and the caller gets 503.

## Every step (`sequence-runner.ts`), in this order

1. Switches and legal settings; otherwise the job is dropped.
2. Enrollment active, account open, steps readable.
3. The consent record exists; otherwise PAUSED.
4. Global Stop, paused company or disabled sequence: asked again in an hour.
5. Address opted out (suppression list, or unsubscribed from any sequence): UNSUBSCRIBED.
6. Three unanswered mails to the address: ends.
7. The mail can be built with its opt-out link; otherwise asked again in an hour.
8. The daily number of mails of the plan, shared with drafts: full means again after 00:00 UTC.
9. The step is claimed in the database, then sent. Whoever claims it sends it, once.

Only email steps are sent. LinkedIn, X and TikTok steps are logged as `outreach.step_skipped`: they are work for a person.

When it is not certain whether a mail was accepted, the enrollment is PAUSED with `delivery_uncertain` and the mail is never repeated.

## Known limits

- There is no route that resumes a PAUSED enrollment.
- A step dropped because the switch is off is not queued again when the switch comes back. The enrollment stays ACTIVE without a job.
- The approval card of the agent tool shows ids and the consent basis, not the contact's name or the mail text.
