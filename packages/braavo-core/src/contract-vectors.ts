/**
 * Golden vectors for the relay/daemon contract (BRA-115, Rust plan phase 0).
 *
 * The zod schemas in `relay-protocol.ts` and `RUN_STATUSES` in `run-status.ts` are the single source.
 * `buildRelayVectors()` runs hand-written inputs through them and records the outcome; the result is
 * committed as `vectors/relay-contract.json`. Every consumer (platform API, this package, the CLI,
 * the desktop app, later mobile and the Rust crates) reads that file and must reproduce each case
 * with its own implementation. A case whose hand-written expectation disagrees with the schema
 * throws here, so the vectors cannot silently absorb a contract change.
 *
 * Regenerate: `UPDATE_VECTORS=1 pnpm --filter @braavo/core test` (reviewed diff = contract change).
 */
import { createHash } from "node:crypto";
import {
  ControlCommandSchema,
  SessionEventInputSchema,
  SessionRegistrationSchema,
  BASE_EVENT_TYPES,
  PANEL_SNAPSHOT,
  SESSION_STATES,
  SURFACES,
  MAX_ACTION_ID_LEN,
  MAX_ACTION_KIND_LEN,
  MAX_CWD_LEN,
  MAX_LABEL_LEN,
  MAX_OUTPUT_B64_LEN,
  MAX_SNAPSHOT_AGENTS,
  MAX_SNAPSHOT_ROUTINES,
  MAX_TEXT_LEN,
  deliverableTo,
  parseIncludedEventTypes,
  redact,
  redactControlCommand,
  redactSessionEventInput,
  redactStructuredId,
} from "./relay-protocol";
import { redactClient } from "./redact-client";
import { RUN_STATUSES } from "./run-status";

export const VECTOR_FORMAT = 1;

type Expect = "valid" | "invalid";
export interface ParseCase { name: string; input: unknown; expect: Expect; output?: unknown }
export interface RedactionCase { name: string; input: unknown; output: unknown }
export interface TextCase { name: string; input: string; output: string }
/** `server`: relay `redact()`; `client`: CLI/desktop send-side `redactClient()` (stricter base64-aware opaque run). */
export interface RedactProfileCase { name: string; input: string; server: string; client: string }
export interface IncludeCase { name: string; input: unknown; output: string[] }
export interface DeliverCase { name: string; eventType: string; included: string[]; output: boolean }

const x = (ch: string, n: number) => ch.repeat(n);
const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
// Fabricated, obviously fake secret-shaped strings (never real credentials).
const FAKE_SK = "sk-FAKEVECTOR1234567890";
const FAKE_BEARER = "Bearer fakevector.token-value_123";
const FAKE_OPAQUE = x("a", 40); // >= 32 opaque chars
const UUID = "3f2b8a40-5c1d-4e6f-9a7b-0d1e2f3a4b5c"; // 36 chars, structured id

function parseCase(schema: { safeParse(v: unknown): { success: boolean; data?: unknown } }, name: string, input: unknown, expect: Expect): ParseCase {
  const r = schema.safeParse(input);
  if (r.success !== (expect === "valid")) {
    throw new Error(`vector "${name}": expected ${expect} but schema said ${r.success ? "valid" : "invalid"}`);
  }
  return expect === "valid" ? { name, input, expect, output: JSON.parse(JSON.stringify(r.data)) } : { name, input, expect };
}

const snapshot = (over: Record<string, unknown> = {}) => ({
  type: "panel-snapshot",
  company: { name: "Acme Co" },
  agents: [{ id: "agent_1", name: "Ada", role: "Engineer", managerId: null, model: "ANTHROPIC/claude-fable-5-2", effort: "high", status: "idle", runsThisMonth: 3 }],
  routines: [{ id: "routine_1", name: "Daily digest", agentId: "agent_1", nextFireAt: "2026-12-02T07:00:00Z", lastOutcome: "ok" }],
  month: { inputTokens: 1000, outputTokens: 500 },
  ...over,
});

