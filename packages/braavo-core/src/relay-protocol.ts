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
