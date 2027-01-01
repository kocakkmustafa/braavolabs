# Outreach sequences: what is asked before a mail leaves

Off unless `OUTREACH_SEQUENCES_ENABLED` and `OUTBOUND_EMAIL_ENABLED` are both `true` and the sender address and opt-out text are set.
While something is missing, enrolling is refused and a queued step is dropped without sending.

## Enrolling (`enroll.ts`)

- A person enrolls through `POST /outreach/sequences/:id/enroll`; an agent through the tool `email_send_sequence`, which waits for a
  person's approval at every autonomy level.
- `consentBasis` (3 to 500 characters) is required: when and how the contact agreed. It is kept in the activity log (`outreach.enroll`)
  with the address and the name of that moment, and with the agent when one enrolled the contact.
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
4. Global Stop, the lock of the agent that enrolled the contact, paused company or disabled sequence: asked again in an hour. The lock
   of an agent does not hold what a person enrolled. When the record does not name the agent, the lock of any agent of the company holds.
5. The contact still has the address the consent was given for; otherwise PAUSED. Address opted out (suppression list, or unsubscribed from any sequence): UNSUBSCRIBED.
6. Three unanswered mails to the address: ends. A mail that may have gone out (`delivery_uncertain`) counts as one.
7. The mail can be built with its opt-out link; otherwise asked again in an hour.
8. The daily number of mails of the plan, shared with drafts: full means again after 00:00 UTC.
9. The step is claimed in the database, then sent. Whoever claims it sends it, once.

Only email steps are sent. LinkedIn, X and TikTok steps are logged as `outreach.step_skipped`: they are work for a person.

An opt-out is for the person: the link in a mail and the unsubscribe route both put the address on the suppression list and end its
other sequences. Marking a reply afterwards does not take it back. A contact may have had other addresses: both put the present address
of the contact and every one it was enrolled with on the list, whether those sequences still run or have ended. The link does so for
every contact that has its address now or was enrolled with it. A contact that was enrolled once stays opted out at an address it gets
later.

When a mail was refused, or it is not certain whether it was accepted, the enrollment is PAUSED with `delivery_uncertain` and the mail
is never repeated.

## A step without a job (`lost-steps.ts`)

An enrollment can be ACTIVE while the queue holds no job for it: the process ended between a write and its job, a step failed five times
in a row (about 75 minutes), the switch was off when the step was due, or the queue lost its data.

- **Who finds it:** the api, every 15 minutes, while the switches and legal settings of a mail are there. An enrollment that changed in
  the last 15 minutes is left alone.
- **What it does:** the step is queued again for the moment it is due, or at once when that is up to 24 hours ago
  (`outreach.requeued`). Later than that the enrollment is PAUSED with `job_lost`: no old mails go out when a switch comes back.
- **Who may start it again:** a person with access to the company (and a seat, where seats count), through
  `POST /outreach/enrollments/:id/resume`, written as `outreach.resumed`. Only a pause for `job_lost` can be resumed.
- **Nothing is sent twice:** a step queued again goes through every check above, and only the job that claims it in the database sends it.
  A step that was claimed and has no record is never repeated: it ends as `delivery_uncertain`.

## Who sees that one stands still (`paused.ts`)

`GET /outreach/paused?companyId=` lists the PAUSED enrollments of a company for its members, newest first, 50 at a time (`next` goes back
as `after`): sequence, contact, step, the last recorded reason and `resumable`. A reason that is not one of the list is answered as
null. With sequences switched off it answers `available: false` and reads nothing; `canResume` is false while mails cannot be sent at all.
The web shows the list on the company's CRM tab, only when there is something in it, and offers to start again what is `resumable`.

## Known limits

- An enrollment PAUSED for any other reason has no route back.
- A signed approval on a paired phone does not carry the text of the mails.
- The lock of an agent that was deleted afterwards cannot be released any more: what it enrolled stays held. When the record does not name
  the agent, a deleted agent is not among those that are asked, and its lock holds nothing.
- An address a contact had before it was ever enrolled is not known to an opt-out: nothing was mailed there by a sequence.
