// Copied verbatim from packages/api/src/modules/relay/protocol.ts (platform c01df3b3) so the local
// daemon, desktop and CLI can share one contract. src/__tests__/parity.test.ts fails if the two
// copies drift; vectors/relay-contract.json (BRA-115) pins the behaviour for every client.
/**
 * Relay control-plane contract — the wire format between a LOCAL session
 * (desktop app / CLI, Lane-A/B or R6 computer-use, running on the user's own
 * machine) and a cloud COMPANION (mobile panel) that observes and steers it.
 * Modeled after the Claude Code mobile-panel pattern: the local surface is
 * the source of truth and does the actual work; the cloud relay is a thin,
 * tenant-scoped mirror + command mailbox.
 *
 * Two message families, each a zod discriminated union on `type` (mirrors
 * the `RunEventBase.type` convention in @ai-company-os/core's events.ts):
 *
 *   SessionEvent    — LOCAL session → companion (status/output/approvals/audit)
 *   ControlCommand  — companion → LOCAL session (steer/approve/reject/kill)
 *
 * Naming note: `SessionEvent`'s "approval-request" variant carries its OWN
 * `kind` field (the governed action's kind, e.g. "shell.exec" — a mirror of
 * the R6 governance dialog). To avoid colliding with that inner field, the
 * union's OUTER discriminant is named `type`, not `kind` — same convention
 * `RunEvent` already uses in core.
 *
 * REDACTION RULE: this contract never intentionally carries a raw secret
 * (API key / token / password). Free-text fields (dialogText / summary /
 * decoded output / SessionRegistration.label+cwd) are bounded AND passed
 * through `redact()` before they are buffered or published — see
 * redactSessionEventInput / redactControlCommand below, applied by the
 * relay's bus (bus.ts) at publish time. `label`/`cwd` are redacted once, at
 * registration time, in relay.core.ts's registerSession (they have no
 * round-trip requirement, unlike actionId below).
 *
 * EXCEPTION — structured/round-tripped identifiers: `approval-request`'s
 * `actionId`/`kind` and `approve`/`reject`'s `actionId` are NOT passed
 * through the general `redact()` (which would corrupt a UUID/hex-shaped id
 * and silently break the approve/reject round-trip). They get the narrower
 * `redactStructuredId()` instead — see its doc comment.
 */
import { z } from "zod";

// ─── Bounds ─────────────────────────────────────────────────────────────
// Mirrors the existing steer route's bound (run/router.ts: `content.slice(0,
// 4000)`) for any free-text operator/agent message. Output is base64 of
// terminal/agent bytes — bounded generously (~150KB decoded) since it's
// meant for a live tail, not a full transcript dump.
export const MAX_TEXT_LEN = 4000;
export const MAX_OUTPUT_B64_LEN = 200_000;
export const MAX_ACTION_ID_LEN = 200;
export const MAX_ACTION_KIND_LEN = 120;
export const MAX_LABEL_LEN = 200;
export const MAX_CWD_LEN = 1024;

// ─── Redaction ──────────────────────────────────────────────────────────
// Defense-in-depth backstop, NOT a substitute for the contract never
// carrying raw secrets in the first place. Three simple, cheap patterns:
//   - `sk-...` style provider API key prefixes
//   - `Bearer <opaque>` authorization-header-shaped tokens
//   - long (>=32 char) opaque alnum/[-_.] runs (JWT/hex-secret shaped)
// This will over-redact some legitimate long identifiers (hashes, commit
// SHAs) — an acceptable false-positive rate for a mirrored, human-readable
// audit/approval feed where under-redaction is the far worse failure mode.
const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
  /(?<![A-Za-z0-9._-])[A-Za-z0-9._-]{32,}(?![A-Za-z0-9._-])/g,
];

export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out;
}

// Narrower pass for STRUCTURED IDENTIFIERS that must remain functional after
// redaction: `approval-request.actionId`/`.kind` and `approve`/`reject`
// commands' `actionId` round-trip — the companion echoes the exact actionId
// back to approve/reject the SAME governed action, and the LOCAL session
// matches it against its own pending-action table. Those ids are commonly
// UUID/hex-shaped (>=32 chars) and would be destroyed by the generic
// long-opaque-token rule in `redact()`, silently breaking the approval flow
// (worse than the redaction gap it would "fix"). So structured ids only pass
// through the sk-/Bearer patterns — vanishingly unlikely to appear in a
// system-generated id, but still a free extra layer if one ever does.
const STRUCTURED_ID_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{10,}/g,
  /Bearer\s+[A-Za-z0-9._-]{10,}/gi,
];

export function redactStructuredId(text: string): string {
  let out = text;
  for (const pattern of STRUCTURED_ID_PATTERNS) {
    out = out.replace(pattern, "«redacted»");
  }
  return out;
}

// ─── SessionRegistration ────────────────────────────────────────────────
export const SURFACES = ["desktop", "cli"] as const;
export type Surface = (typeof SURFACES)[number];

export const SessionRegistrationSchema = z.object({
  surface: z.enum(SURFACES),
  label: z.string().trim().min(1).max(MAX_LABEL_LEN).optional(),
  cwd: z.string().trim().min(1).max(MAX_CWD_LEN).optional(),
});
export type SessionRegistration = z.infer<typeof SessionRegistrationSchema>;

// ─── SessionEvent (LOCAL session → companion) ──────────────────────────
// Governed-action approval mirror (R6 governance). `kind` here is the
// governed action's OWN kind (e.g. "shell.exec"), unrelated to the outer
// union discriminant.
// Advisory only. The reference lives outside the decision id namespace.
const CommandRisks = z.array(z.enum(["destructive", "secret", "unknown"]))
  .min(1).max(3).refine(values => new Set(values).size === values.length);
