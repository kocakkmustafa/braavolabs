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
const ContractId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const ComputerId = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const ActionHash = z.string().regex(/^[0-9a-f]{64}$/);
const Count = z.number().int().min(0);
const Positive = z.number().int().min(1);
const Instant = z.string().datetime();
const ModelName = shortText(200);
const longText = shortText(MAX_TEXT_LEN);
export const MAX_LEASE_MS = 600_000;

// Limit reached: a reason BESIDE the state of a run, step or chat. The status lists do not change.
export const LIMIT_REACHED = "limit-reached";
/** Units of `limitValue` and `used`: turns = turns, time = milliseconds, money = millionths of a US dollar, output and context = tokens. */
export const LIMIT_KINDS = ["turns", "time", "money", "output", "context"] as const;
/** Whose limit it was: of this step, run or chat, or the wider one of its agent or company. */
export const LIMIT_SCOPES = ["step", "run", "chat", "agent", "company"] as const;
export const WorkStopSchema = z.object({
  reason: z.literal(LIMIT_REACHED),
  limit: z.enum(LIMIT_KINDS),
  scope: z.enum(LIMIT_SCOPES),
  limitValue: Count.nullable(),
  /** May be below `limitValue`: a call that could pass the limit is not started. */
  used: Count.nullable(),
  kept: z.object({
    /** Where the work goes on. null: nothing to go on from, it can only be started anew. */
    checkpointId: ContractId.nullable(),
    finishedSteps: Count,
    finishedTurns: Count,
    /** The answer was cut and the part that came is stored. */
    partialAnswer: z.boolean(),
  }),
  stoppedAt: Instant,
});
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

const WorkTarget = z.object({ kind: z.enum(["run", "step", "chat"]), id: ContractId });
/** LOCAL session → companion: work of this session stopped at a limit, or (`stop` null) goes on again. */
export const WORK_STOP = "work-stop";
export const WorkStopEventSchema = z.object({ type: z.literal(WORK_STOP), target: WorkTarget, stop: WorkStopSchema.nullable() });

/** A person's word to go on from a checkpoint. Only a money limit takes a new value, and only from here. */
export const CONTINUE = "continue";
export const ContinueCommandSchema = z.object({
  type: z.literal(CONTINUE),
  commandId: CommandId,
  target: WorkTarget,
  checkpointId: ContractId,
  limit: z.enum(LIMIT_KINDS),
  /** money: the new total in millionths of a US dollar, as the person saw it. Every other limit: null, the same allowance again. */
  newLimit: Positive.nullable(),
}).refine(c => (c.limit === "money") === (c.newLimit !== null), "A money limit, and only that, needs its new value");
export type ContinueCommand = z.infer<typeof ContinueCommandSchema>;

// Records every surface shows. Never a path, address, key or account name.
export const WorkProjectSchema = z.object({
  id: ContractId,
  name: shortText(120),
  companyId: ContractId.nullable(),
  /** The computer that holds its files. null: none. */
  computerId: ComputerId.nullable(),
  archived: z.boolean(),
  updatedAt: Instant,
});
export type WorkProject = z.infer<typeof WorkProjectSchema>;

export const WORK_SESSION_KINDS = ["chat", "code", "run"] as const;
export const WORK_SESSION_STATES = ["running", "waiting", "idle", "ended"] as const;
export const WorkSessionSchema = z.object({
  /** Not the id of a relay session: that one names a connection and changes with it. */
  id: ContractId,
  kind: z.enum(WORK_SESSION_KINDS),
  title: shortText(120).nullable(),
  projectId: ContractId.nullable(),
  agentId: ContractId.nullable(),
  /** Required for kind "run", null for the others. */
  runId: ContractId.nullable(),
  /** The computer that does the work. null: the server. */
  computerId: ComputerId.nullable(),
  /** `PROVIDER/model`, or null while none is chosen. */
  model: ModelName.nullable(),
  state: z.enum(WORK_SESSION_STATES),
  stop: WorkStopSchema.nullable(),
  updatedAt: Instant,
}).refine(s => s.stop === null || s.state !== "running", "Stopped work is not running")
  .refine(s => (s.kind === "run") === (s.runId !== null), "A run session, and only that, names its run");
export type WorkSession = z.infer<typeof WorkSessionSchema>;

const AgentShape = PanelSnapshotEventSchema.shape.agents.element.shape;
export const WorkAgentSchema = z.object({
  id: ContractId,
  companyId: ContractId,
  name: AgentShape.name,
  role: AgentShape.role,
  managerId: ContractId.nullable(),
  model: ModelName.nullable(),
  effort: AgentShape.effort,
  status: AgentShape.status,
}).refine(a => a.managerId !== a.id, "An agent does not manage itself");
export type WorkAgent = z.infer<typeof WorkAgentSchema>;

