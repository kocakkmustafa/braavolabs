# Outreach sequences: what is asked before a mail leaves

Off unless `OUTREACH_SEQUENCES_ENABLED` and `OUTBOUND_EMAIL_ENABLED` are both `true` and the sender address and opt-out text are set.
While something is missing, enrolling is refused and a queued step is dropped without sending.

## Enrolling (`enroll.ts`)

- A person enrolls through `POST /outreach/sequences/:id/enroll`; an agent through the tool `email_send_sequence`, which waits for a
  person's approval at every autonomy level.
- `consentBasis` (3 to 500 characters) is required: when and how the contact agreed. It is kept in the activity log (`outreach.enroll`)
  with the address and the name of that moment.
- An agent also states the name and address of the contact and the name of the sequence. The approval list shows them with the consent
  and every mail of the stored sequence (`approval-card.ts`). If they are not the stored ones, the card shows no text and nobody is
  enrolled.
- Refused: company or sequence not active, no email step, contact without an address, address opted out anywhere in the workspace,
  three unanswered sequences, already enrolled.
- The first step is queued with its own delay. If the queue does not take it within ten seconds, the enrollment is taken back and the caller gets 503.

## Every step (`sequence-runner.ts`), in this order

1. Switches and legal settings; otherwise the job is dropped.
2. Enrollment active, account open, steps readable.
3. The consent record exists; otherwise PAUSED.
4. Global Stop, paused company or disabled sequence: asked again in an hour.
5. The contact still has the address the consent was given for; otherwise PAUSED. Address opted out (suppression list, or unsubscribed from any sequence): UNSUBSCRIBED.
6. Three unanswered mails to the address: ends.
7. The mail can be built with its opt-out link; otherwise asked again in an hour.
8. The daily number of mails of the plan, shared with drafts: full means again after 00:00 UTC.
9. The step is claimed in the database, then sent. Whoever claims it sends it, once.

Only email steps are sent. LinkedIn, X and TikTok steps are logged as `outreach.step_skipped`: they are work for a person.

An opt-out is for the person: the link in a mail and the unsubscribe route both put the address on the suppression list and end its
other sequences. Marking a reply afterwards does not take it back.

When a mail was refused, or it is not certain whether it was accepted, the enrollment is PAUSED with `delivery_uncertain` and the mail
is never repeated.

## Known limits

- There is no route that resumes a PAUSED enrollment.
- A step dropped because the switch is off is not queued again when the switch comes back. The enrollment stays ACTIVE without a job.
- The same happens when the process ends between writing the enrollment and queueing its first step, or when a step fails five times in a
  row (about 75 minutes). No mail goes out for such an enrollment, and nothing looks for them yet.
- A signed approval on a paired phone does not carry the text of the mails.
- The Stop of a single agent does not hold sequences it enrolled; the Stop of the company or the workspace does.