export const ApprovalRequestEventSchema = z.object({
  type: z.literal("approval-request"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
  kind: z.string().trim().min(1).max(MAX_ACTION_KIND_LEN),
  dialogText: z.string().trim().min(1).max(MAX_TEXT_LEN),
  commandRisks: CommandRisks.optional(),
}).refine(event => {
  if (!event.kind.startsWith("command-review.") && event.commandRisks === undefined) return true;
  return event.kind === "command-review.v1" && /^review_ap_[0-9a-f]{8}$/.test(event.actionId) &&
    event.dialogText === "Review on computer only: " + event.actionId.slice(7) && !!event.commandRisks;
}, "Invalid command review");

// Redacted turn summary — never the raw transcript.
export const AgentTurnEventSchema = z.object({
  type: z.literal("agent-turn"),
  summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
});

// Terminal/agent output, base64-encoded and bounded.
export const OutputEventSchema = z.object({
  type: z.literal("output"),
  textB64: z.string().min(1).max(MAX_OUTPUT_B64_LEN),
});

// Audit ledger line mirror — redacted summary, never raw ledger payload.
export const AuditEventSchema = z.object({
  type: z.literal("audit"),
  summary: z.string().trim().min(1).max(MAX_TEXT_LEN),
});

export const SESSION_STATES = ["running", "idle", "ended"] as const;
export type SessionEventState = (typeof SESSION_STATES)[number];

export const StatusEventSchema = z.object({
  type: z.literal("status"),
  state: z.enum(SESSION_STATES),
});

// Company panel snapshot from a local daemon (AI company, platform docs/ai-company/
// SIRKET-PANELI.tr.md §3): a bounded, typed picture of the org — never transcripts, prompts
// or keys. Companions opt in (`include=panel-snapshot` on poll/stream) so app versions that
// predate this type never receive it.
export const PANEL_SNAPSHOT = "panel-snapshot";
export const MAX_SNAPSHOT_AGENTS = 50;
export const MAX_SNAPSHOT_ROUTINES = 50;
const shortText = (max: number) => z.string().trim().min(1).max(max);
const structuredId = z.string().trim().min(1).max(MAX_ACTION_ID_LEN);
export const PanelSnapshotEventSchema = z.object({
  type: z.literal(PANEL_SNAPSHOT),
  company: z.object({ name: shortText(120) }),
  agents: z.array(z.object({
    id: structuredId,
    name: shortText(80),
    role: shortText(80),
    managerId: structuredId.nullable(),
    /** `PROVIDER/model`, or null while the agent still needs a key or local model. */
    model: z.string().trim().min(1).max(200).nullable(),
    effort: z.enum(["none", "low", "medium", "high", "max"]).nullable(),
    status: z.enum(["idle", "running", "waiting", "error", "paused"]),
    runsThisMonth: z.number().int().min(0).max(1_000_000),
  })).max(MAX_SNAPSHOT_AGENTS),
  routines: z.array(z.object({
    id: structuredId,
    name: shortText(120),
    agentId: structuredId,
    nextFireAt: z.string().datetime().nullable(),
    lastOutcome: z.string().trim().min(1).max(40).nullable(),
  })).max(MAX_SNAPSHOT_ROUTINES),
  month: z.object({ inputTokens: z.number().int().min(0), outputTokens: z.number().int().min(0) }),
});

export const SessionEventInputSchema = z.discriminatedUnion("type", [
  ApprovalRequestEventSchema,
  AgentTurnEventSchema,
  OutputEventSchema,
  AuditEventSchema,
  StatusEventSchema,
  PanelSnapshotEventSchema,
]);

// ─── Relay commands v2 (docs: ./relay-commands-v2.md) ──────────────────
// Behind RELAY_COMMAND_RECEIPTS (default OFF). Off: the schemas above are the
// whole contract. Ids are validated, never free text, so they are not redacted:
// each must reach the other side exactly as sent.
export const relayCommandReceiptsEnabled = (): boolean => process.env.RELAY_COMMAND_RECEIPTS === "true";

const CommandId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const TurnId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);
export const TURN = "turn";
export const COMMAND_RECEIPT = "command-receipt";
export const COMMAND_OUTCOMES = [
  "written", "signalled", "refused_stale_turn", "refused_not_running",
  "refused_busy", "refused_invalid", "write_failed",
  // Why a line was not used: text blanked by redact(), codex settings not confirmed,
  // a turn that takes no message, an error answer of the program.
  "refused_redacted", "refused_settings", "refused_not_steerable", "refused_program",
  // Told by the relay itself: the instruction waited too long for the computer and was not handed over.
  "refused_expired",
  // The computer could not take the message and certainly did not run it (write_failed: it may have run).
  "refused_not_taken",
] as const;

export const TurnEventSchema = z.object({ type: z.literal(TURN), turnId: TurnId.nullable() });
export const CommandReceiptEventSchema = z.object({
  type: z.literal(COMMAND_RECEIPT),
  commandId: CommandId,
  outcome: z.enum(COMMAND_OUTCOMES),
  turnId: TurnId.optional(),
});

export const SessionEventInputV2Schema = z.discriminatedUnion("type", [
  ...SessionEventInputSchema.options,
  TurnEventSchema,
  CommandReceiptEventSchema,
]);

/** Event types every companion understands; anything else is delivered only on opt-in. */
export const BASE_EVENT_TYPES: readonly string[] = ["approval-request", "agent-turn", "output", "audit", "status"];

/** Parse a companion's `include` query (comma list) into the opt-in event types it accepts. */
export function parseIncludedEventTypes(raw: unknown): Set<string> {
  const known = new Set<string>(relayCommandReceiptsEnabled() ? [PANEL_SNAPSHOT, TURN, COMMAND_RECEIPT] : [PANEL_SNAPSHOT]);
  return new Set(String(typeof raw === "string" ? raw : "").split(",").map(s => s.trim()).filter(s => known.has(s)));
}

