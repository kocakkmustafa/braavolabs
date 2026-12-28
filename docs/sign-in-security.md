# Sign-in security: the second step and signing out everywhere

Two features, two switches, both off by default. Off means: no claim, no check, no route, no text; everybody signs in
and out exactly as before.

| Switch | Feature |
| --- | --- |
| `SIGN_OUT_EVERYWHERE` | GUV-02: a person ends all sessions at once, and an ended session is refused at its next request |
| `SECOND_STEP_SIGN_IN` | GUV-01: after the first proof a sign-in also asks for a code from an authenticator app |

## Every way in

All of these end in one function, `issueTokenPair`. Both features sit there and nowhere else, so a new way in cannot
forget them.

| Way in | Second step | Signing out everywhere |
| --- | --- | --- |
| Password | asked | ends it |
| Google, GitHub, Apple (web, phone) | asked: the provider proves the address, not the person's own second step | ends it |
| Company sign-in (SSO) | asked, when the person switched it on here; the company's own step does not replace it | ends it |
| Password reset | gives no session; the next sign-in asks. A reset never switches the second step off | the reset itself ends every session |
| Registration | a new account has none yet | ends it |
| Invitation | there is no invitation link that signs in; members come through SSO | as SSO |
| Guest approval | no account and no session; one low-risk card, one signed grant | untouched, the grant lives 15 minutes at most |
| Paired phone, watch, computer | the device key works only beside a signed-in session, which passed the step | the session ends, so the key is refused; the pairing stays and works after the next sign-in |
| Command line, desktop | asked, they use the password route | ends it |
| Linked chat (Telegram) | linking needs a signed-in session | the link ends |
| API keys | there are no personal keys; webhook secrets belong to a company, not to a session | untouched |
| Refresh of a session | not asked again, it continues a session that passed | refused |
| Pass of a closed account | asked first, then the pass for download and deletion | ends it |

## Which session ends when

`users.token_version` counts up; a session carries the number it was issued under (`tv`). The numbers must match on
every request and every refresh. A session without a number counts as 0, so switching on
for the first time signs nobody out. While the switch is off again, sessions get no number: at the next switching on
everybody who signed out in between the first and the second time signs in once more.

| Event | Ends |
| --- | --- |
| Sign out | every session of the person, as before, but now at the next request instead of within the hour |
| Sign out on all devices | the same, and also notification registrations, relay sessions, pairing sessions, linked chats |
| Password reset | every session, in the same write as the new password |
| A provider proves the owner of an unverified account | every session from before the proof |
| Account closed by support | every session |
| Second step removed by support | every session |

- The number is read together with the credential it belongs to. A sign-in that races a reset or a sign-out therefore
  carries the old number and is dead on arrival.
- A session that is already signed out can sign nobody else out: the number is raised only if it still matches.
- An open session of an account that support closed is told so (403), but it no longer opens the download; the pass of
  the next sign-in does.
- Open streams (run, relay, rooms) look again at every heartbeat and end.
- **When the store cannot be reached the check is closed.** The number is in the user row that every request reads
  already, so there is no new query for a request and no new store. Without that row the request was refused before
  (503) and is now. Redis is not part of the check: if it is down, a signed-out session is still
  refused. Signing out itself needs Redis for its limit of requests; without it the answer is 503 and nothing changed.
- **A job on an own computer:** the step it is in may finish on that computer. The next report or request to the
  server is refused, the lease runs out, and the job is shown as interrupted. Work in the cloud goes on: it belongs to
  the workspace, and it has its own stop button.

## What a sign-out does to stored permissions

Two things a person gave work on without a session: standing permissions ("always allow this site") and bindings of a
connector tool. Both are pinned to `users.authority_version`. A database trigger raises it on **every** change of the
person's row, also when a value is only restored or repeated, and also for a column that is added later. One change does
not count: a new `token_version` and nothing else. The events below that must count raise the version in the same write.

| Event | Standing permissions | Connector bindings |
| --- | --- | --- |
| Sign out | stay | stay |
| Sign out on all devices | end | end |
| Role, workspace, e-mail address or its confirmation, password, linked provider or company account | end | end |
| Consent, name, picture, or any other column | end, as before | end, as before |
| Account closed by support | end | end |
| Second step removed by support | end | end |

