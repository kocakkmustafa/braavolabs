# An outside flow asks for an approval (OTO-02)

An automation outside Braavolabs (n8n, Make, Zapier or any program that can sign a request) can stop before a step, ask a person of the company for an approval, and go on when it has the answer. Braavolabs carries the question and the answer. It does nothing itself: what the flow does with a yes is the flow's own act.

Switch: `OUTSIDE_APPROVAL_ASKS`, default OFF. OFF: every address below answers 404 and nothing else changes. An ask that was made while it was ON can still be refused, stopped and expire; it can no longer be approved.

## Design

### Who may ask
- One credential for one connection (a row of "Connected automations") in one company. It is the kind the server already gives to an outside sender: a random secret, sealed in `webhook_credentials` (kind `intake_source`, slot `flow:<connection id>`), shown once, replaced or withdrawn by a person who may manage credentials. The slot belongs to nothing else: it verifies no trigger, and no trigger secret verifies an ask.
- The company comes from the credential, not from the body. Nothing in a request names a person, and nothing that looks like a person is read.
- A connection that is bound to a company gets a credential for that company only. One that belongs to the whole workspace gets one per company.
- The connection must be switched on, the company active, the credential not withdrawn. Each of these is read again for every request and again at the moment of the approval.
- Limits: 20 open asks and 60 new ones an hour for one connection, counted over all its rows under a lock; an ask lives 5 minutes to 24 hours, one hour when nothing is said. Requests are also limited by address.
- With the switch `APPROVALS_WAIT` (default OFF) an ask without `expiresInSeconds` has no end: it waits until a person decides or the program withdraws it, and its `expiresAt` is `null`. A time the program names still ends the ask. An ask that waits counts as open, so a program that gives up on one should withdraw it.

### What the person sees
- An own kind of approval, `OUTSIDE_ASK`, with its own label. It is never shown as a step of an agent.
- That an outside program asks, which one (the name a person gave the connection, its platform), and its text as the program's own, unchecked words.
- Signs that cannot be seen, that turn the reading direction or that only look like a space are written out as `⟦U+202E⟧`. Every line of the text carries a mark in front, so it cannot pass for a line of ours. It is plain text: no link in it can be opened.
- A text of more than 1,000 characters or 40 lines, or of more than 2,000 once its unseen signs are written out, is refused when it is sent, not cut. The unseen signs that honest writing needs (inside an emoji, a Persian or an Indic word) stay as they are. So an ask that exists can be shown whole. A client that still cannot show it whole offers no Approve.
- The push message says only that an outside program asks, and the name of the connection. The text is not in it.

### The decision
- `POST /api/v1/approvals/:id/decide`, the same path, the same rights, seats, reviewers and signed proofs as every approval. There is no second one.
- The approval carries the hash of what was asked: tenant, company, connection, request id, text. It is compared before a yes is written.
- A yes ends the record of the ask. No job is queued, no agent starts, nothing is sent out. A no, a stop and the end of the time are what they are for every approval. The run that holds the ask cannot be started, resumed or handed over, also when the ask is over, and it counts in no run statistics.
- While a Stop holds the company or the workspace nothing new is asked and nobody can say yes.

### The answer
- The program asks for it with the same credential. There is no call from us to an address of the flow: none is stored and one in the body is not read, so no request can be led to an inner address.
- The states are `waiting`, `approved`, `refused`, `expired`, `withdrawn`, with the time of the decision. Nothing about who decided, and no reason a person wrote.
- The answer is signed with the same credential, so the program can check it.
- Asking for it again gives the same answer and has no effect.
- A yes counts when the program is told of it. If the person who gave it may no longer give it by then (removed, role lowered, the key of their device withdrawn), the program is not told `approved`: the same question goes to the people again, with the end it had, and the state is `waiting`, or `expired` when that end has passed. An `approved` the program was told stays.
- The program can withdraw its own open ask. A decided ask stays as it was decided, but for the yes described above.