/** True when this event may go to a companion that opted into `included` extra types. */
export function deliverableTo(ev: { type: string }, included: Set<string>): boolean {
  return BASE_EVENT_TYPES.includes(ev.type) || included.has(ev.type);
}
/** What the LOCAL session posts — no envelope yet (server assigns it). */
export type SessionEventInput = z.infer<typeof SessionEventInputV2Schema>;

/** What the companion receives — input + server-assigned envelope. */
export type SessionEvent = SessionEventInput & {
  sessionId: string;
  seq: number;
  ts: string;
};

/**
 * Apply the redaction rule to a parsed SessionEventInput's free-text
 * fields. `output` is base64 — decoded, redacted, and re-encoded so the
 * pattern match runs against the actual text, not its base64 encoding.
 * Malformed base64 is treated conservatively (replaced wholesale) rather
 * than left un-redacted.
 */
export function redactSessionEventInput(ev: SessionEventInput): SessionEventInput {
  switch (ev.type) {
    case "approval-request":
      // actionId/kind: structured-id pass (round-trip safety, see
      // redactStructuredId doc). dialogText: full redaction (free text).
      return {
        ...ev,
        actionId: redactStructuredId(ev.actionId),
        kind: redactStructuredId(ev.kind),
        dialogText: redact(ev.dialogText),
      };
    case "agent-turn":
      return { ...ev, summary: redact(ev.summary) };
    case "audit":
      return { ...ev, summary: redact(ev.summary) };
    case "output": {
      let decoded: string;
      try {
        decoded = Buffer.from(ev.textB64, "base64").toString("utf8");
      } catch {
        return { ...ev, textB64: Buffer.from("«unreadable output»", "utf8").toString("base64") };
      }
      return { ...ev, textB64: Buffer.from(redact(decoded), "utf8").toString("base64") };
    }
    case "status":
    case "turn":
    case "command-receipt":
      return ev; // no free text to redact
    case "panel-snapshot":
      // Names are free text (full pass); ids round-trip (structured pass); enums need none.
      return {
        ...ev,
        company: { name: redact(ev.company.name) },
        agents: ev.agents.map(a => ({
          ...a, id: redactStructuredId(a.id), name: redact(a.name), role: redact(a.role),
          managerId: a.managerId === null ? null : redactStructuredId(a.managerId), model: a.model === null ? null : redact(a.model),
        })),
        routines: ev.routines.map(r => ({ ...r, id: redactStructuredId(r.id), name: redact(r.name), agentId: redactStructuredId(r.agentId) })),
      };
  }
}

// ─── ControlCommand (companion → LOCAL session) ────────────────────────
export const SteerCommandSchema = z.object({
  type: z.literal("steer"),
  message: z.string().trim().min(1).max(MAX_TEXT_LEN),
});
export const ApproveCommandSchema = z.object({
  type: z.literal("approve"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
});
export const RejectCommandSchema = z.object({
  type: z.literal("reject"),
  actionId: z.string().trim().min(1).max(MAX_ACTION_ID_LEN),
});
export const KillCommandSchema = z.object({
  type: z.literal("kill"),
});

export const ControlCommandSchema = z.discriminatedUnion("type", [
  SteerCommandSchema,
  ApproveCommandSchema,
  RejectCommandSchema,
  KillCommandSchema,
]);
/** v2: the same commands, plus the ids a switched-on relay keeps (without them zod drops the keys). */
export const ControlCommandV2Schema = z.discriminatedUnion("type", [
  SteerCommandSchema.extend({ commandId: CommandId.optional(), turnId: TurnId.optional() }),
  ApproveCommandSchema,
  RejectCommandSchema,
  KillCommandSchema.extend({ commandId: CommandId.optional() }),
]);
export type ControlCommand = z.infer<typeof ControlCommandV2Schema>;

/** What the LOCAL session receives — command + server-assigned envelope. */
export type ControlCommandMessage = ControlCommand & {
  sessionId: string;
  seq: number;
  ts: string;
};

/**
 * Symmetric redaction pass for outbound commands. `steer.message` is free
 * text → full redaction. `approve`/`reject`'s `actionId` is a structured,
 * round-tripped identifier (the LOCAL session matches it against its own
 * pending-action table) → structured-id pass only, same rationale as
 * approval-request above. `kill` carries no payload.
 */
export function redactControlCommand(cmd: ControlCommand): ControlCommand {
  if (cmd.type === "steer") {
    return { ...cmd, message: redact(cmd.message) };
  }
  if (cmd.type === "approve" || cmd.type === "reject") {
    return { ...cmd, actionId: redactStructuredId(cmd.actionId) };
  }
  return cmd;
}

// ─── Shared work contract (docs: ./work-contract.md) ───────────────────
// Definitions only. No route, stream or client uses them, and the unions above refuse every
// new type below like any unknown one until a side is switched on for it.
// A value nobody knows is an explicit null, never an absent field and never 0.
/** The version of this contract a side knows. Changes: work-contract.md, "Later changes". */
export const WORK_CONTRACT = 1;
const ContractId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
/** Made at random by the computer, at least 96 bits, never counted up: unique in a run across all its claims. */
const RandomId = z.string().regex(/^[A-Za-z0-9_-]{16,64}$/);
const ComputerId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
/** The same form as the server's approvals (approval/exact-action.ts) and the phone's signed yes. */
const ActionHash = z.string().regex(/^v1:[0-9a-f]{64}$/);
const CallName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:/@-]{0,199}$/);
const Count = z.number().int().min(0);
const Positive = z.number().int().min(1);
const Instant = z.string().datetime();

