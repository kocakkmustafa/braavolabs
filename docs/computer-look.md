# The agent's own look at the screen (BIL-02 with BIL-04)

Design, 2026-12-24. OFF: platform switch `COMPUTER_LOOK` (also needs `COMPUTER_ACTIONS` and all that needs), desktop
build switch `BRAAVO_BIL02_LOOK=1` (also needs `BRAAVO_BIL04_TRIAL=1`). Only made-up windows and models so far.
The rest of the path is `packages/api/src/modules/run/executor-contract.md`, "Proposed by an agent".

Today an agent asks for a click, a text, keys or a scroll and hears a fixed word. It never sees what came of it.
With this it gets a tool of its own, `computer_look`, one picture for one request, and goes on. A look permits nothing: every action
keeps its own yes on the phone.

## 1. What is seen
- Only an app that (a) the owner allowed this step AND (b) runs at that moment as an app trial on this computer
  (desktop `docs/macos-app-trial.md`): an app the owner built below `~/Developer`, in a sandbox, with an empty home
  folder. Every other app is refused on the computer (`not_shown`), also an allowed one. Whether other apps may ever be
  seen is the founder's question; the rule is one native function. A trial that was started with the network on is
  not shown either.
- When the owner named one exact window title for the step, only a window with that title, before and after the capture. The offer carries it.
- Only the topmost normal window of the trial's own process, captured alone in memory
  (`supervised_frame`, the process from `TrialState`, never found by its bundle id). Never a screen, never a
  second window: a sheet, a menu or a popup that is a window of its own is not in the picture, and the agent is told so.
- Other apps, notifications and the desktop are not cut out afterwards: they are never captured.

## 2. What is removed before it leaves the computer
Native code, in memory, no file, before hashing and sending:
1. The accessibility tree of the window is read before and after the capture. Solid black, 6 points wider on each side, over the places
   of both readings: every password field, and every element whose value, title, description, help or placeholder holds
   one of: a private key block, a known key prefix (`sk-`, `ghp_`, `AKIA`, `xox`, `eyJ` with two dots), 24 or more letters and digits mixed without a
   space, a card number that passes its check digit, an IBAN that passes its check (in the digits of any script, with spaces, dashes, dots or slashes
   between them; a longer number that holds such a run by chance is covered too).
2. **No picture at all** when: not exactly one window of the process has the place, size and title of the captured one; an element cannot be read
   (every answer but "no value" and "not supported" counts as that); there is nothing in it but the title bar and the toolbar; a part of it says nothing about what it draws; the tree has more than
   3000 elements or 200,000 characters, or takes longer than 2 s; something to black out has no place or a wrong one; the readings (two, half a second apart, before the
   capture and one after it) differ in window, title or in what is blacked out;
   an element belongs to another process; or macOS says that secure input is on.
3. Longest side 1024, PNG with pixels only (`inspectPng`), at most 512 KiB. Too large: made smaller, never sent raw. No file.

The question tells the owner, in short words, what is **not** recognised:
- personal data of any kind (names, addresses, mail, messages, health) is not recognised and not removed;
- a password shown as plain text or in a field the app does not mark, a one-time code, a recovery phrase, a secret in another form, split over
  elements, or in a picture or drawing the app does not name;
- a trial can see names of the owner's files and which apps are open, and read files outside the home folders. What it draws from them is in the picture.

## 3. Where the picture goes and how long it exists
| Place | How long |
|---|---|
| Computer, memory | until it is sent |
| Computer, private folder of the account (only for the report, section 8): the same redacted bytes | until the owner deletes it or this computer is forgotten, at most 30 days, in no backup; the question says so. Also a picture whose arrival the server did not confirm |
| Our API over TLS, then Redis, encrypted | taken once; at most 60 s |
| The process that runs the step, memory | one model request; under `PROVIDER_SPEND_CAP` that is one send, without the cap also its retries at the same provider |
| The model company of this step | by that company's terms; the question on the computer names the company and says this |

The tool's answer holds only words and the number; that a picture is attached is said only by the request that holds the bytes. The bytes sit in an object beside the loop (`agent/sight.ts`) and are put into a projected copy at
the moment of the send, never into the loop's messages, because those are saved at every turn boundary. The object is emptied after the request, before any change
of provider and before the fallback without tools.

