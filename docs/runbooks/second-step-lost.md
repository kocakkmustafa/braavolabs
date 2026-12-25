# A person lost the device with the sign-in codes

For support. It works only while `SECOND_STEP_SIGN_IN` is on. How the second step works: `docs/sign-in-security.md`.

## First: can the person help themselves?

1. **A recovery code.** Ten were shown when the second step was switched on. One of them goes into the code field at sign-in. For ten minutes after that the second step can be switched off in the settings without another code.
2. **The old phone is still at hand:** its app still shows codes.
3. **"Too many tries":** wait 15 minutes (after 20 wrong codes a day), use a recovery code, or set a new password with "Forgot password", which starts the count again. After 60 wrong codes in a day only a recovery code helps until the day is over. Many wrong codes that the person did not type mean that somebody else tries: ask for a new password.
4. **The last recovery code was used, but the sign-in broke off:** the code is spent all the same. Go on with the check below.

A new password alone does not switch the second step off.

## Check who asks

Somebody who knows the password and can write a convincing mail is exactly the person the second step keeps out. All of these must be true:

1. The request comes from the e-mail address of the account.
2. Write to that address yourself, in a new mail and not as a reply, and get an answer from there.
3. The person names two things from the account that are not in the mails, for example the name of the workspace and a project or agent in it, or the month of the last payment.
4. In a workspace with other members: ask an owner of it over their own address. The owner has to confirm it.
5. Wait 24 hours after your mail in step 2 before you remove it, so that the real owner can object.

If one of them is missing, do not remove it. Never ask for a password, a code or a recovery code.

## Remove it

Only a platform admin can, signed in to an own account.

| Step | Address | Body |
| --- | --- | --- |
| Remove | `POST /api/v1/ops/second-step/remove` | `{ "email", "reference", "confirm": "REMOVE" }` |

`reference` is the number of the support case: capitals, digits and dashes, no name.

- `removed: true`: the second step and its recovery codes are gone. `false`: there was none.
- Notifications, linked chats and stored permissions end in the same step.
- `sessionsEnded: false`: make the same call again until it is `true`.

The person signs in with the password or the provider again and should set up a new second step at once. With `SIGN_OUT_EVERYWHERE` on, every open session ends at its next request; with it off, an open one can last until its access token runs out.

One line stays in the activity log of the workspace: time, case number and a hash of the admin's id.

## The admin's own account

The second step of a platform admin cannot be removed this way (409), so that one stolen admin session does not open the next. The person who runs the servers takes the address out of `MARKETPLACE_ADMIN_EMAILS`, restarts the api, lets another admin make the call, and puts the address back. If there is no other admin, switching `SECOND_STEP_SIGN_IN` off for a moment lets the admin in with the first proof; nothing stored is lost, but nobody is asked for a code in that time. A session that was opened then goes on afterwards: clear the keys `refresh:*` in Redis after switching on again, so that everybody signs in once more. An access token that is out already lasts until it runs out.