// Control characters except tab and line ends, halves of a surrogate pair, and the marks that turn the reading
// direction. U+2068 and U+2069 stay allowed: Arabic sentences wrap each inserted value in them.
const UNREADABLE = /[\p{Cs}\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066\u2067]/u;
const BLANK = /[\p{Default_Ignorable_Code_Point}\u2800\s]/gu;
const INVISIBLE = /(?![\u2068\u2069])\p{Default_Ignorable_Code_Point}/u;
const readable = (text: string) => !UNREADABLE.test(text) && text.replace(BLANK, "") !== "";
const freeText = (max: number) => shortText(max).refine(readable, "Text nobody can read");
const longText = freeText(MAX_TEXT_LEN);
const ModelName = freeText(200);

export const MAX_LEASE_MS = 600_000;
export const MAX_WORK_STEPS = 100;
export const MAX_WORK_AGENTS = MAX_WORK_STEPS;
export const MAX_WORK_TOOLS = 200;
/** Cards of a run that are open or hold a yes nobody used. */
export const MAX_WORK_CARDS = 50;
/** Those, and the newest no and answers, in one `run-claimed`. */
export const MAX_CLAIM_CARDS = 2 * MAX_WORK_CARDS;
export const MAX_WORK_CALLS = 500;
/** A yes is used within this time after its decision, by the server's clock, as the existing approvals are. */
export const CARD_USE_MS = 1_800_000;
export const MAX_INSTRUCTIONS_LEN = 20_000;
export const MAX_INPUT_LEN = 200_000;

// Limit reached: a reason BESIDE the state of a run, step or chat. The status lists do not change.
export const LIMIT_REACHED = "limit-reached";
/**
 * Units of `limitValue` and `used`: turns, steps and retries are counted, time is in milliseconds, money in millionths of
 * a US dollar, output, context and tokens in tokens. output: one answer was cut. context: the conversation no longer
 * fits the model. tokens: all tokens of the work together.
 */
export const LIMIT_KINDS = ["turns", "steps", "retries", "time", "money", "output", "context", "tokens"] as const;
/** Room for every kind except money, for the run and for each of its steps. */
export const MAX_WORK_LIMITS = (LIMIT_KINDS.length - 1) * (MAX_WORK_STEPS + 1);
/** Whose limit it was. The server's reservation scopes `job` and `tenant` are `run` and `account` here. */
export const LIMIT_SCOPES = ["step", "run", "chat", "agent", "project", "company", "account"] as const;
const WIDE_SCOPES: readonly string[] = ["agent", "project", "company", "account"];
/** The id of the step, run, chat, agent, project or company; the account is the person's own and has none. */
const owned = { scope: z.enum(LIMIT_SCOPES), ownerId: ContractId.nullable() };
const namesOwner = (o: { scope: string; ownerId: string | null }) => (o.scope === "account") === (o.ownerId === null);
const OWNER_RULE = "Every scope except the account names its owner";

export const WorkStopSchema = z.object({
  reason: z.literal(LIMIT_REACHED),
  /** A new one for every stop, so that an answer to an earlier stop never counts for this one. */
  stopId: RandomId,
  limit: z.enum(LIMIT_KINDS),
  ...owned,
  limitValue: Count.nullable(),
  /** May be below `limitValue`: a call that could pass the limit is not started. money and null: a price is not known. */
  used: Count.nullable(),
  kept: z.object({
    /** The saved point. null: none, the work goes on after its finished steps, and without those from its beginning. */
    checkpointId: ContractId.nullable(),
    finishedSteps: Count,
    finishedTurns: Count,
    /** The answer was cut and the part that came is stored. */
    partialAnswer: z.boolean(),
  }),
  stoppedAt: Instant,
}).refine(namesOwner, OWNER_RULE)
  .refine(s => s.limit === "money" || !WIDE_SCOPES.includes(s.scope), "Agent, project, company and account limit money only")
  .refine(s => s.limit !== "money" || s.limitValue !== null, "A money limit is known");
export type WorkStop = z.infer<typeof WorkStopSchema>;

/** The states a stop may stand beside. Work that stopped at a limit never looks finished, cancelled or running. */
export const STOPPED_RUN_STATUSES = ["PAUSED", "WAITING_APPROVAL", "FAILED"] as const;
export const STOPPED_STEP_STATUSES = ["PENDING", "FAILED"] as const;
export const STOPPED_CHAT_STATES = ["waiting", "idle", "ended"] as const;
export const StoppedWorkSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("run"), id: ContractId, status: z.enum(STOPPED_RUN_STATUSES), stop: WorkStopSchema }),
  z.object({ kind: z.literal("step"), id: ContractId, status: z.enum(STOPPED_STEP_STATUSES), stop: WorkStopSchema }),
  z.object({ kind: z.literal("chat"), id: ContractId, status: z.enum(STOPPED_CHAT_STATES), stop: WorkStopSchema }),
]);
export type StoppedWork = z.infer<typeof StoppedWorkSchema>;

// What a person says about work, and what they are told.
const WorkTarget = z.object({ kind: z.enum(["run", "step", "chat"]), id: ContractId });
/**
 * Go on after a limit. It names the stop and the limit it answers and the value the person saw, and raises that one limit or none.
 * Only a money limit is raised. `newLimit` null: the same allowance again, or for money the room there is by now.
 */
export const ContinueCommandSchema = z.object({
  type: z.literal("continue"),
  commandId: CommandId,
  target: WorkTarget,
  stopId: RandomId,
  limit: z.enum(LIMIT_KINDS),
  ...owned,
  seenLimit: Count.nullable(),
  newLimit: Positive.nullable(),
}).refine(namesOwner, OWNER_RULE)
  .refine(c => c.limit === "money" || !WIDE_SCOPES.includes(c.scope), "Agent, project, company and account limit money only")
  .refine(c => c.limit !== "money" || c.seenLimit !== null, "A money limit is known")
  .refine(c => c.newLimit === null || (c.limit === "money" && c.seenLimit !== null && c.newLimit > c.seenLimit), "Only a money limit is raised, and only above what the person saw");
