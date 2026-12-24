# The agent's own look at the screen (BIL-02 with BIL-04)

Design, 2026-12-24. OFF: platform switch `COMPUTER_LOOK` (also needs `COMPUTER_ACTIONS` and all that needs), desktop
build switch `BRAAVO_BIL02_LOOK=1` (also needs `BRAAVO_BIL04_TRIAL=1`). Only made-up windows and models so far.
The rest of the path is `packages/api/src/modules/run/executor-contract.md`, "Proposed by an agent".

Today an agent asks for a click, a text, keys or a scroll and hears a fixed word. It never sees what came of it.
With this it can ask for a look, gets one picture for one turn, and goes on. A look permits nothing: every action
keeps its own yes on the phone.

## 1. What is seen
- Only an app that (a) the owner allowed this step AND (b) runs at that moment as an app trial on this computer
  (desktop `docs/macos-app-trial.md`): an app the owner built below `~/Developer`, in a sandbox, with an empty home
  folder. Every other app is refused on the computer (`not_shown`), also an allowed one. Whether other apps may ever be
  seen is the founder's question; the rule is one native function.
- Only the topmost normal window of the trial's own process, captured alone. Never a screen, never a
  second window: a sheet, a menu or a popup that is a window of its own is not in the picture, and the agent is told so.
- Other apps, notifications and the desktop are not cut out afterwards: they are never captured.

## 2. What is removed before it leaves the computer
Native code, in memory, no file, before hashing and sending:
1. The accessibility tree of the window is read before and after the capture. Solid black, with a margin, over every
   password field and every element whose own text looks like a secret (key, token, card number, IBAN).
2. **No picture at all** when: the app names no contents (nothing but the window itself), the tree has more than 3000
   elements or takes longer than 2 s, a password field has no place, the two readings differ in the title, the window or a
   blacked-out place, or macOS says that secure input is on.
3. Longest side 1024, PNG with pixels only (`inspectPng`), at most 512 KiB. Too large: made smaller, never sent raw.

Said to the owner in the question, not hidden: a password shown as plain text, a secret in a picture or in something the app
draws itself without naming it, and a secret in an unusual form are **not** recognised. That is why only trials are seen:
such an app holds nothing but what was typed into it or comes with it.

## 3. Where the picture goes and how long it exists
| Place | How long |
|---|---|
| Computer, memory | until it is sent |
| Computer, private folder of the app (only for the report, section 8) | until the owner deletes it, at most 30 days |
| Our API over TLS, then Redis, encrypted | taken once; at most 60 s |
| The process that runs the step, memory | one model request (with its retries at the same provider) |
| The model company of this step | by that company's terms; the question on the computer names the company and says this |

Never in Postgres, `tool_calls`, the transcript, a checkpoint, an event, a log, an error report or a trace. A step that goes on
later, or a second request, has only the line "picture 3 was shown here"; the agent looks again if it must.
The picture goes only to the provider that was named in the question. A fallback to another provider or a handoff
drops it. Providers whose adapter cannot carry a picture get no look action (first version: Anthropic only).

## 4. Who approves, and for how long
1. **For the step:** the owner ticks "may look at the app" on the card "Actions on your computer", stored in the same scope and with
   the same digest of the step. Off by default. Nobody else can tick it; a changed step ends it.
2. **For the run, on the computer:** the first look waits like any step until the owner starts it there. Then a native question
   (not the web page) names the app, the step, the model company, what is not recognised, and "up to 12 pictures in the next
   10 minutes". The yes holds for exactly this asking attempt, app, trial process, model company, control session and sign-in. Further looks of
   it start without a click; the pane shows "The agent is looking (3 of 12)" and Stop.
3. A no ends looking for the attempt. The phone is not asked about looks; it stays the only place for a yes to an action.

The yes lives in native memory only. The server cannot make it, repeat it or stretch it; a restart of the app ends it.

## 5. Text in the picture
It is foreign text. The picture reaches the model beside fixed words that say so, never as an instruction, in the tool result and
never in the system or user part. The words of the tool result hold nothing the app wrote (no title, no element names).
This lowers the risk of an instruction in the window, it does not end it. What holds without the model's help: no action without the phone,
each other tool of the step under its own rules, no wider scope, and nothing the app can say reaches the server as text.

## 6. The loop and its supervisor
The model's own tool loop is the loop; `run/computer-turns.ts` is the supervisor and decides before anything is written, under
the owner's lock, from the committed `pca_` runs, so a restarted step does not begin at zero:
- one action, one look: after an action that was carried out, failed or is not known, the next action needs a look first;
- at most two looks without an action between them;
- at most 12 looks and 12 actions for one step of one run, and 30 minutes after its first look;
- an unknown action still stops every further action (as today), but a look is allowed, to see what came of it;
- cost: a picture counts as `ceil(width * height / 750)` input tokens in the estimate before the request; run budget, step share
  and the other stops apply as to every request.
The older `agent/computer-loop.ts` (relay path, before the executor contract) keeps no caller and is not used by this.

## 7. Stop
Stop on the computer, a new control session, sign-out, the end of the trial, the lock of the agent, a global Stop, a paused or cancelled
run, a scope taken back: checked before the question, before the capture, after it before sending, by the server when the
picture arrives (`liveProposal`), and once more after it was taken from Redis and before it is put into the request. Any of them: no picture, and the
bytes are dropped. A request already sent to the model company cannot be called back; its answer then has no effect.

## 8. BIL-04: open, look, judge, report
- `open`: the agent asks that an app of its scope be opened as a trial. The owner starts that step on the computer and goes through the same
  native file dialog and question as today. The chosen app must have the asked id. The agent still cannot start anything.
- The agent looks and acts as above and writes its judgement as the step's output. It names pictures by number.
- The pictures of the report stay on the computer. The desktop shows them under the report of that run, with their numbers, and has "Delete
  pictures". Phone, web and an export have the words, and say that the pictures are on the computer.

## 9. What the history says
`computer_action.looked`: run, step, app, number, size, how many places were blacked out, model company, result. Not the picture, its hash or
a title. The refusals and the native yes or no are in the desktop's own log, by the same rule.

## 10. The contract
Step input, no effect, never dispatched: `{kind:"computer.picture", app, number, provider}` or `{kind:"computer.open", app}`.
Offer: `op` `picture` or `open`; `about.look = {askedBy:{runId, stepId, attemptMs}, number, limit, provider}`.
`POST /executor/v1/assignments/:id/seen`: `{computerId, keyId, connectionId, outcome, width, height, hidden, pngSha256, pngBase64?, issuedAtMs, signature}`,
signed as op `seen` over all fields but the bytes. `outcome`: `picture`, `opened`, `declined`, `not_shown`, `no_picture`.
Accepted once: the live claimed step of this computer and connection goes from running to completed in the same transaction. The hash must fit the bytes.
An older desktop refuses an unknown `op`; an older server refuses the route. Neither falls back to a click or a wider picture.