Never in Postgres, `tool_calls`, the transcript, a checkpoint, an event, a log, an error report or a trace. A step that goes on
later, or a second request, has only the line "Picture 3 was here and is gone"; the agent looks again if it must.
While `MODEL_TEXT_MASKING` (EK1-06) is on nothing is looked at: masking covers text, not a picture. The agent hears "cannot see". The text beside a picture
is masked like any other text, and the cost of a call is counted from the masked text and the picture.
The owner's tick stays stored while the switch is off and counts again when it is on: the computer still asks for every attempt.

A run that began by itself needs its owner's seat (EK4-04, `TEAM_SEATS`) for a look as for an action: when it is asked, offered and waited for,
when the computer answers, and right before the picture goes to the model. Without the seat the look ends as `no_seat`, or the picture is taken back.

The picture goes only to the provider that was named in the question. A fallback to another provider or a handoff
drops it. The loop tells the tool which provider it is using at that moment. First version: Anthropic at its own address only;
another provider or a changed base address gets the answer `cannot_see`, before anything is asked.

## 4. Who approves, and for how long
1. **For the step:** the owner ticks "may look at the app" on the card "Actions on your computer", stored in the same scope and with
   the same digest of the step. Off by default. Nobody else can tick it; a changed step ends it.
2. **For the run, on the computer:** the first look waits like any step until the owner starts it there. Then a native question
   (not the web page) names the app, the window if one was named, the step, the model company, what is not recognised, the 30 days of section 3, and "up to 12 pictures
   for so many minutes": the earliest of 10 minutes, the end of the trial and the end of the control session. The yes holds for exactly this asking attempt, app, trial process, model
   company, control session and sign-in. Further looks of it start without a click; the pane shows "The agent is looking (3 of 12)" and Stop.
3. A no ends looking for the attempt; a question nobody answers is only over. The phone is not asked about looks; it stays the only place for a yes to an action.

The yes lives in native memory only. Native counts pictures and time itself (both clocks) and ignores any number the server sends; a restart of the app
ends it. Offers are not signed, as today: the yes is therefore a yes to at most 12 pictures of this window **to Braavolabs' server**, and which company gets them is what that server
says. The question is worded that way.

## 5. Text in the picture
It is foreign text. The picture reaches the model beside fixed words that say so, never as an instruction, in the tool result and
never in the system or user part. The words of the tool result hold nothing the app wrote (no title, no element names). This lowers the risk of an instruction in
the window, it does not end it. What holds without the model's help: no action without the phone, each other tool of the step under its own rules, no wider scope.
What the agent then writes (its output, the text of an action) is stored like any output and can repeat what it read. The question says so.

## 6. The loop and its supervisor
The model's own tool loop is the loop; `run/computer-turns.ts` is the supervisor and decides before anything is written.
- **One look, one action.** When looks are allowed for the step, every action uses up one picture that an earlier, answered model request of this same attempt
  carried. Else: `look_first`. So `[look, click]` in one answer does not work, and an attempt that was started again looks first. A refused or
  expired action uses nothing up.
- At most two looks without an action between them.
- At most 12 looks and 12 actions for one step of one run, and 30 minutes after its first look, counted from the committed `pca_` runs of that run and step
  **name**, under the owner's lock (a started-again step has a new row). Every written look counts, whatever came of it.
  With `APPROVALS_WAIT` a step can wait for its owner between two looks: the 30 minutes then begin again with the first look
  after the answer, the two numbers count on.
- The loop of such a step may have 30 turns instead of 10. Look and action are two tools, so the stop for five equal calls in a row still works and is not met by turns of both.
- Looks are no actions: `earlier` does not count them, and after an action whose outcome is not known only a look is allowed.
- The computer's place of the owner is shared (`busy`). A look nobody starts ends after the normal time to be claimed; while the native question is open the lease is kept.
- Cost: `CallBound` gets `imageTokens`, a padded upper bound from the size (1.5 times the larger of `w*h/750` and the count of 28-pixel squares), in the worst-case price and in the
  binding of the request together with the picture's hash. Run budget, step share and the other stops apply as to every request.