export type ContinueCommand = z.infer<typeof ContinueCommandSchema>;
/** A person lets a paused run go on. `pauseId` names the pause they saw: a later pause, a limit or an end is not lifted by it. */
export const GoOnCommandSchema = z.object({ type: z.literal("go-on"), commandId: CommandId, runId: ContractId, pauseId: ContractId });
/** A person looked and says how an outside call with an unknown end went. This frees the run. */
export const ResolveCallCommandSchema = z.object({
  type: z.literal("resolve-call"),
  commandId: CommandId,
  runId: ContractId,
  callId: RandomId,
  /** happened: it is not done again. did-not-happen: it may be done again. */
  answer: z.enum(["happened", "did-not-happen"]),
});
export const WorkCommandSchema = z.discriminatedUnion("type", [ContinueCommandSchema, GoOnCommandSchema, ResolveCallCommandSchema]);
export type WorkCommand = z.infer<typeof WorkCommandSchema>;

/** LOCAL session → companion: work of this session stopped at a limit, or (`stop` null) the stop is over: it goes on or was ended, as its state says. */
export const WorkStopEventSchema = z.object({ type: z.literal("work-stop"), target: WorkTarget, stop: WorkStopSchema.nullable() });
/** The older part of a conversation is now given to the model as a summary. Nothing was deleted. */
export const WorkSummarisedEventSchema = z.object({
  type: z.literal("work-summarised"),
  target: WorkTarget,
  summarisedTurns: Positive,
  keptTurns: Count,
  summary: longText.nullable(),
  at: Instant,
});
export const WORK_ANSWERS = ["accepted", "not-newest", "too-early", "limit-changed", "no-room", "not-allowed", "refused"] as const;
/** The answer to a `continue`, `go-on` or `resolve-call`. */
export const WorkAnswerEventSchema = z.object({
  type: z.literal("work-answer"),
  commandId: CommandId,
  result: z.enum(WORK_ANSWERS),
  /** limit-changed only: the value now. The person is shown it and decides anew. */
  limitNow: Count.nullable(),
}).refine(a => (a.result === "limit-changed") === (a.limitNow !== null), "A changed limit, and only that, comes with its value");
export const WorkEventSchema = z.discriminatedUnion("type", [WorkStopEventSchema, WorkSummarisedEventSchema, WorkAnswerEventSchema]);
export type WorkEvent = z.infer<typeof WorkEventSchema>;

// Records every surface shows. Never a path, address, key or account name.
export const ProjectRecordSchema = z.object({
  id: ContractId,
  name: freeText(120),
  companyId: ContractId.nullable(),
  /** The computer that holds its files. null: none. */
  computerId: ComputerId.nullable(),
  archived: z.boolean(),
  updatedAt: Instant,
});
export type ProjectRecord = z.infer<typeof ProjectRecordSchema>;

export const SESSION_RECORD_KINDS = ["chat", "code", "run"] as const;
export const SESSION_RECORD_STATES = ["running", "waiting", "idle", "ended"] as const;
/** Work as the person sees it. Neither a relay session (one connection) nor the table `work_sessions` (the owner's grouping of runs). */
export const SessionRecordSchema = z.object({
  id: ContractId,
  kind: z.enum(SESSION_RECORD_KINDS),
  title: freeText(120).nullable(),
  projectId: ContractId.nullable(),
  agentId: ContractId.nullable(),
  /** Required for kind "run", null for the others. */
  runId: ContractId.nullable(),
  /** The computer that does the work. null: the server. */
  computerId: ComputerId.nullable(),
  /** `PROVIDER/model`, or null while none is chosen. */
  model: ModelName.nullable(),
  state: z.enum(SESSION_RECORD_STATES),
  stop: WorkStopSchema.nullable(),
  /** Set while a person lets the run rest, a new one for every pause. */
  pauseId: ContractId.nullable(),
  updatedAt: Instant,
}).refine(s => s.pauseId === null || (s.kind === "run" && s.state === "waiting" && s.stop === null), "Only a run rests, and not at a limit")
  .refine(s => s.stop === null || s.state !== "running", "Stopped work is not running")
  .refine(s => (s.kind === "run") === (s.runId !== null), "A run session, and only that, names its run");
export type SessionRecord = z.infer<typeof SessionRecordSchema>;

const AgentShape = PanelSnapshotEventSchema.shape.agents.element.shape;
export const AgentRecordSchema = z.object({
  id: ContractId,
  companyId: ContractId,
  name: freeText(80),
  role: freeText(80),
  managerId: ContractId.nullable(),
  model: ModelName.nullable(),
  effort: AgentShape.effort,
  status: AgentShape.status,
}).refine(a => a.managerId !== a.id, "An agent does not manage itself");
export type AgentRecord = z.infer<typeof AgentRecordSchema>;

export const CONNECTION_KINDS = ["model", "tool", "automation"] as const;
export const CONNECTION_STATES = ["pending", "ready", "expired", "error", "off"] as const;
export const CONNECTION_KEY_PLACES = ["server", "computer", "phone", "none"] as const;
/** `unknown` is handled like `paid`, never like `free`. */
export const CONNECTION_BILLING = ["free", "paid", "unknown"] as const;
export const ConnectionRecordSchema = z.object({
  id: ContractId,
  companyId: ContractId.nullable(),
  kind: z.enum(CONNECTION_KINDS),
  provider: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
  label: freeText(120).nullable(),
  state: z.enum(CONNECTION_STATES),
  /** Where its key lies. The key itself is in no message. */
  keyPlace: z.enum(CONNECTION_KEY_PLACES),
  billing: z.enum(CONNECTION_BILLING),
});
export type ConnectionRecord = z.infer<typeof ConnectionRecordSchema>;

