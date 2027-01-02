# Changelog

All notable changes to the Braavolabs monorepo (api + ui + shared libraries) are
documented here. The format loosely follows [Keep a Changelog](https://keepachangelog.com/);
since `main` deploys continuously to production, entries are grouped by date
rather than by version tag. PR numbers refer to `kocakkmustafa/braavolabs`.

## [Unreleased]

- **Server settings are complete.** The production compose file also passes `APPLE_NOTIFY_SOURCE_IP_MODE`,
  `APPLE_NOTIFY_MAX_AGE_HOURS`, `APPLE_APP_APPLE_ID` and `SPEND_CAP_LOCAL_FALLBACK`, with the defaults the API has
  without them. `.env.example` names every setting that file takes, every switch off; a test keeps it so. The installer
  writes the settings of every mail service, no longer one that nothing reads, and says how a changed `.env` takes effect.
  The sample files for nginx and Caddy write addresses into their logs without the query. The look before a deploy
  compares its switches with v0.2.13. No migration.

- **A store purchase can say which account it is for.** With `IAP_ACCOUNT_TOKEN_CHECK` the account token that the
  App Store or Google Play returns with a purchase is compared with the workspace and the person: another
  account's purchase answers `409 IAP_OTHER_ACCOUNT` at `/billing/iap/verify`, and store notices, the periodic
  check, the quiet restore and a review by hand extend a plan only for a purchase of that workspace. An App
  Store chain that goes on for another workspace is read in the App Store's history too: a refund of the first
  buyer's own paid time ends it, a refund that is taken back gives it back, the end of the other purchase leaves it
  alone, and once it is over a new plan can be bought at once. A purchase without a token is handled as before. OFF
  by default; the phone app sends the token behind its own switch. A chain that another workspace holds answers that
  same 409 under the restricted database role too. No migration.

- **The deploy script knows the migrations after v0.2.13.** They go in as one reviewed package: exactly the listed
  files, against that release, and only into a database that stands at it or at the beginning of the package. A
  refusal changes nothing and says its reason in fixed words; `docs/runbooks/deploy-rollback.md` (5a) has the way
  back and how the list is computed anew. No migration.

- **What is said matches what happens.** A computer step counts as done only where the computer saw the app
  take it: a click, keys and a scroll in the background. A text, and everything in front, now reads "Sent": the agent
  hears `sent`, the step and the audit say that the effect was not checked, its output has
  `executor.reaction: "not-checked"`, and `executorSettlement.successVerified` is not true for it. The time of an approved draft is
  shown as a wished time, not as scheduled, because nothing publishes a draft by itself; the tools of the agents say the
  same. The default model of Kimi is `kimi-k3.1-pro` and that of an own endpoint `gpt-6-sol`, asked in the
  form OpenAI's newer models take and, where the server refuses that, once more in the older one; stored names are not changed.
  No migration.

- **One way to write an address.** A header in which a proxy passes the original address on is written to the
  request log up to the path. The error for an address that cannot be read says `Invalid URL`, without the
  address. No migration.

- **Connections, runs, cards and relay commands: twelve small changes.** Deleting a connection also ends its
  sign-in. A chat reply that arrives while its run is paused or waits is written. A taken-over chat uses the
  model of the person who took it over. A change of the run limits is named as the reason a run stops, and a
  template install that meets a database deadlock is tried again. The per-minute limit of a tool also counts
  calls that start at the same moment. Site questions close after a week without a word from the computer
  that asked, paused runs whose owner left end (behind `APPROVALS_WAIT`, OFF), and the site card has a title
  in every language. A relay queue that is full of commands the computer never had answers
  `RELAY_QUEUE_FULL` to a new one, and an instruction that expires while no computer is connected is
  reported (behind `RELAY_COMMAND_RECEIPTS`, OFF). No migration.

- **A decision made elsewhere wakes the phone.** With `LOCK_STATUS_WAKE` an approval that is decided or closed (on the
  web, the command line, another phone or Telegram, by a stop, a new try or the outside program that asked) sends the
  iPhones of the workspace a background push with no text, data or count, so that the app reads its lock screen numbers
  again. Only to people who get approval pushes. OFF by default. No migration.

- **Approvals, schedules and mail sequences follow the agent they belong to.** With `APPROVALS_WAIT` a
  yes to a waiting step is for the agent as it was then: after a change of its instructions, tools or
  model the card asks again. A schedule that works on a member's computer keeps the agents its owner
  agreed to; a change by somebody else ends that session. The lock of an agent holds the sequences it
  enrolled, an opt-out covers every address an enrollment was made for, and a mail whose delivery is
  uncertain counts as unanswered. Behind switches that are OFF, except the two ways to unsubscribe, which are always
  open and now put every address of the contact on the list. No migration.

- **A plan can run exactly as long as it is paid.** With `NO_PAYMENT_GRACE` a workspace has no plan while the
  App Store, Google Play or Stripe tries a failed renewal again, and has it back with the payment; paid time is never
  cut, and an unpaid change within a period leaves the plan as it was paid: more seats count once they are paid, and
  only whether the plan renews is taken over. `/billing/iap/entitlement` then says `paymentRetry`, no second plan is
  sold meanwhile, and the seats of a team are kept for the return. OFF by default; then nothing changes. No migration.

- **The local assistant program gets the variables it needs, chosen by name.** With `LLM_PROVIDER=local` the `claude`
  program is started with its system, proxy, sign-in and own settings; cloud credentials go along only while that cloud is
  chosen. Another variable it should have belongs into `env` in `~/.claude/settings.json`. It runs without its built-in tools
  (Claude Code 2.1 or later), so an agent acts through the tools of the platform; `@name` in a text stays text. In what the program answers, `[REDACTED]`
  stands for a value it signs in with. See `docs/local-claude-environment.md`. No migration.

- **Deleting an account ends its web subscription.** When the last member deletes the account, the
  subscription is ended at the payment provider at once, without a further charge or a refund. The
  deletion does not wait for a provider that is away: the order is stored with it and tried again until
  the end is confirmed, also for a customer of the workspace that was never recorded. `DELETE /users/me` also answers `subscriptionCancellation` (`NONE`, `ENDED`,
  `PENDING`). One migration. See `docs/runbooks/subscription-end.md`.

- **German says “du”.** The German version of the web addresses you with “du” outside the legal texts, and a test
  keeps it so, for the mails and notifications of the server too. No migration.

- **Referral section: wording after a code is accepted.** The settings page says in the app's own language that a
  code was accepted, and counts the people referred and converted. No migration.

- **An answer from a picked document says how sure it is.** `POST /memory/knowledge/selections/:documentId/answer`
  adds `uncertain: true` when the line does not hold every word that matters in the question, or when another line
  holds them too; among equal lines the one with every word is chosen. Behind `KNOWLEDGE_SELECTION` (OFF). No migration.

- **The request log writes the path.** The address of a request, the page it came from and the address an answer sends
  on to stand in the API's log up to their path; method, status, time and the other fields stay. No migration.

- **Web checkout has a switch.** `POST /billing/checkout` sells a plan only while `WEB_CHECKOUT` is `true`. OFF by
  default: it answers `409 WEB_CHECKOUT_OFF` and creates nothing at the payment provider. The customer portal, the
  payment notices and existing web subscriptions do not depend on it. The box that says where a plan is bought links
  to the pricing page for a signed-in person too. No migration.

- **The model picker's notes follow the theme.** The notes for choices that cannot be loaded and for a choice
  that cannot be saved use the theme's error colour, and the contrast scan of the web app visits both states.

- **Memory vectors fit their column; current default model.** Vectors of the memory search are stored
  1024 wide, as the configured model returns them, in a new column; memories without a vector stay and
  are filled by a consolidation. A new agent or provider setting that names no model gets
  `claude-sonnet-5-5`; stored names are not changed. The record of a run's admission under its budget
  is append-only in the database. Three migrations. See `docs/runbooks/memory-embedding-dimension.md`.

- **Kept media and team skills: two small tidy-ups.** A video marked as too large to keep holds no bytes. A team skill
  request whose `companyId` is not well-formed text answers `400`. No migration.

- **Stopped email sequences say why.** The CRM tab of a company lists the contacts whose email sequence stands still, each with
  its reason, and starts one again where the server takes it. `GET /outreach/paused?companyId=` answers the list to members of
  the company. Only while `OUTREACH_SEQUENCES_ENABLED` is on (OFF); nothing is read otherwise. The choices of a model count the
  same month as each call while `PROVIDER_SPEND_CAP` is on: runs, chat, research, comparisons and calls still open (behind
  `AGENT_MODEL_AUTHORITY`, OFF). Error texts of six more pages follow the theme. No migration.

- **The memory of a workspace on the web, and approved memory for a step.** On the page of a workspace an
  owner reads the saved entries, proposes a correction, takes it back or returns to the version before,
  reviews waiting entries and writes one down after a yes to its exact text. The page of a run asks
  whether its agents may keep something: one entry, five minutes, can be taken back. A step that starts
  can get up to ten approved entries of its own workspace, each in its turn. `GET /memory/options` says
  which parts are open. Behind switches that are OFF (`MEMORY_CAPTURE_ASK`, `MEMORY_IN_PROMPT` and the ones that were
  there). No migration. See `packages/api/src/modules/memory/agent-memory.md`.

- **White space at the end of the database address is ignored.** The API drops it from `DATABASE_URL`. No migration.

- **The memory screens of the web keep a choice and a press together.** A correction is decided once the choice of agent
  roles beside it is saved or cancelled. The question of a run stands last on its page, with a line at the top that leads
  to it; the page stays still when it comes and ends, and two quick presses are one answer. No migration.

- **An entry of the memory can be for some agent roles only.** An owner chooses on the page of a workspace, or with
  `POST /memory/:id/roles`, which roles of its agents may read an entry, also before the entry is allowed. An agent gets the
  share of its role in every search and with a step, a correction keeps the roles of its entry, and `POST /memory/search`
  answers with the share of one role when `agentRole` is given. Entries without a choice are for every role, as before.
  Setting it is behind `MEMORY_ROLE_LIMIT` (OFF). One migration. See `packages/api/src/modules/memory/agent-memory.md`.

- **Translations say what the English says.** In the web app and site, many sentences in thirteen languages are
  reworded to match the English: which approval switch is off, Pause and Stop in Hindi, the names of the five
  checks, one form of address on more screens in French, Spanish and Indonesian. No new text keys, no migration.

- **A company shares skill texts with its members.** `/api/v1/team-skills`: every member of the company lists and reads the
  shared texts (one `SKILL.md` per name, 64 KB at most, 200 per company); an owner or administrator of the workspace who is a
  member shares, replaces and removes them. Sharing takes a preview first, with what the automatic look found and what would be
  replaced, and only a yes to exactly that stores the text; somebody else's change in between is never written over. Nothing
  installs or runs a text. Behind `TEAM_SKILLS` (OFF: no route answers). One migration.

- **Idle chat conversations close; own endpoints are no longer invisible** (EK1-04, BRA-393).
  A conversation not used for 7 days is closed by an hourly sweep, so a client that never
  closes cannot fill the 50-open limit. A call to the tenant's own CUSTOM endpoint is now
  recorded without a price, so a chat or session total that contains one reads as unknown
  instead of leaving it out. Behind `WORK_SESSIONS` and `RUN_RECEIPT_USAGE` (both OFF).

- **Signed provenance of a reviewed run** (MAL-12, BRA-502).
  `GET /marketplace/templates/playbooks/:id/provenance` states from the platform's own
  records that the run behind a playbook succeeded and was approved by someone who
  neither started it, worked on it nor wrote its job, and signs that with the skill
  registry's key. A run whose result no machine check confirmed (`UNVERIFIED`) can now
  become a playbook when the stored tool facts show that it was no code job; it stays
  `UNVERIFIED` everywhere and the signed statement says so. Behind `PLAYBOOK_CAPTURE` (OFF); 503 without a key. The run activity
  list now shows ordered-review events by name. See
  `packages/api/src/modules/templates/playbook-provenance.md`.

- **A failed payment and the first run are said on the web.** The billing page and the billing settings say that the last
  payment did not go through, where the plan was bought and, while the plan is off, that it comes back with the payment;
  the app is not offered for a second plan meanwhile. The end of onboarding and of the company wizard offers the first
  run, names the agents of that run that have no instruction yet (it can be started all the same) and then shows its
  state, finished steps and cost, or Unknown. Starting asks for the cost limit as everywhere else. No migration.

- **Kept pictures, sounds and videos on the web, and in the next step.** The page of a run shows the picture and plays the sound
  and the video that its agents made, for the 30 days they are kept; an approval and a draft show the picture or video that goes
  with them. `generate_video` and `social_create_post` take the `mediaId` of a kept file of the own company, and a yes counts for
  exactly that file. A finished video is fetched once and kept beside the pictures; until then `GET /api/v1/media/assets/:id`
  answers `409 MEDIA_NOT_READY`, and `410 MEDIA_FAILED` for one that will not come, with `details.reason` `TOO_LARGE` for a finished one
  of more than 16 MB; the page says so in words. A file that the call cannot use is refused before an approval is asked. The policy of the signed-in pages allows
  `blob:` for pictures and media. The tools stay closed for every plan. No migration.

- **The card of a signed review brings the text its hash is made of.** `GET /pipelines/ordered-reviews/:runId` also answers
  `signedText`, so that a phone can compute the hash it signs by itself and compare every part with what it shows. Values the
  card hides are in it only as a keyed digest. Reviews that already wait keep their hash and stay valid. Behind
  `ORDERED_REVIEW_GATE`, OFF. No migration. See `docs/ordered-review.md`.

- **Words with the rejection of a plan or spec.** A person who rejects a draft on the phone can say why, in up to 1000
  characters. The phone signs their SHA-256 with the decision (contract `artifact-review.v2`), the computer that sent the draft
  reads them once, and they are erased as they are read or five minutes after the decision. Every other answer and every older
  client stays with version 1. Behind `ARTIFACT_REVIEW_WORDS` (OFF). One migration. See
  `packages/api/src/modules/approval/artifact-review.md`.

- **A switch lets every connector call ask.** With `CONNECTOR_CALLS_ALWAYS_ASK` each call of a tool that comes from a
  connector opens an approval, at every autonomy level, and only an administrator puts a further connector tool on an agent;
  tools an agent already lists stay. Turn it on after `EXACT_ACTION_APPROVAL`, same value on api and worker. OFF by default.
  No migration.

- **Cancelled runs and a repeated step.** `POST /runs/steps/:id/rerun` on a step of a cancelled run answers `409
  step_rerun_run_cancelled`: no model is asked and no step record is added. A run that is cancelled while a step is
  being repeated ends that attempt as `FAILED` ("The run was cancelled."). Other runs are as before. No migration.

- **Paused runs and a repeated step.** `POST /runs/steps/:id/rerun` on a step of a paused run answers `409
  step_rerun_run_paused`: no model is asked and no step record is added. A run that is paused while a step is being
  repeated goes on with that attempt after the resume; before the first answer of the model the attempt is set to
  `ROLLED_BACK` and the resumed run begins the step. A stop, a refused approval or one that ran out, a hard stop
  or the good end of the run also ends the waiting attempt of a repeated step, as `FAILED`, whoever works on it. A run
  that failed and can be started again keeps its newest attempt and goes on with it. No migration.

- **Revision in the package policy preview (EK3-02, BRA-479).**
  `POST /export/:companyId/micro-app/policy` also returns `revision`: the
  authorization revision the verdict was read at, or `null` for a denial that
  has no readable authority behind it. The CLI and the desktop app pin it.
  Still a preview: it grants nothing, and `MCP_AUTHORITY_READ` is off by default. Earlier client
  previews (off by default) refuse the new field and show no restriction.
- **Finding one's way in the web app.** Each page names itself in the browser tab and has
  a heading and its main part, which a screen reader can move between. Where resuming a
  Make scenario cannot be undone, the approval on the approvals and inbox pages says so.

- **Community skill registry** (`/api/v1/skills`, branch `feat/skill-registry`).
  Publishers release SKILL.md packages from a GitHub tag (proved with a
  `.braavo-publisher` file); the registry builds a canonical, size-limited text
  bundle, scans it (hidden Unicode, instruction overrides, secrecy toward the
  user, encoded blobs, network calls and secret paths in scripts, suspicious
  URLs), and sends every first release and every finding to admin review.
  Approved versions are immutable and signed with the registry's ed25519 key;
  the revocation list is signed too. Reports, a serious report pulling a
  community skill from the catalog, publisher verify/suspend. Migration
  `20261118300000_skill_registry` (additive). Needs `SKILL_REGISTRY_PRIVATE_KEY`
  (`pnpm --filter @ai-company-os/api skill-registry:keygen`) before deploy.
- **An administrator says which connectors cost nothing.** The web settings list the connected tools and what each may
  cost; one that never bills is marked as free there. Under the spending limit a connector without a limit of its own is
  used only with that mark, and the step says which tools were left out. Connecting again, other tools after a refresh
  or a first cost end the mark. Behind `FREE_CONNECTOR_MARK` (OFF). One migration. See
  `packages/api/src/modules/marketplace/connector-spend.md`.

- **A noted cost always wins over the mark as free.** When an administrator marks a connector in the same moment in which a
  cost of it is noted, the cost stays noted and the mark does not stand, whichever comes first. A connector with a noted
  cost and without a limit of its own is closed for the list of tools, the call and the pinned path. Behind
  `FREE_CONNECTOR_MARK` (OFF). No migration.

- **The page of a run lists what its steps did on a computer** (BIL-08). `GET /runs/:id` answers `computerSteps` for a run whose
  steps asked for something on its owner's computer: for each the kind (click, text, keys, scroll, look, open), the app, the
  length of a text and how it ended. The text itself, keys, points and pictures are not in it. The three pages of a run show it as "On the
  computer". Behind `COMPUTER_ACTIONS` (OFF). No migration. See `docs/computer-look.md`.

- **A stopped run starts no further tool.** Before each tool the server reads from the database whether the run was
  paused, cancelled or ended by a hard stop, whichever process wrote it: for free and paid tools, for tools with an
  approval, for the steps of a manager and for a repeated step, whatever the switches say. A call that is not started
  costs nothing and opens no card, and a step or a manager whose action was not started does not end as done. After a
  pause the model may ask for the call again; was its approval already used in the last moment, a person is asked anew. With
  the local program a step that has begun to act finishes before a pause takes effect. No migration.

- **The image and video tools ask for models of today.** `generate_image` asks OpenAI for `gpt-image-2.6-flare` at quality
  `low`, in one of the three standard sizes; the two older size names become the nearest one. That model answers with the
  picture itself, so the server keeps it for 30 days and the members of its company open it at
  `GET /api/v1/media/assets/:id`; the agent gets its id. `generate_video` asks Runway for `gen4_turbo`, 2 to 10 seconds, and needs
  the https address of a picture to start from. The amount on a card follows the new prices: 0.05 USD for a picture plus
  its text, 0.05 USD for a second of video. An hourly pass deletes pictures past their day. Both tools stay closed for every plan. No migration.

- **An open choice of agent roles stays on the page.** When the time to review a correction runs out, or a proposal is
  refused, a saved entry with an open choice of roles stays where it is, with the reason beside it; the correction is
  decided after it is read again. A waiting entry that is read again keeps the choice too. The card of a signed review
  shows a fingerprint only beside a value with no hidden part. No migration.

- **The speech tool keeps its sound.** `text_to_speech` asks ElevenLabs for `eleven_multilingual_v2` and for one MP3 (64 kbit/s).
  The server keeps it for 30 days beside the pictures, the members of its company open it at `GET /api/v1/media/assets/:id`, and the
  agent gets its id. Without a named voice it speaks with "Talia", one of ElevenLabs' lasting voices. The amount on a card stays
  0.30 USD for 1,000 characters. The time a request may take holds until its answer is read, with `EGRESS_RULES_ENFORCE` on as well
  as off. The tool stays closed for every plan. No migration.

- **A second model can read a finished step** (KOD-10). With `SECOND_MODEL_READ` a workflow step or an agent names
  a second model and whether the run waits for a person. When the step is done that model gets the task and the
  result and answers `ok` or `risky` with a reason; the web shows it beside the step as an opinion, never as a proof or
  an approval. It is one more paid call inside the step's cap, the run's cap and every limit: where there is no room, or the
  answer has another form, the step says "not read" and why. `GET /runs/:id` answers `secondRead` for a step and for the
  run, `GET /companies/:id/second-readers` the models to choose from, and a save refuses the model that does the work
  itself. OFF by default. No migration. See `packages/api/src/modules/pipeline/second-read.md`.

- **Speech from long numbers.** `text_to_speech` asks for an MP3 of 32 kbit/s, and waits up to four minutes for it, when a text is
  mostly digits, signs, capitals or Chinese, Japanese or Korean characters, so that the longer sound fits into the media store. Of a
  sound that is larger all the same the first 10 MB are kept, and the answer says so (`cut`). Everything else keeps 64 kbit/s; the
  amount on a card is the same. The tool stays closed for every plan. No migration.

## 2026-07-18

### Fixed
- **Logout revokes even with an expired access token** (R5, #53) — `/auth/logout`
  is now auth-optional with a refresh-token body/cookie fallback, uniform 200
  no-op responses (no token-validity oracle), a refresh-typ guard on the bearer
  slot, and a CSRF gate on cookie-sourced tokens.

## 2026-07-17

### Added
- Debate round + cascade confidence self-report for multi-model ask-all (#51).
- Cookie-mode UI support — `NEXT_PUBLIC_AUTH_COOKIE_MODE` aware client (#48).
- RLS STAGE 2 groundwork — `aicos_app` runtime role support behind
  `RUNTIME_DATABASE_URL` (code shipped; activation is a gated ops step) (#47).

### Fixed
- Web sign-out now revokes the refresh token server-side (#52).
- Two money-path correctness bugs found by the ecosystem audit (#50).

### Changed
- CLI and Desktop extracted to standalone repos (`braavolabs-cli`,
  `braavolabs-desktop`); the monorepo now holds api + ui + libraries (#49).

## 2026-07-15 → 2026-07-16

### Added
- Forge media backend — image/voice orchestration endpoints (#41).
- Forge CLI P4 + Desktop feature waves (pre-extraction) (#38–#40).
- Native OS approval dialog for desktop side effects (S-012) (#45).
- OS-keychain secret storage for desktop (S-010) (#44).

### Fixed
- Sentry/OTel v10 upgrade closing the transitive CVE chain (S-003) (#42, #36).
- `@babel/core` CVE bump (#46) and Cargo.lock pinning for the desktop crate
  (S-011) (#43).
- Pipeline hardening fixes (#37).

## 2026-07-02 → 2026-07-11

### Added
- Forge P1: providers 12→14 (Cerebras + GLM), memory-vault moat, cost-aware
  routing, `GET /billing/savings`, cascade orchestrator (`POST /research/cascade`),
  cost preview, and the `/forge` cinematic landing (#34).
- Forge P2 follow-up wave (#35).
- E2 provider orchestration, E3 handoff, E4 scheduler, E5 connector SDK
  (#28–#33).
- External control plane (#26).

### Fixed
- Health-debt sweep 2026-07-02 (#27); handoff context summary fix (#30).

## 2026-06

### Added
- v2 platform wave (#22) and the Forge obsidian/steel/arc-blue redesign (#23).

### Security
- Competitive hardening (#24) and the multi-tenancy / webhook hardening audit
  wave — tenant isolation verified airtight (#25).

## 2026-03 → 2026-04 (V1)

- Initial platform: orchestrator API, company builder, pipeline runner, memory
  engine, Docker Compose deploy, 20-table schema (Faz 0–2).
- V1 production readiness: security hardening, DB index migration, six feature
  integrations.