### What it does not promise
- An `approved` is the state of that ask. The program has to use it once: keep the request id with the step, and do not carry out a step whose request id it has already used.
- The program can go on without asking. This is a question to a person, not a lock on the outside system.

## Guide for the flow

All names and values here are made up. Take the credential from the connection's page ("Approval asks"), and keep it in the credential store of your automation platform, never in the flow itself.

One address for everything:

```
POST https://api.example.com/hooks/outside/asks/<company>
X-Webhook-Source: flow:<connection id>
X-Webhook-Timestamp: <now, in milliseconds>
X-Webhook-Signature: <hex HMAC-SHA256 of "<timestamp>.<body>" with the credential>
Content-Type: application/json
```

Sign the exact bytes you send. The time may be 5 minutes off at most.

### Ask

```json
{ "op": "ask", "request": "invoice-1042", "text": "Send invoice 1042 over 310 EUR to Example Ltd?", "expiresInSeconds": 3600 }
```

`text` is at most 1,000 characters and 40 lines. `request` is your own id of the step, 1 to 200 characters, only plain letters, digits, spaces and signs of ASCII. Sending the same `request` with the same text again makes no second ask, it gives the state of the first. The same `request` with another text is refused (409).

Answer, 201 for a new ask and 200 for a known one:

```json
{ "request": "invoice-1042", "status": "waiting", "expiresAt": "2030-01-01T10:00:00.000Z", "decidedAt": null }
```

### Read the answer

```json
{ "op": "answer", "request": "invoice-1042" }
```

Ask every 30 seconds or slower until `status` is not `waiting`. Go on only on `approved`. Everything else, an error included, is no approval. When `expiresAt` is `null` the ask has no end: the flow decides how long it asks, and withdraws the ask when it stops waiting.

### Withdraw

```json
{ "op": "withdraw", "request": "invoice-1042" }
```

### Check the answer

Every 2xx answer carries `X-Webhook-Timestamp` and `X-Webhook-Signature`, made in the same way over `<timestamp>.<body>`. Compare in constant time, refuse a time more than 5 minutes off, and check that `request` is the one you asked for.

```js
import { createHmac, timingSafeEqual } from "node:crypto";

const sign = (credential, time, body) => createHmac("sha256", credential).update(`${time}.${body}`).digest("hex");

// source: as the connection's page shows it, "flow:..."
export async function call(url, source, credential, message) {
  const body = JSON.stringify(message);
  const time = String(Date.now());
  const res = await fetch(url, { method: "POST", body, headers: {
    "Content-Type": "application/json", "X-Webhook-Source": source,
    "X-Webhook-Timestamp": time, "X-Webhook-Signature": sign(credential, time, body) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`refused: ${res.status}`);
  const at = res.headers.get("x-webhook-timestamp") ?? "";
  const got = Buffer.from(res.headers.get("x-webhook-signature") ?? "");
  const want = Buffer.from(sign(credential, at, text));
  if (got.length !== want.length || !timingSafeEqual(got, want) || !(Math.abs(Date.now() - Number(at)) <= 300_000)) throw new Error("answer not signed");
  const answer = JSON.parse(text);
  if (answer.request !== message.request) throw new Error("answer to another request");
  return answer;
}
```

### Refusals

| Status | Meaning |
|---|---|
| 400 | The body is not one of the three forms, or the text is too long or empty |
| 401 | Not signed, a wrong or withdrawn credential, a wrong time, a connection that is off, an unknown company. They are not told apart |
| 404 | Unknown `request`, or the feature is off |
| 409 | The same `request` with another text, or the work of the company is stopped |
| 429 | Too many open asks, too many in this hour, or too many calls |

In n8n: a Crypto node that signs (HMAC, SHA256, hex; the secret in a Crypto credential), an HTTP Request node with a raw body, a Wait node and an IF node on `status`. In Make and Zapier: the platform's own code step for the signature, then its HTTP step and a delay.

## Going back

Turn the switch off first. An older version of the server does not know the type `OUTSIDE_ASK`: before going back to one, let the open asks end and check that its lists of approvals can still be read, or stay on this version with the switch off.