export const COMPUTER_STATES = ["online", "offline", "unknown"] as const;
export const ComputerRecordSchema = z.object({
  id: ComputerId,
  name: freeText(80),
  surface: z.enum(SURFACES),
  state: z.enum(COMPUTER_STATES),
  /** The WORK_CONTRACT it said it knows. null: none, it is offered no run. */
  contract: Positive.nullable(),
  lastSeenAt: Instant.nullable(),
});
export type ComputerRecord = z.infer<typeof ComputerRecordSchema>;

// The computer that runs the work. `messageId` names one message: sent again after a lost answer, it is
// the same message with the same content. Everything after the claim names the claim it speaks for.
const message = { messageId: RandomId, runId: ContractId };
const claimed = { ...message, claimId: ContractId };
/** `sequence`: 1 for the first message after the claim, then one more for each, heartbeats apart. Taken only in this order. */
const ordered = { ...claimed, sequence: Positive };
const ofStep = { ...ordered, stepId: ContractId, attempt: Positive };

export const RunClaimSchema = z.object({
  type: z.literal("run-claim"),
  ...message,
  computerId: ComputerId,
  /** The WORK_CONTRACT this computer knows. */
  contract: Positive,
});
/** Renews the lease. Has no place in the order, so a waiting message never costs the lease. */
export const RunHeartbeatSchema = z.object({ type: z.literal("run-heartbeat"), ...claimed });

export const RUN_STEP_STATES = ["running", "waiting", "completed", "failed", "stopped", "unknown"] as const;
/** What may follow for one `stepId` and `attempt`; `none`: nothing was said yet. After an end the step goes on as the next attempt. */
export const RUN_STEP_NEXT = {
  none: ["running"],
  running: ["running", "waiting", "completed", "failed", "stopped", "unknown"],
  waiting: ["running", "failed", "stopped", "unknown"],
  completed: [],
  failed: [],
  stopped: [],
  unknown: ["completed", "failed"],
} as const;
export const RunStepSchema = z.object({
  type: z.literal("run-step"),
  ...ofStep,
  name: freeText(120),
  state: z.enum(RUN_STEP_STATES),
  /** Why the agent does this. Never empty. */
  reasoning: longText,
  summary: longText.nullable(),
  /** The newest point saved on this computer, from which this run can go on. null: none yet. */
  checkpointId: ContractId.nullable(),
  stop: WorkStopSchema.nullable(),
  at: Instant,
}).refine(s => (s.state === "stopped") === (s.stop !== null), "A stopped step, and only that, says which limit")
  .refine(s => s.stop === null || s.stop.kept.checkpointId === s.checkpointId, "One point to go on from");

export const RUN_CALL_KINDS = ["model", "tool"] as const;
export const RUN_CALL_STATES = ["started", "succeeded", "failed", "unknown"] as const;
/** What may follow for one `callId`. Who may begin with the end: work-contract.md, "Calls". */
export const RUN_CALL_NEXT = {
  none: ["started", "succeeded", "failed", "unknown"],
  started: ["succeeded", "failed", "unknown"],
  succeeded: [],
  failed: [],
  unknown: ["succeeded", "failed"],
  // What a person said with `resolve-call`. A late end may only agree with it.
  happened: ["succeeded"],
  "did-not-happen": ["failed"],
} as const;
/** One model or tool call, without its input and output: they stay on the computer. Each state is a message of its own. */
export const RunCallSchema = z.object({
  type: z.literal("run-call"),
  ...ofStep,
  callId: RandomId,
  kind: z.enum(RUN_CALL_KINDS),
  /** The tool, or `PROVIDER/model`. */
  name: CallName,
  state: z.enum(RUN_CALL_STATES),
  /** It changes something outside this computer's own work, so it is never repeated by itself. Never a model call. */
  outside: z.boolean(),
  /** Exactly this action, in the form of a card. Needed when it is `outside` or a card allowed it. */
  actionHash: ActionHash.nullable(),
  /** The most it can cost, in millionths of a US dollar. It counts as used until the call is settled. 0: free. null: not known. */
  maxMicros: Count.nullable(),
  /** The card whose yes allowed it. null: it needed none. */
  cardId: RandomId.nullable(),
  at: Instant,
}).refine(c => c.kind === "tool" || !c.outside, "A model call changes nothing outside")
  .refine(c => c.actionHash !== null || (!c.outside && c.cardId === null), "An action outside, or one a card allowed, is named");

/**
 * provider: from the usage the provider reported. worst-case: the call was cut, its highest possible cost.
 * no-charge: a local model. unknown: the price is not known, which is never the same as free.
 */
export const SPEND_BASES = ["provider", "worst-case", "no-charge", "unknown"] as const;
export const RunSettleSchema = z.object({
  type: z.literal("run-settle"),
  ...ofStep,
  /** The `callId` of its `run-call`. Booked once, whatever `messageId` brings it. */
  callId: RandomId,
  cardId: RandomId.nullable(),
  /** null: a tool call that used no model. It has no tokens either. */
  model: ModelName.nullable(),
  inputTokens: Count.nullable(),
  outputTokens: Count.nullable(),
  /** Millionths of a US dollar, rounded up. */
  costMicros: Count.nullable(),
  basis: z.enum(SPEND_BASES),
  at: Instant,
}).refine(s => (s.basis === "unknown") === (s.costMicros === null), "An unknown cost, and only that, is null")
  .refine(s => s.basis !== "no-charge" || s.costMicros === 0, "No charge means 0")
  .refine(s => s.model !== null || (s.inputTokens === null && s.outputTokens === null), "Without a model there are no tokens");