- **Why a sign-out on all devices ends all of it:** it is the button for a lost device, and a permission may have been
  given from exactly that one. Nobody can say afterwards which, so all of the person's end. It costs one question for
  each site; a binding lives five minutes anyway. A question that was asked before it opens nothing either, whether
  it was answered before or after, and a connector call that was approved but not sent yet is not sent.
- **A chosen document** (private answers from a file) belongs to the session that chose it. It is pinned to the row
  version and so ends with every sign-out.
- Bindings and standing permissions from before this version do not match any more. They are asked for, or issued, once
  again.
- The version belongs to the database: it moves one step at a time, and no write can lower it.
- **Switching `SIGN_OUT_EVERYWHERE`:** on only when every running instance has this version, and off before going back
  to an older one. While it is off, numbers are not compared: wait seven days, the life of a refresh key, or clear the
  keys (`refresh:*`) when it is switched off for longer than a moment.

## The second step

1. The first proof succeeds. Instead of a session the answer is `403 SECOND_STEP_REQUIRED` with a random handle. The
   handle is no token: no route except `POST /auth/second-step` knows it. Its record is in Redis under its hash for
   10 minutes, and holds the account, the session number and a digest of the credential state. A reset, a sign-out or
   a change of the second step in between makes it void.
2. The handle and a code give the same answer as an ordinary sign-in. The handle works once.
3. A closed account is told so only after the step, so the pass is no way around it.

- **A new provider or company account** that arrives with the address of somebody with the second step is not linked by the
  address. It waits in the record of the handle, and the right code links it, in the write that uses the code up. Until then
  nothing of the person changes. When the address changed, another account of that provider was linked, or the new one
  belongs to somebody else by then, nothing is linked, the code stays good and the sign-in starts again. The answer to the client is the same as at every
  other sign-in. The log line of the step names the provider (`linked`).
- **Codes:** six digits, 30 seconds, one step of clock drift each way. A code works once: the last used step is stored
  and only a later one is accepted, in one conditional write.
- **Tries:** counted before the code is looked at. 5 for a handle, 5 in 15 minutes and 20 a day for an account. The
  count of an account belongs to its password: a reset starts it again, so somebody who learned the password cannot
  keep the owner out. A third count, 60 a day, belongs to the person whatever the password is, so somebody who reads
  the mail does not get new tries with each reset. A right code gives its own try back. When Redis cannot count, nobody passes (503).
- **Recovery codes:** ten, 80 random bits each, shown once, stored as digests, each works once. They are not under the
  limit of the account, so somebody who knows the password cannot use up the tries and lock the owner out.
- **The secret** is encrypted with the tenant key (`encryptForTenant`), bound to the account. No new key, no service.
- **Switching on** needs a fresh proof: the password, or for an account without one a sign-in less than 10 minutes
  old. It counts only after a first correct code; until then nothing is asked at sign-in. A second set-up while it is
  on is refused.
- **Switching off and new recovery codes** need a fresh code each. Who came in with a recovery code less than 10
  minutes ago may switch off without another one: it may have been the last.
- **An address that is not verified** cannot switch it on: whoever registers with a foreign address could otherwise shut
  out its owner. That holds after a company sign-in too: a company vouches for the address, not for the mailbox.
- **A mail** tells the address of the account when it is switched on or off (`docs/account-mail.md`). After a removal
  support writes itself.
- **The recovery codes are shown once.** The page keeps them in memory until the person says they are saved, also when
  another tab of the settings is opened. When the answer with the codes is lost, the page says so and offers new ones.
- **The personal export** says that it is on and since when, also while the switch is off. Never the key, the codes or
  their digests.
- **Known limits:** switching on leaves other open sessions alone. Who knows the password of an account without a
  second step can switch it on with an own app; the owner gets the mail and turns to support. The same holds for a
  person who registered with a foreign address when its owner then opened the link in the verification mail. With
  sessions in cookies a reload of the page renews the session, so the ten minutes after a recovery code end early, and
  codes that are not saved yet stay on the page when another browser tab signs in another person of the same workspace.

## Nobody is locked out

Lost phone: a recovery code. Codes lost too: support removes the second step after checking who asks
(`docs/runbooks/second-step-lost.md`); every session ends and the person signs in with the first proof. Switching
`SECOND_STEP_SIGN_IN` off lets everybody in with the first proof again and deletes nothing.

Clients that do not know the step yet show the sentence of the refusal. They keep sessions they already have. So the
switch goes on only after the command line, the desktop and the phone app with the code field are released.