export const CONNECTION_KINDS = ["model", "tool", "automation"] as const;
export const CONNECTION_STATES = ["pending", "ready", "expired", "error", "off"] as const;
export const CONNECTION_KEY_PLACES = ["server", "computer", "phone", "none"] as const;
/** `unknown` is handled like `paid`, never like `free`. */
export const CONNECTION_BILLING = ["free", "paid", "unknown"] as const;
export const WorkConnectionSchema = z.object({
  id: ContractId,
  companyId: ContractId.nullable(),
  kind: z.enum(CONNECTION_KINDS),
  provider: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/),
  label: shortText(120).nullable(),
  state: z.enum(CONNECTION_STATES),
  /** Where its key lies. The key itself is in no message. */
  keyPlace: z.enum(CONNECTION_KEY_PLACES),
  billing: z.enum(CONNECTION_BILLING),
});
export type WorkConnection = z.infer<typeof WorkConnectionSchema>;

export const COMPUTER_STATES = ["online", "offline", "unknown"] as const;
export const WorkComputerSchema = z.object({
  id: ComputerId,
  name: shortText(80),
  surface: z.enum(SURFACES),
  state: z.enum(COMPUTER_STATES),
  lastSeenAt: Instant.nullable(),
});
export type WorkComputer = z.infer<typeof WorkComputerSchema>;

// The computer that runs the work. `messageId` names one message: sent again after a lost answer, it is
// the same message with the same content. Everything after the claim names the claim it speaks for.
const message = { messageId: CommandId, runId: ContractId };
const claimed = { ...message, claimId: ContractId };
const ofStep = { ...claimed, stepId: ContractId, attempt: Positive };

export const RunClaimSchema = z.object({ type: z.literal("run-claim"), ...message, computerId: ComputerId });
/** Renews the lease. `sequence` rises by one with every new heartbeat of a claim. */
export const RunHeartbeatSchema = z.object({ type: z.literal("run-heartbeat"), ...claimed, sequence: Positive });

export const RUN_STEP_STATES = ["running", "waiting", "completed", "failed", "stopped", "unknown"] as const;
export const RunStepSchema = z.object({
  type: z.literal("run-step"),
  ...ofStep,
  name: shortText(120),
  state: z.enum(RUN_STEP_STATES),
  /** Why the agent does this. Never empty. */
  reasoning: longText,
  summary: longText.nullable(),
  stop: WorkStopSchema.nullable(),
  at: Instant,
}).refine(s => (s.state === "stopped") === (s.stop !== null), "A stopped step, and only that, says which limit");

export const RUN_TOOL_STATES = ["started", "succeeded", "failed", "unknown"] as const;
/** One tool call, without its input and output: they stay on the computer. Its states come as separate messages with one `callId`. */
export const RunToolSchema = z.object({
  type: z.literal("run-tool"),
  ...ofStep,
  callId: ContractId,
  tool: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,119}$/),
  state: z.enum(RUN_TOOL_STATES),
  at: Instant,
});

/**
 * provider: from the usage the provider reported. worst-case: the call was cut, its highest possible cost.
 * no-charge: a local model. unknown: the price is not known, which is never the same as free.
 */
export const SPEND_BASES = ["provider", "worst-case", "no-charge", "unknown"] as const;
export const RunSettleSchema = z.object({
  type: z.literal("run-settle"),
  ...ofStep,
  /** One paid call. Booked once, whatever `messageId` brings it. A tool call keeps the `callId` of its `run-tool`. */
  callId: ContractId,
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
  cardId: ContractId,
  kind: z.enum(RUN_CARD_KINDS),
  text: longText,
  /** SHA-256 of exactly the action a yes allows. action and spend need it, a question has none. */
  actionHash: ActionHash.nullable(),
  /** spend only. null there: the amount is not known, and the card says so. */
  amountMicros: Count.nullable(),
}).refine(c => (c.kind !== "question") === (c.actionHash !== null), "A card that allows an action, and only that, names it")
  .refine(c => c.kind === "spend" || c.amountMicros === null, "Only a spend card has an amount");

export const RUN_END_OUTCOMES = ["completed", "failed", "cancelled", "stopped", "handed-back", "unknown"] as const;
/**
 * The computer is done with the claim. handed-back: nothing outside was begun that is not reported, the run may be
 * offered again. unknown: an outside action may have happened; the run is not offered again by itself.
 */