export const RUN_CARD_KINDS = ["action", "spend", "question"] as const;
/** A card for the person. Work that stopped at a limit needs none: `run-end` says it. The same `cardId` never opens a second one. */
export const RunCardSchema = z.object({
  type: z.literal("run-card"),
  ...ofStep,
  cardId: RandomId,
  kind: z.enum(RUN_CARD_KINDS),
  text: longText,
  /** The text leaves something out. Such a card can be refused from another device, but approved only at the computer. */
  hidden: z.boolean(),
  /** Exactly the action a yes allows, its amount included. action and spend need it, a question has none. */
  actionHash: ActionHash.nullable(),
  /** spend only. null there: the amount is not known, and the card says so. */
  amountMicros: Count.nullable(),
}).refine(c => (c.kind !== "question") === (c.actionHash !== null), "A card that allows an action, and only that, names it")
  .refine(c => c.kind === "spend" || c.amountMicros === null, "Only a spend card has an amount");
/**
 * What may follow for one card. Only an open card is decided and the first decision stands. A yes may still be used, or be
 * closed unused. `-here`: the person said it at the computer.
 */
export const RUN_CARD_NEXT = {
  open: ["approved", "rejected", "answered", "approved-here", "rejected-here", "answered-here", "not-needed", "withdrawn"],
  approved: ["used", "not-needed", "withdrawn"],
  "approved-here": ["used", "not-needed", "withdrawn"],
  rejected: [],
  "rejected-here": [],
  answered: [],
  "answered-here": [],
  used: [],
  "not-needed": [],
  withdrawn: [],
} as const;
/** The computer closes its card: with what the person said at this computer, or not-needed, the work took another way. */
export const RunCardCloseSchema = z.object({
  type: z.literal("run-card-close"),
  ...ordered,
  cardId: RandomId,
  reason: z.enum(["approved-here", "rejected-here", "answered-here", "not-needed"]),
});

export const RUN_END_OUTCOMES = ["completed", "failed", "cancelled", "stopped", "paused", "handed-back", "unknown"] as const;
/**
 * The computer is done with the claim. paused: the person lets it rest. handed-back: the run may be
 * offered again. unknown: an outside call may have happened; a person says how it went (`resolve-call`).
 */
export const RunEndSchema = z.object({
  type: z.literal("run-end"),
  ...ordered,
  outcome: z.enum(RUN_END_OUTCOMES),
  summary: longText.nullable(),
  checkpointId: ContractId.nullable(),
  stop: WorkStopSchema.nullable(),
  at: Instant,
}).refine(r => (r.outcome === "stopped") === (r.stop !== null), "A stopped run, and only that, says which limit")
  .refine(r => r.stop === null || r.stop.kept.checkpointId === r.checkpointId, "One point to go on from");

export const ComputerMessageSchema = z.discriminatedUnion("type", [
  RunClaimSchema, RunHeartbeatSchema, RunStepSchema, RunCallSchema, RunSettleSchema, RunCardSchema, RunCardCloseSchema, RunEndSchema,
]);
export type ComputerMessage = z.infer<typeof ComputerMessageSchema>;

/** Work this computer may claim. Only for display: what counts is the answer to the claim. */
export const RunOfferSchema = z.object({
  type: z.literal("run-offer"),
  runId: ContractId,
  companyId: ContractId,
  projectId: ContractId.nullable(),
  title: freeText(120),
  /** It goes on with begun work. */
  continues: z.boolean(),
});
const StepRef = z.object({ stepId: ContractId, attempt: Positive });
/** A money limit. `usedMicros` with every open call at its most; null: a price is not known, so nothing that costs fits. */
const MoneyLimit = z.object({ ...owned, limitMicros: Count, usedMicros: Count.nullable() }).refine(namesOwner, OWNER_RULE);
export const RunClaimedSchema = z.object({
  type: z.literal("run-claimed"),
  ...claimed,
  /** The lower of both WORK_CONTRACT numbers. Neither side sends this claim anything newer. */
  contract: Positive,
  /**
   * From the moment this claim was sent for the FIRST time. Sending it again does not start it anew. The time gone is the
   * larger one of the monotonic and the wall clock; after a sleep or a restart it is over until a heartbeat is answered.
   */
  leaseMs: Positive.max(MAX_LEASE_MS),
  /** The limit that leaves the least room now. null: no money limit. */
  budget: MoneyLimit.nullable(),
  /** Every other limit of the run and its steps, with what is used of it. */
  limits: z.array(z.object({ limit: z.enum(LIMIT_KINDS).exclude(["money"]), scope: z.enum(["step", "run"]), ownerId: ContractId, limitValue: Count, used: Count })).max(MAX_WORK_LIMITS),
  /** Binding, whatever the offer said. null: from the beginning. */
  goesOnFrom: z.object({
    /** Always a point on this computer. null: there is none. */
    checkpointId: ContractId.nullable(),
    /** Their results lie on this computer. */
    finishedSteps: z.array(StepRef).max(MAX_WORK_STEPS),
    /** Calls outside that happened in steps which are not finished. The same action in the same step is not done again. */
    doneCalls: z.array(z.object({ callId: RandomId, stepId: ContractId, actionHash: ActionHash })).max(MAX_WORK_CALLS),
  }).refine(g => g.checkpointId !== null || g.finishedSteps.length + g.doneCalls.length > 0, "Nothing to go on from is null").nullable(),
  /** Every open card and unused yes, then the newest no and answers of steps that are not finished. */
  cards: z.array(z.object({
    cardId: RandomId, stepId: ContractId, kind: z.enum(RUN_CARD_KINDS), text: longText, actionHash: ActionHash.nullable(),
    state: z.enum(["open", "approved", "approved-here", "rejected", "rejected-here", "answered", "answered-here"]),
  }).refine(c => (c.kind !== "question") === (c.actionHash !== null), "A card that allows an action, and only that, names it")
    .refine(c => !c.state.startsWith(c.kind === "question" ? "approved" : "answered"), "A question is answered, an action approved")).max(MAX_CLAIM_CARDS),
  /** What the run has to do, word for word: never redacted, never buffered for or sent to another device. */
  work: z.object({
    /** JSON text. */
    input: z.string().min(1).max(MAX_INPUT_LEN).nullable(),
    /** In their order. Steps with the same `group` may run side by side. */
    steps: z.array(z.object({
      /** `attempt`: the number its next attempt has. Lower ones are used up, also by a claim that was lost. */
      stepId: ContractId, attempt: Positive, name: freeText(120), group: Count, agentId: ContractId, task: z.string().max(MAX_INSTRUCTIONS_LEN),
    })).min(1).max(MAX_WORK_STEPS),
    agents: z.array(z.object({
      id: ContractId, name: freeText(80), role: freeText(80), instructions: z.string().max(MAX_INSTRUCTIONS_LEN),
      model: ModelName.nullable(), effort: AgentShape.effort, tools: z.array(CallName).max(MAX_WORK_TOOLS),
    })).min(1).max(MAX_WORK_AGENTS),
  }).refine(w => w.steps.every(s => w.agents.some(a => a.id === s.agentId)), "Every step has its agent"),
});
/** The message was taken. `duplicate`: it had been taken before. `leaseMs`: only the answer to a heartbeat, from its first sending. */
export const RunAckSchema = z.object({
  type: z.literal("run-ack"),
  ...claimed,
  duplicate: z.boolean(),
  leaseMs: Positive.max(MAX_LEASE_MS).nullable(),
});
/**
 * refused: also for a run or computer that does not exist or belongs to somebody else, without saying which.
 * taken: another computer of the same person holds it. other-computer: the point to go on from lies on another one.
 * unknown-call: a person first has to say how an outside call went. limit, paused: the run rests until a person answers
 * (`continue`, `go-on`). ended: it is over for good. stale-claim: the claim is over. stopped: a `run-stop` was sent, nothing
 * new starts. no-approval: the card does not allow this call, or not any more. no-room: the call could pass a money limit. out-of-order: an earlier message is missing. conflict: this id was taken with other content, or this
 * state cannot follow the last one (work-contract.md, "Once").
 */