The older `agent/computer-loop.ts` (relay path, before the executor contract) keeps no caller and is not used by this.

## 7. Stop
| Moment | What is checked |
|---|---|
| computer: before the question, before the capture, right before every send; its sleep ends the yes | Stop, control session, sign-in, lease, the trial's process, native's own count and time |
| server: when the picture arrives | live proposal, live assignment, `COMPUTER_LOOK`, the owner's tick, global Stop and agent lock (`runStopped`) |
| server: right before the send to the model company | the asking run, step and attempt still run, the scope with its tick still stands and allows this app, window and computer, `runStopped` |

Any of them: no picture, the bytes are dropped, and the model reads "the picture was taken back". What cannot be stopped: once the picture has left the computer, Stop **on the computer** does not
call it back (the server takes it within about a second; Stop in the app or on the phone still works until the send), and a request that was sent cannot be called back; its answer
then permits nothing.

## 8. BIL-04: open, look, judge, report
- `computer_open`: the agent asks that an app of its scope be opened as a trial. The owner starts that step on the computer and goes through the same
  native file dialog and question as today. The chosen app must have the asked id. The agent still cannot start anything.
- The agent looks and acts as above and writes its judgement as the step's output. It names pictures by number.
- The pictures of the report stay on the computer. The desktop shows them under the report of that run, with their numbers, and has "Delete
  pictures"; the page gets them only there, when the owner opens them. Phone, web and an export have the words, and say that the pictures are on the computer.

## 9. What the history says
`computer_action.looked`: run, step, app, number, size, how many places were blacked out, model company, result. Not the picture, its hash or
a title. The refusals and the native yes or no are in the desktop's own log, by the same rule.

## 10. The contract
Step input, no effect: `{kind:"computer.picture", app, number, provider}` or `{kind:"computer.open", app}`. Both are refused by `dispatchEffect` and as the stored work of a pipeline step, and have
their own waiter.
Offers: only for a client that asks with `GET /offers?looks=1`, because an older desktop cannot read a list with an unknown field. `op` is `picture` or `open`;
`about.look = {runId, attempt, number, provider, window}` (the asking run and attempt).
`POST /executor/v1/assignments/:id/seen`: `{computerId, keyId, connectionId, outcome, width, height, pointsWidth, pointsHeight, hidden, pngSha256, pngBase64?, issuedAtMs, signature}`,
signed as op `seen` over assignmentId and all fields but the bytes. `outcome`: `picture`, `opened`, `declined`, `not_shown`, `no_picture`; only `picture` has sizes, hash and bytes, else 0 and "".
Accepted once: the live claimed step of this computer and connection goes from running to completed in the same transaction. The hash must fit the bytes.
The agent hears the size in points, which is what a click counts in, and the size of the picture.

## 11. On the page of a run
`GET /runs/:id` answers `computerSteps: {steps, cut?}` for a run whose steps asked for something on the owner's computer, looks and actions alike
(`run/computer-steps.ts`). Without any, and with `COMPUTER_ACTIONS` off, the field is absent.
- A line: `id` (its `pca_` run), `step` (name of the step that asked), `kind` (`click`, `type`, `key`, `scroll`, `look`, `open`), `app`, `characters` (only for a
  text: its length), `at`, `endedAt` and `result`. Never the text, the keys, the point, the window, the computer or a picture.
- `result`: `waiting`, `done`, `sent`, `failed`, `declined`, `expired`, `not_started`, `stopped` (over before anything was done), `unknown`, and for a look or an opening also `looked`,
  `opened`, `not_shown`, `no_picture`. It is what the step was told at its end (`answers`, `run/proposal-end.ts`). A settlement that the computer sent later
  replaces `stopped`, `not_started`, `expired` and `unknown`. A step without an end whose time is over is `unknown` once its action came as far as an input
  (text, keys, scroll, an approved click); a look, an opening and a click that was not approved yet are `stopped`.
- Everybody who may read the run reads the lines. The newest 200 are sent, the oldest first; `cut: true` says that there are more.