export const RunEndSchema = z.object({
  type: z.literal("run-end"),
  ...claimed,
  outcome: z.enum(RUN_END_OUTCOMES),
  summary: longText.nullable(),
  stop: WorkStopSchema.nullable(),
  at: Instant,
}).refine(r => (r.outcome === "stopped") === (r.stop !== null), "A stopped run, and only that, says which limit");

export const ComputerMessageSchema = z.discriminatedUnion("type", [
  RunClaimSchema, RunHeartbeatSchema, RunStepSchema, RunToolSchema, RunSettleSchema, RunCardSchema, RunEndSchema,
]);
export type ComputerMessage = z.infer<typeof ComputerMessageSchema>;

/** Work this computer may claim. `checkpointId` set: it goes on from there, finished work is not done again. */
export const RunOfferSchema = z.object({
  type: z.literal("run-offer"),
  runId: ContractId,
  companyId: ContractId,
  projectId: ContractId.nullable(),
  title: shortText(120),
  checkpointId: ContractId.nullable(),
});
export const RunClaimedSchema = z.object({
  type: z.literal("run-claimed"),
  ...claimed,
  /** From the moment this claim was sent for the FIRST time, on the computer's own monotonic clock. Sending it again does not start it anew. */
  leaseMs: z.number().int().min(1).max(MAX_LEASE_MS),
  /** What may still be spent, in millionths of a US dollar. null: the person set no limit. */
  budgetMicros: Count.nullable(),
});
/** The message was taken. `duplicate`: it had been taken before. `leaseMs`: only the answer to a heartbeat, from its first sending. */
export const RunAckSchema = z.object({
  type: z.literal("run-ack"),
  ...claimed,
  duplicate: z.boolean(),
  leaseMs: z.number().int().min(1).max(MAX_LEASE_MS).nullable(),
});
/**
 * refused: also for a run or computer that does not exist or belongs to somebody else, without saying which.
 * taken: another computer of the same person holds it. stale-claim: the claim ended. stopped: the person stopped the run.
 * conflict: this `messageId` was taken with other content, this `callId` was booked with other content, this `cardId` opened another
 * card, or a `run-tool` names a state that cannot follow the last one of its `callId` (work-contract.md, "Tools").
 */
export const RUN_REFUSALS = ["refused", "taken", "stale-claim", "stopped", "conflict"] as const;
export const RunRefusedSchema = z.object({ type: z.literal("run-refused"), ...message, reason: z.enum(RUN_REFUSALS) });
export const CARD_DECISIONS = ["approved", "rejected", "answered", "withdrawn"] as const;
/** withdrawn: nobody decided and the card is closed, for example because the run was stopped. */
export const RunDecisionSchema = z.object({
  type: z.literal("run-decision"),
  ...claimed,
  cardId: ContractId,
  decision: z.enum(CARD_DECISIONS),
  /** approved only: the hash of the card. The computer acts only when it equals the action in front of it. */
  actionHash: ActionHash.nullable(),
  /** answered only. */
  answer: longText.nullable(),
  decidedAt: Instant,
}).refine(d => (d.decision === "approved") === (d.actionHash !== null), "A yes, and only that, names its action")
  .refine(d => (d.decision === "answered") === (d.answer !== null), "An answer, and only that, has text");
/** The person stopped the run: start nothing new, settle what was sent, then `run-end`. */
export const RunStopSchema = z.object({ type: z.literal("run-stop"), ...claimed });

export const ServerMessageSchema = z.discriminatedUnion("type", [
  RunOfferSchema, RunClaimedSchema, RunAckSchema, RunRefusedSchema, RunDecisionSchema, RunStopSchema,
]);
export type ServerMessage = z.infer<typeof ServerMessageSchema>;

/**
 * The redaction rule for the messages above. Free text gets the full pass. Ids, hashes, tool and model
 * names reach the other side exactly as sent: their patterns allow no free text, a model name gets the narrower pass.
 */
export function redactWorkMessage<T extends ComputerMessage | ServerMessage>(msg: T): T;
export function redactWorkMessage(msg: ComputerMessage | ServerMessage): ComputerMessage | ServerMessage {
  const text = (value: string | null) => (value === null ? null : redact(value));
  switch (msg.type) {
    case "run-step":
      return { ...msg, name: redact(msg.name), reasoning: redact(msg.reasoning), summary: text(msg.summary) };
    case "run-settle":
      return { ...msg, model: msg.model === null ? null : redactStructuredId(msg.model) };
    case "run-card":
      return { ...msg, text: redact(msg.text) };
    case "run-end":
      return { ...msg, summary: text(msg.summary) };
    case "run-offer":
      return { ...msg, title: redact(msg.title) };
    case "run-decision":
      return { ...msg, answer: text(msg.answer) };
    default:
      return msg;
  }
}
