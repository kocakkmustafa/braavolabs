# Closing the account of a person under 18

Braavolabs is for people aged 18 and over. The apps state this at sign-up and in the account settings. They ask for no birth date and store no age. This page is the only way support closes such an account.

The routes exist only while `ACCOUNT_CLOSURE=true` (default off, same value on api and worker).

## Who decides

A platform admin: an account with a verified e-mail address listed in `MARKETPLACE_ADMIN_EMAILS`. Nobody else can call the routes, not even the owner of the workspace. The list is set for the api in the host's `.env`; while it is empty, everybody is refused. An admin cannot close an admin.

The same list opens more than this page. Name only people who may do all of it:

| Area | What a listed person can do |
| --- | --- |
| Accounts | check, close and reopen an account (this page) |
| Connector marketplace | approve a connector for the public catalogue or take it out again; publish connectors without the limit of the plan |
| Skill registry | read the review queue and the reports; approve, reject and revoke versions; verify or suspend a publisher |
| Template library | read and approve public templates of other workspaces that wait for approval |
| Bench | start a run, which calls paid models |
| Operations switches | read whether `JOB_STATE_DUAL_WRITE`, `EXACT_ACTION_APPROVAL` and `STEP_APPROVAL_GATE` are on; nothing can be switched there |

The connector marketplace and the bench compare only the address, not whether it is verified. So list an address only after its account exists and is verified, and take it off the list before that account is deleted.

## What is checked first

1. The message comes from the person, or from a parent or guardian, and says that the person is under 18. A guess from a name, a picture or a way of writing is not a reason.
2. The person owns the address: they write from the address of the account, or answer a message sent to it.
3. If it is not clear, answer with the rule ("Braavolabs is only for people aged 18 and over") and wait for the reply. Never ask for an age, a birth date or an identity document, and do not write one down if it is sent.
4. Run the check below. It changes nothing.

## Steps

All calls are `POST` with the admin's own session. `reference` is the number of the support case: capitals, digits and dashes only. Never put an age, a name or an address there.

| Step | Route | Body |
| --- | --- | --- |
| Check | `/api/v1/ops/account-closures/check` | `{ "email" }` |
| Close | `/api/v1/ops/account-closures` | `{ "email", "reference", "confirm": "CLOSE" }` |
| Undo | `/api/v1/ops/account-closures/reopen` | `{ "email", "reference", "confirm": "REOPEN" }` |

- `handoverRequired: true`: the person runs a workspace with other members. Hand it over first. Ask the person, or else the other members, who takes over, and add `"newOwnerEmail"` to the close call. Without it nothing is closed. When it is `false`, leave the field out: it is refused.
- `billing.stripe: true`: cancel the subscription in Stripe if the person is alone in the workspace. In a shared workspace the new owner decides.
- `billing.store: true`: the store bills the subscription, and only the person can cancel it there. Tell them.
- `unfinishedRuns` above 0: make the same close call again. It finishes the rest and changes nothing else.
- `sessionsEnded: false`: make the same close call again until it is `true`. The account is closed and refused everywhere already; only the stored sessions are still there, because Redis or the pairing database did not answer. If it stays `false`, tell the person who runs the servers.

Answer the person with this sentence. The apps show it too, in every language:

> This account is closed because Braavolabs is only for people aged 18 and over. You can still download your data and delete your account.

## What closing does

- Every session ends. Signing in shows the sentence instead of a session.
- Work the person started stops, and saved devices, linked chats and standing permissions end. If the person is alone in the workspace, its active projects are paused and scheduled work stops too.
- In a shared workspace the new owner takes over the projects the person owned. The work and the schedules of the others go on.
- **Download and deletion stay open.** Signing in gives a pass of 30 minutes for these two and nothing else.
- No data is deleted. Only the registration of a phone for notifications goes, as at a sign-out. Only the person deletes the account.
- The other members are not told. What they can read says that support stopped the work and that ownership changed.

## Record

One line in the activity log of the workspace: account closed, time, case reference and a hash of the admin's id. It holds no age.

## Undo

Use it when the account was closed by mistake. Sign-in opens again. Paused projects and a role that was handed over stay as they are: the person resumes the projects, and the new owner gives the role back. If no open account could run the workspace any more, the person becomes its owner again.

Do not switch `ACCOUNT_CLOSURE` off while closed accounts exist. They would be open until it is on again.

## Known limits

- A sign-in in the very moment of the closing can leave one stored session behind, also when the answer says `sessionsEnded: true`. It is refused while the account is closed, but an undo would let it work again. So make the same close call once more before an undo.
- An outreach sequence whose next step fell due while the account was closed is paused and does not go on after an undo. A contact cannot be added to the same sequence twice, so the person makes a new sequence, which begins at its first step.
- In a shared workspace, when every open account has been deleted later and only closed ones are left, the workspace stays until the closed person deletes the account or asks support to. Check `billing.stripe` then and end the subscription.
- After a deletion nothing is kept, so nothing stops the same person from signing up again. If support learns of it, the same steps apply.
- A question to several models at once that is already running finishes its one round.
- Reservations of the person's own command line calls that were open at the closure can no longer be settled by them. They count at their highest cost, and the sweep books them so after a day; in a shared workspace this can take from the month's budget.
