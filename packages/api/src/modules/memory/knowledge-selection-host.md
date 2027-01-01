# Trusted document selection · desktop picker contract (BRA-532, SOH-11)

Server side: `knowledge-selection.ts` (registry), `knowledge-selection-router.ts`
(HTTP bridge), `knowledge-selection-host.ts` (host composition, mount, sweep),
`knowledge-selection-hooks.ts` (membership hooks). All OFF until
`KNOWLEDGE_SELECTION=true`. This file is what a native desktop picker must call.

## Trust model

- The desktop picker is the trusted host for the user's own file. It keeps the
  handle; the server never receives a path, a handle, a file name or an actor.
- The actor is always the authenticated session (`Authorization` or the session
  cookie, as for every `/api/v1` call). The body carries only selectors and the
  document text.
- The server adds the company authority: a grant, a selection and every answer
  are refused unless the caller is still a `MEMBER` or `OWNER` of `companyId`
  with the same membership, user and company row versions as at pick time.
  Removal, role change, account erasure and company archive end the selection
  at once on the process that ran the change, and on the next answer anywhere.
  An archived company accepts no new grant or selection.
- The pinned version includes the user, membership and company row versions,
  so any write to those rows (a profile rename, AI consent change, company
  pause or resume) also ends the selection. The desktop sees the same `404`
  and asks the user to pick the file again.
- The text is checked by digest: the first text the desktop sends pins the
  selection. Different text, or no text, on a later answer ends it for good.
- Every refusal, miss, expiry and revocation is the same `404`. A `429` means
  the per-user limit (30 requests per minute). Transport errors keep their
  usual codes: `401` without a valid session, `400` for malformed JSON, `413`
  for a body over 1 MB.
- While `KNOWLEDGE_SELECTION` is off these paths answer exactly like an
  unknown `/api/v1/memory` path: `401` without a session, `404` with one (the
  bridge leaves before authentication and memoryRouter answers).
- Trust boundary: the server cannot tell a real file from typed text. A
  selection proves only "this text, sent by this member, while the membership
  held". No consumer may treat a citation as proof that a company file exists;
  answers go back to the same user only.

## What the desktop calls

Base path: `/api/v1/memory/knowledge/selections`. JSON bodies, strict: an unknown
field is a `404`. `content` is the exact string the #185 reader
(`selectKnowledgeDocument(handle).read()`, desktop `src/knowledge-source.ts`)
returned: UTF-8 text, `.txt` or `.md`, at most 65536 bytes, no NUL.

1. The user picks one file in a native picker (`showOpenFilePicker` or the
   Tauri dialog that yields a `FileSystemFileHandle`), for one company the
   user chose in the UI. Wrap it: `const doc = selectKnowledgeDocument(handle)`.
   Never reopen by path, never request permission again during retrieval.
2. `text = await doc.read()`. If `null`, stop: show "file not available".
3. `POST /grants` `{ "companyId": "<id>", "content": text }` →
   `201 { "grant": "<43 chars>" }`. `content` must be non-blank and contain
   no NUL; it is only checked here, the selection pins the text sent in step 4. The grant is single use and expires in 60 seconds. At most 4
   pending grants per user (2048 per process).
4. `POST /` `{ "companyId": "<id>", "grant": "<grant>", "content": text }` →
   `201 { "documentId": "<uuid>" }`. Keep `documentId` with `doc` in memory
   only. At most 4 live selections per user (4096 per process); a selection
   lives 30 minutes.
5. To answer: `text = await doc.read()`. If `null`, call step 6 and stop.
   Otherwise `POST /<documentId>/answer`
   `{ "companyId": "<id>", "query": "<1..256 chars>", "content": text }` →
   `200 { "text": "<one matching line>", "citation": { "documentId", "line" } }`
   or `404` (miss or ended; the desktop cannot tell which and must not retry
   with other text). `"uncertain": true` stands beside `text` when the line does
   not hold every word that matters in the question, or when another line holds
   them as well. The desktop must say so next to the line, for example "This line
   may not answer your question". Without the field every such word is on this
   line and on no other. That is a comparison of words, not a proof: "Who sold
   the house?" finds "The house was sold in 2014".
6. To stop: `doc.revoke()` and `DELETE /<documentId>` → `204` or `404`.
   Also on window close, sign-out, company switch and when the OS permission
   query is no longer `granted`.

## What the desktop must not do

- Send a path, file name, handle id, user id or tenant id in any body.
- Cache document text on disk or send text from another file under an existing
  `documentId`.
- Treat a `404` as a reason to re-pick automatically; re-picking is a new user
  action (steps 1 to 4).

## Limits and what is not covered

- Grants and selections are process-local. With more than one API replica the
  grant, select and answer calls must reach the same process (sticky routing),
  otherwise they are a `404`. A restart ends every selection.
- One document per selection. Folder (directory) traversal is out of scope.
- No durable index, no memory promotion, no provider or agent access. The
  answer is an extract for the same user only.
- The server cannot see the OS permission. It relies on the desktop reader:
  when it returns `null`, the desktop sends no text and the selection ends.