export function buildRelayVectors() {
  const registration: ParseCase[] = [
    parseCase(SessionRegistrationSchema, "desktop minimal", { surface: "desktop" }, "valid"),
    parseCase(SessionRegistrationSchema, "cli with label and cwd", { surface: "cli", label: "laptop", cwd: "/Users/x/project" }, "valid"),
    parseCase(SessionRegistrationSchema, "label and cwd are trimmed", { surface: "cli", label: "  laptop  ", cwd: "  /tmp/p  " }, "valid"),
    parseCase(SessionRegistrationSchema, "label at max length", { surface: "desktop", label: x("l", MAX_LABEL_LEN) }, "valid"),
    parseCase(SessionRegistrationSchema, "cwd at max length", { surface: "desktop", cwd: x("c", MAX_CWD_LEN) }, "valid"),
    parseCase(SessionRegistrationSchema, "surface web is NOT a local session surface", { surface: "web" }, "invalid"),
    parseCase(SessionRegistrationSchema, "unknown surface", { surface: "tablet" }, "invalid"),
    parseCase(SessionRegistrationSchema, "missing surface", {}, "invalid"),
    parseCase(SessionRegistrationSchema, "blank label", { surface: "cli", label: "   " }, "invalid"),
    parseCase(SessionRegistrationSchema, "label over max", { surface: "cli", label: x("l", MAX_LABEL_LEN + 1) }, "invalid"),
    parseCase(SessionRegistrationSchema, "cwd over max", { surface: "cli", cwd: x("c", MAX_CWD_LEN + 1) }, "invalid"),
  ];

  const sessionEvents: ParseCase[] = [
    parseCase(SessionEventInputSchema, "approval-request", { type: "approval-request", actionId: UUID, kind: "shell.exec", dialogText: "Run `ls`?" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request fields are trimmed", { type: "approval-request", actionId: ` ${UUID} `, kind: " shell.exec ", dialogText: "  Run?  " }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request actionId at max", { type: "approval-request", actionId: x("i", MAX_ACTION_ID_LEN), kind: "k", dialogText: "d" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request kind at max", { type: "approval-request", actionId: "a", kind: x("k", MAX_ACTION_KIND_LEN), dialogText: "d" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request dialogText at max", { type: "approval-request", actionId: "a", kind: "k", dialogText: x("d", MAX_TEXT_LEN) }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request missing dialogText", { type: "approval-request", actionId: "a", kind: "k" }, "invalid"),
    parseCase(SessionEventInputSchema, "approval-request actionId over max", { type: "approval-request", actionId: x("i", MAX_ACTION_ID_LEN + 1), kind: "k", dialogText: "d" }, "invalid"),
    parseCase(SessionEventInputSchema, "approval-request kind over max", { type: "approval-request", actionId: "a", kind: x("k", MAX_ACTION_KIND_LEN + 1), dialogText: "d" }, "invalid"),
    parseCase(SessionEventInputSchema, "approval-request dialogText over max", { type: "approval-request", actionId: "a", kind: "k", dialogText: x("d", MAX_TEXT_LEN + 1) }, "invalid"),
    parseCase(SessionEventInputSchema, "approval-request blank actionId", { type: "approval-request", actionId: "  ", kind: "k", dialogText: "d" }, "invalid"),
    parseCase(SessionEventInputSchema, "agent-turn", { type: "agent-turn", summary: "Fixed the bug." }, "valid"),
    parseCase(SessionEventInputSchema, "agent-turn blank summary", { type: "agent-turn", summary: "" }, "invalid"),
    parseCase(SessionEventInputSchema, "agent-turn summary over max", { type: "agent-turn", summary: x("s", MAX_TEXT_LEN + 1) }, "invalid"),
    parseCase(SessionEventInputSchema, "output", { type: "output", textB64: b64("hello\n") }, "valid"),
    parseCase(SessionEventInputSchema, "output empty", { type: "output", textB64: "" }, "invalid"),
    parseCase(SessionEventInputSchema, "output wrong field name", { type: "output", text: "hello" }, "invalid"),
    parseCase(SessionEventInputSchema, "audit", { type: "audit", summary: "shell.exec approved" }, "valid"),
    parseCase(SessionEventInputSchema, "audit blank summary", { type: "audit", summary: " " }, "invalid"),
    ...SESSION_STATES.map(state => parseCase(SessionEventInputSchema, `status ${state}`, { type: "status", state }, "valid")),
    parseCase(SessionEventInputSchema, "status unknown state", { type: "status", state: "paused" }, "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot", snapshot(), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot nullable fields", snapshot({
      agents: [{ id: "a", name: "N", role: "R", managerId: "boss", model: null, effort: null, status: "waiting", runsThisMonth: 0 }],
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: null, lastOutcome: null }],
    }), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot bad effort", snapshot({
      agents: [{ id: "a", name: "N", role: "R", managerId: null, model: null, effort: "ultra", status: "idle", runsThisMonth: 0 }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot bad agent status", snapshot({
      agents: [{ id: "a", name: "N", role: "R", managerId: null, model: null, effort: null, status: "sleeping", runsThisMonth: 0 }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot negative tokens", snapshot({ month: { inputTokens: -1, outputTokens: 0 } }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot bad datetime", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "tomorrow", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "unknown event type", { type: "typing" }, "invalid"),
    parseCase(SessionEventInputSchema, "missing type", { summary: "x" }, "invalid"),
  ];

  const commands: ParseCase[] = [
    parseCase(ControlCommandSchema, "steer", { type: "steer", message: "use tabs" }, "valid"),
    parseCase(ControlCommandSchema, "steer message is trimmed", { type: "steer", message: "  go  " }, "valid"),
    parseCase(ControlCommandSchema, "steer blank", { type: "steer", message: " " }, "invalid"),
    parseCase(ControlCommandSchema, "steer over max", { type: "steer", message: x("m", MAX_TEXT_LEN + 1) }, "invalid"),
    parseCase(ControlCommandSchema, "approve", { type: "approve", actionId: UUID }, "valid"),
    parseCase(ControlCommandSchema, "approve missing actionId", { type: "approve" }, "invalid"),
    parseCase(ControlCommandSchema, "reject", { type: "reject", actionId: UUID }, "valid"),
    parseCase(ControlCommandSchema, "reject actionId over max", { type: "reject", actionId: x("i", MAX_ACTION_ID_LEN + 1) }, "invalid"),
    parseCase(ControlCommandSchema, "kill", { type: "kill" }, "valid"),
    parseCase(ControlCommandSchema, "unknown command", { type: "restart" }, "invalid"),
  ];

  const redactText: RedactProfileCase[] = [
    ["plain text is untouched", "nothing secret here"],
    ["sk- provider key", `key ${FAKE_SK} end`],
    ["Bearer token (case-insensitive)", `Authorization: ${FAKE_BEARER}`],
    ["bearer lowercase", "authorization: bearer fakevector.token-value_123"],
    ["long opaque token", `token=${FAKE_OPAQUE} done`],
    ["31 char run is below the opaque threshold", x("b", 31)],
    ["32 char run is redacted", x("b", 32)],
    ["several secrets in one string", `${FAKE_SK} ${FAKE_BEARER} ${FAKE_OPAQUE}`],
    ["unicode text is preserved", "Türkçe ığüşöç — 日本語"],
    // The two profiles legitimately differ below: the client also folds `+ / =` into an opaque run.
    ["PROFILES DIFFER: standard base64 secret (client redacts, server lets the short segments through)", "key=Zm9vYmFy+Zm9vYmFy/Zm9vYmFyZm9vYmFyZm9vYmFy== end"],
    ["PROFILES DIFFER: 40-char run between slashes", `/${x("c", 40)}/`],
    ["PROFILES DIFFER: long path without spaces (client redacts, server keeps it readable)", "cwd=/Users/example/Developer/project-name/src/index.ts"],
  ].map(([name, input]) => ({ name, input, server: redact(input), client: redactClient(input) }));

  const redactStructured: TextCase[] = [
    ["uuid survives (36 chars)", UUID],
    ["32+ hex id survives", x("f", 40)],
    ["sk- is still redacted", FAKE_SK],
    ["Bearer is still redacted", "Bearer aaaaaaaaaaaaaaaaaaaaaaaa"],
  ].map(([name, input]) => ({ name, input, output: redactStructuredId(input) }));

  const redactEvents: RedactionCase[] = ([
    ["approval-request: id/kind keep shape, dialogText redacted", { type: "approval-request", actionId: UUID, kind: "shell.exec", dialogText: `export KEY=${FAKE_SK} && run` }],
    ["approval-request: sk- inside actionId is redacted", { type: "approval-request", actionId: FAKE_SK, kind: "shell.exec", dialogText: "Run?" }],
    ["agent-turn", { type: "agent-turn", summary: `used ${FAKE_BEARER}` }],
    ["audit", { type: "audit", summary: `wrote ${FAKE_OPAQUE}` }],
    ["status passes through", { type: "status", state: "running" }],
    ["output is decoded, redacted, re-encoded", { type: "output", textB64: b64(`line1\n${FAKE_SK}\n`) }],
    ["output with non-ASCII text", { type: "output", textB64: b64("çalışıyor ✓\n") }],
    ["panel-snapshot: names redacted, ids structured", snapshot({
      company: { name: `Acme ${FAKE_SK}` },
      agents: [{ id: UUID, name: FAKE_OPAQUE, role: "R", managerId: UUID, model: `P/${FAKE_SK}`, effort: null, status: "idle", runsThisMonth: 1 }],
      routines: [{ id: UUID, name: "daily", agentId: UUID, nextFireAt: null, lastOutcome: null }],
    })],
  ] as [string, unknown][]).map(([name, input]) => {
    const parsed = SessionEventInputSchema.parse(input);
    return { name, input, output: JSON.parse(JSON.stringify(redactSessionEventInput(parsed))) };
  });

  const redactCommands: RedactionCase[] = ([
    ["steer message redacted", { type: "steer", message: `try ${FAKE_SK}` }],
    ["approve actionId keeps uuid", { type: "approve", actionId: UUID }],
    ["reject actionId redacts sk-", { type: "reject", actionId: FAKE_SK }],
    ["kill passes through", { type: "kill" }],
  ] as [string, unknown][]).map(([name, input]) => ({
    name, input, output: JSON.parse(JSON.stringify(redactControlCommand(ControlCommandSchema.parse(input)))),
  }));

  const includedTypes: IncludeCase[] = ([
    ["panel-snapshot opt-in", PANEL_SNAPSHOT],
    ["comma list with spaces and unknown", " panel-snapshot , bogus "],
    ["only unknown", "bogus"],
    ["empty", ""],
    ["non-string input", 42],
    ["undefined input", undefined],
  ] as [string, unknown][]).map(([name, input]) => ({ name, input: input === undefined ? null : input, output: [...parseIncludedEventTypes(input)].sort() }));

  const deliverable: DeliverCase[] = [
    ...BASE_EVENT_TYPES.map(t => ({ name: `${t} reaches every companion`, eventType: t, included: [] as string[], output: deliverableTo({ type: t }, new Set()) })),
    { name: "panel-snapshot withheld without opt-in", eventType: PANEL_SNAPSHOT, included: [], output: deliverableTo({ type: PANEL_SNAPSHOT }, new Set()) },
    { name: "panel-snapshot delivered with opt-in", eventType: PANEL_SNAPSHOT, included: [PANEL_SNAPSHOT], output: deliverableTo({ type: PANEL_SNAPSHOT }, new Set([PANEL_SNAPSHOT])) },
    { name: "unknown type withheld", eventType: "typing", included: [], output: deliverableTo({ type: "typing" }, new Set()) },
  ];

  const body = {
    constants: {
      surfaces: [...SURFACES],
      sessionStates: [...SESSION_STATES],
      baseEventTypes: [...BASE_EVENT_TYPES],
      panelSnapshot: PANEL_SNAPSHOT,
      commandTypes: ["steer", "approve", "reject", "kill"],
      runStatuses: [...RUN_STATUSES],
      limits: {
        maxTextLen: MAX_TEXT_LEN,
        maxOutputB64Len: MAX_OUTPUT_B64_LEN,
        maxActionIdLen: MAX_ACTION_ID_LEN,
        maxActionKindLen: MAX_ACTION_KIND_LEN,
        maxLabelLen: MAX_LABEL_LEN,
        maxCwdLen: MAX_CWD_LEN,
        maxSnapshotAgents: MAX_SNAPSHOT_AGENTS,
        maxSnapshotRoutines: MAX_SNAPSHOT_ROUTINES,
      },
      redactionMarker: "«redacted»",
    },
    registration,
    sessionEvents,
    commands,
    redactText,
    redactStructured,
    redactEvents,
    redactCommands,
    includedTypes,
    deliverable,
    // Daemon relay-session lifecycle (BRA-095). Consumers implement this as a pure decision:
    // given the persisted session id and what the server last said about it, what happens next?
    // `response`: "ok" (session answers) | "404" (unknown/expired: server restart or eviction) |
    // "auth" (401/403 after the transparent refresh) | "transient" (408/429/5xx/network).
    // `action`: "register" (mint a new session and persist its id) | "reuse" (keep the stored id,
    // never register) | "retry" (keep the stored id, back off, ask again; never register).
    daemonSession: [
      { name: "nothing stored: register", stored: null, response: null, action: "register" },
      { name: "stored session answers: reuse it, no new registration", stored: "sess_a", response: "ok", action: "reuse" },
      { name: "stored session is gone (404): register once and persist the new id", stored: "sess_a", response: "404", action: "register" },
      { name: "auth failure keeps the stored session (not a session problem)", stored: "sess_a", response: "auth", action: "retry" },
      { name: "transient failure keeps the stored session and backs off", stored: "sess_a", response: "transient", action: "retry" },
      { name: "nothing stored and the server is down: still register (the attempt itself retries with backoff)", stored: null, response: "transient", action: "register" },
    ],
  };
  const digest = createHash("sha256").update(JSON.stringify(body)).digest("hex");
  return { format: VECTOR_FORMAT, digest, ...body };
}

export type RelayVectors = ReturnType<typeof buildRelayVectors>;