export const RUN_REFUSALS = ["refused", "taken", "other-computer", "unknown-call", "limit", "paused", "ended", "stale-claim", "stopped", "no-approval", "no-room", "out-of-order", "conflict"] as const;
export const RunRefusedSchema = z.object({
  type: z.literal("run-refused"),
  ...message,
  reason: z.enum(RUN_REFUSALS),
  /** out-of-order only: the one the server waits for. */
  expectedSequence: Positive.nullable(),
  /** no-room only: the limit without room. The computer copies it into its stop, also when `budget` was null. */
  limit: MoneyLimit.nullable(),
}).refine(r => (r.reason === "out-of-order") === (r.expectedSequence !== null), "A gap, and only that, names the missing message")
  .refine(r => (r.reason === "no-room") === (r.limit !== null), "No room, and only that, names the limit");

export const CARD_DECISIONS = ["approved", "rejected", "answered", "withdrawn"] as const;
/** withdrawn: the card is closed without a usable decision: the run ended, or a yes was not used in time. */
export const RunDecisionSchema = z.object({
  type: z.literal("run-decision"),
  ...claimed,
  cardId: RandomId,
  decision: z.enum(CARD_DECISIONS),
  /** approved only: the hash of the card. The computer acts only when it equals the action in front of it. */
  actionHash: ActionHash.nullable(),
  /** The text of an answer, or what the person said with a no. Text that redaction would change is refused, never altered. */
  words: longText.refine(text => redact(text) === text, "Redaction would change these words").nullable(),
  /** The JSON text of the envelope the person's phone signed (@braavo/core, signed-approval.ts). null: the server's word alone. */
  signed: z.string().min(1).max(MAX_TEXT_LEN).nullable(),
  decidedAt: Instant,
}).refine(d => (d.decision === "approved") === (d.actionHash !== null), "A yes, and only that, names its action")
  .refine(d => d.decision !== "answered" || d.words !== null, "An answer has words")
  .refine(d => d.words === null || d.decision === "answered" || d.decision === "rejected", "Only an answer or a no has words")
  .refine(d => d.signed === null || d.decision === "approved" || d.decision === "rejected", "Only a yes or a no is signed");

/** Start nothing new, settle what was sent, then `run-end`: end as cancelled, pause as paused, hand-back as handed-back. */
export const RUN_STOP_MODES = ["end", "pause", "hand-back"] as const;
export const RunStopSchema = z.object({ type: z.literal("run-stop"), ...claimed, mode: z.enum(RUN_STOP_MODES) });

export const ServerMessageSchema = z.discriminatedUnion("type", [
  RunOfferSchema, RunClaimedSchema, RunAckSchema, RunRefusedSchema, RunDecisionSchema, RunStopSchema,
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

/**
 * The redaction rule for the messages above. Free text gets the full pass, a model name the narrower one. Ids, hashes and
 * call names are NOT redacted: nothing a person or a model wrote may be put into them. A card that lost a word, or
 * holds a character nobody sees, becomes `hidden`.
 */
export function redactWorkMessage<T extends ComputerMessage | ServerMessage | WorkEvent>(msg: T): T;
export function redactWorkMessage(msg: ComputerMessage | ServerMessage | WorkEvent): ComputerMessage | ServerMessage | WorkEvent {
  const text = (value: string | null) => (value === null ? null : redact(value));
  switch (msg.type) {
    case "run-step":
      return { ...msg, name: redact(msg.name), reasoning: redact(msg.reasoning), summary: text(msg.summary) };
    case "run-settle":
      return { ...msg, model: msg.model === null ? null : redactStructuredId(msg.model) };
    case "run-card": {
      const shown = redact(msg.text);
      return { ...msg, text: shown, hidden: msg.hidden || shown !== msg.text || INVISIBLE.test(msg.text) };
    }
    case "run-end":
    case "work-summarised":
      return { ...msg, summary: text(msg.summary) };
    case "run-offer":
      return { ...msg, title: redact(msg.title) };
    default:
      return msg;
  }
}
