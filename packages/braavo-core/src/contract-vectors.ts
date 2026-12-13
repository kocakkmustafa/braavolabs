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

const json = (v: unknown) => JSON.parse(JSON.stringify(v));

/** Throws when a hand-written expectation disagrees with what the schema/function really does. */
export function expectSame(name: string, got: unknown, want: unknown): void {
  if (JSON.stringify(json(got)) !== JSON.stringify(json(want))) {
    throw new Error(`vector "${name}": hand-written expectation ${JSON.stringify(want)} but implementation gave ${JSON.stringify(got)}`);
  }
}

export function parseCase(schema: { safeParse(v: unknown): { success: boolean; data?: unknown } }, name: string, input: unknown, expect: Expect, want?: unknown): ParseCase {
  const r = schema.safeParse(input);
  if (r.success !== (expect === "valid")) {
    throw new Error(`vector "${name}": expected ${expect} but schema said ${r.success ? "valid" : "invalid"}`);
  }
  if (expect === "invalid") return { name, input, expect };
  if (want !== undefined) expectSame(name, r.data, want);
  return { name, input, expect, output: json(r.data) };
}

const agent = (i: number) => ({ id: `agent_${i}`, name: `Agent ${i}`, role: "Engineer", managerId: null, model: null, effort: null, status: "idle", runsThisMonth: 0 });
const manyAgents = (n: number) => Array.from({ length: n }, (_, i) => agent(i));
const manyRoutines = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `routine_${i}`, name: `Routine ${i}`, agentId: "agent_0", nextFireAt: null, lastOutcome: null }));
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
    // Lengths count Unicode code points (zod 4), not UTF-16 units and not bytes.
    parseCase(SessionRegistrationSchema, "label of 199 chars + one emoji = 200 code points (201 UTF-16 units): valid", { surface: "cli", label: `${x("l", 199)}😀` }, "valid"),
    parseCase(SessionRegistrationSchema, "label of 200 chars + one emoji = 201 code points: invalid", { surface: "cli", label: `${x("l", 200)}😀` }, "invalid"),
    parseCase(SessionRegistrationSchema, "label of 100 emoji + 100 chars = 200 code points (300 UTF-16 units, 500 bytes): valid", { surface: "cli", label: `${x("😀", 100)}${x("l", 100)}` }, "valid"),
    // `trim` strips the JS whitespace set (incl. NBSP, BOM, U+2028) but not U+200B.
    parseCase(SessionRegistrationSchema, "NBSP is trimmed", { surface: "cli", label: "\u00a0laptop\u00a0" }, "valid", { surface: "cli", label: "laptop" }),
    parseCase(SessionRegistrationSchema, "BOM is trimmed", { surface: "cli", label: "\ufefflaptop" }, "valid", { surface: "cli", label: "laptop" }),
    parseCase(SessionRegistrationSchema, "U+2028 is trimmed", { surface: "cli", label: "\u2028laptop\u2028" }, "valid", { surface: "cli", label: "laptop" }),
    parseCase(SessionRegistrationSchema, "zero-width space is NOT trimmed", { surface: "cli", label: "\u200blaptop" }, "valid", { surface: "cli", label: "\u200blaptop" }),
    parseCase(SessionRegistrationSchema, "null label is invalid (absent is valid)", { surface: "cli", label: null }, "invalid"),
    parseCase(SessionRegistrationSchema, "unknown fields are stripped", { surface: "cli", extra: 1 }, "valid", { surface: "cli" }),
    parseCase(SessionRegistrationSchema, "label over max", { surface: "cli", label: x("l", MAX_LABEL_LEN + 1) }, "invalid"),
    parseCase(SessionRegistrationSchema, "cwd over max", { surface: "cli", cwd: x("c", MAX_CWD_LEN + 1) }, "invalid"),
  ];

  const sessionEvents: ParseCase[] = [
    parseCase(SessionEventInputSchema, "approval-request", { type: "approval-request", actionId: UUID, kind: "shell.exec", dialogText: "Run `ls`?" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request fields are trimmed", { type: "approval-request", actionId: ` ${UUID} `, kind: " shell.exec ", dialogText: "  Run?  " }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request actionId at max", { type: "approval-request", actionId: x("i", MAX_ACTION_ID_LEN), kind: "k", dialogText: "d" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request kind at max", { type: "approval-request", actionId: "a", kind: x("k", MAX_ACTION_KIND_LEN), dialogText: "d" }, "valid"),
    parseCase(SessionEventInputSchema, "approval-request dialogText at max", { type: "approval-request", actionId: "a", kind: "k", dialogText: x("d", MAX_TEXT_LEN) }, "valid"),
    parseCase(SessionEventInputSchema, "unknown fields are stripped", { type: "approval-request", actionId: "a", kind: "k", dialogText: "d", foo: 1 }, "valid", { type: "approval-request", actionId: "a", kind: "k", dialogText: "d" }),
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
    // zod's datetime() accepts only a `Z` offset (RFC 3339 `+00:00` is rejected), fractional seconds allowed.
    parseCase(SessionEventInputSchema, "panel-snapshot nextFireAt with fractional seconds and Z", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02T07:00:00.123Z", lastOutcome: null }],
    }), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot nextFireAt with +00:00 offset is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02T07:00:00+00:00", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot nextFireAt with +02:00 offset is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02T09:00:00+02:00", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot nextFireAt on an impossible date is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-02-30T00:00:00Z", lastOutcome: null }],
    }), "invalid"),
    // Snapshot text and number bounds (code points / safe integers).
    parseCase(SessionEventInputSchema, "snapshot company name at 120", snapshot({ company: { name: x("c", 120) } }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot company name at 121", snapshot({ company: { name: x("c", 121) } }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot agent name at 80", snapshot({ agents: [{ ...agent(1), name: x("n", 80) }] }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot agent name at 81", snapshot({ agents: [{ ...agent(1), name: x("n", 81) }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot agent role at 80", snapshot({ agents: [{ ...agent(1), role: x("r", 80) }] }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot agent role at 81", snapshot({ agents: [{ ...agent(1), role: x("r", 81) }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot agent model at 200", snapshot({ agents: [{ ...agent(1), model: x("m", 200) }] }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot agent model at 201", snapshot({ agents: [{ ...agent(1), model: x("m", 201) }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot routine name at 120", snapshot({ routines: [{ id: "r", name: x("n", 120), agentId: "a", nextFireAt: null, lastOutcome: null }] }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot routine name at 121", snapshot({ routines: [{ id: "r", name: x("n", 121), agentId: "a", nextFireAt: null, lastOutcome: null }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot lastOutcome at 40", snapshot({ routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: null, lastOutcome: x("o", 40) }] }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot lastOutcome at 41", snapshot({ routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: null, lastOutcome: x("o", 41) }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot inputTokens must be an integer", snapshot({ month: { inputTokens: 1.5, outputTokens: 0 } }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot outputTokens at the largest safe integer", snapshot({ month: { inputTokens: 0, outputTokens: Number.MAX_SAFE_INTEGER } }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot outputTokens 9007199254740992 (2^53) is beyond the safe integer range", snapshot({ month: { inputTokens: 0, outputTokens: 9007199254740992 } }), "invalid"),
    // More datetime and shortText edges (zod 4: seconds are required, case matters, the date must exist).
    parseCase(SessionEventInputSchema, "snapshot nextFireAt without seconds is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02T07:00Z", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot nextFireAt on a leap day is valid", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2028-02-29T00:00:00Z", lastOutcome: null }],
    }), "valid"),
    parseCase(SessionEventInputSchema, "snapshot nextFireAt with a lowercase t is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02t07:00:00Z", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot nextFireAt with a lowercase z is rejected", snapshot({
      routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: "2026-12-02T07:00:00z", lastOutcome: null }],
    }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot names are trimmed before the length check", snapshot({ agents: [{ ...agent(1), name: ` ${x("n", 80)} ` }] }), "valid", snapshot({ agents: [{ ...agent(1), name: x("n", 80) }] })),
    parseCase(SessionEventInputSchema, "snapshot company name of only spaces is rejected", snapshot({ company: { name: "   " } }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot agent model of only spaces is rejected", snapshot({ agents: [{ ...agent(1), model: "  " }] }), "invalid"),
    parseCase(SessionEventInputSchema, "snapshot lastOutcome of only spaces is rejected", snapshot({ routines: [{ id: "r", name: "R", agentId: "a", nextFireAt: null, lastOutcome: "   " }] }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot with 50 agents (max)", snapshot({ agents: manyAgents(MAX_SNAPSHOT_AGENTS) }), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot with 51 agents", snapshot({ agents: manyAgents(MAX_SNAPSHOT_AGENTS + 1) }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot with 50 routines (max)", snapshot({ routines: manyRoutines(MAX_SNAPSHOT_ROUTINES) }), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot with 51 routines", snapshot({ routines: manyRoutines(MAX_SNAPSHOT_ROUTINES + 1) }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot runsThisMonth at max", snapshot({ agents: [{ ...agent(1), runsThisMonth: 1_000_000 }] }), "valid"),
    parseCase(SessionEventInputSchema, "panel-snapshot runsThisMonth over max", snapshot({ agents: [{ ...agent(1), runsThisMonth: 1_000_001 }] }), "invalid"),
    parseCase(SessionEventInputSchema, "panel-snapshot runsThisMonth must be an integer", snapshot({ agents: [{ ...agent(1), runsThisMonth: 1.5 }] }), "invalid"),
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

  const D = "«redacted»";
  // [name, input, wantServer, wantClient] — expectations are written by hand, never copied from the code.
  const textRows: [string, string, string, string][] = [
    ["plain text is untouched", "nothing secret here", "nothing secret here", "nothing secret here"],
    ["sk- provider key", `key ${FAKE_SK} end`, `key ${D} end`, `key ${D} end`],
    ["Bearer token (case-insensitive)", `Authorization: ${FAKE_BEARER}`, `Authorization: ${D}`, `Authorization: ${D}`],
    ["bearer lowercase", "authorization: bearer fakevector.token-value_123", `authorization: ${D}`, `authorization: ${D}`],
    ["Bearer followed by a tab", "Bearer\tfakevector.token-value_123", D, D],
    ["BEARER uppercase", "BEARER fakevector.token-value_123", D, D],
    ["sk- with 9 chars after the prefix is below the threshold", "sk-123456789", "sk-123456789", "sk-123456789"],
    ["sk- with 10 chars after the prefix is redacted", "sk-1234567890", D, D],
    ["sk- embedded inside another word still matches (no boundary)", "task-abcdefghijkl", `ta${D}`, `ta${D}`],
    ["31 char run is below the opaque threshold", x("b", 31), x("b", 31), x("b", 31)],
    ["32 char run is redacted", x("b", 32), D, D],
    ["33 chars plus a trailing dot is one run", `${x("b", 33)}.`, D, D],
    ["run with - _ . inside counts as one run", "abcdefgh-ijklmnop_qrstuvwx.yz012345", D, D],
    ["a non-ASCII neighbour ends the run (after)", `${x("c", 32)}ü`, `${D}ü`, `${D}ü`],
    ["a non-ASCII neighbour ends the run (before)", `ü${x("c", 32)}`, `ü${D}`, `ü${D}`],
    ["several secrets in one string", `${FAKE_SK} ${FAKE_BEARER} ${FAKE_OPAQUE}`, `${D} ${D} ${D}`, `${D} ${D} ${D}`],
    // `\s` in the Bearer pattern is the JS whitespace set: NBSP and BOM separate, U+0085 (NEL) does not.
    ["Bearer separated by NBSP", "Bearer\u00a0fakevector.token-value_123", D, D],
    ["Bearer separated by BOM", "Bearer\ufefffakevector.token-value_123", D, D],
    ["Bearer separated by U+0085 is NOT matched", "Bearer\u0085fakevector.token-value_123", "Bearer\u0085fakevector.token-value_123", "Bearer\u0085fakevector.token-value_123"],
    // KNOWN GAPS (both profiles, pinned on purpose): the Bearer class has no `+ / =`. A base64-style token
    // leaks its tail after the first `+`, and leaks entirely when `+` or `/` comes within its first 10 characters.
    ["KNOWN GAP: Bearer token with a base64 `+` tail leaks the tail", "Bearer abcdefghij+KLMNOP", `${D}+KLMNOP`, `${D}+KLMNOP`],
    ["KNOWN GAP: Bearer token with `+` inside the first 10 characters leaks entirely", "Bearer ab+cdefghijklmn", "Bearer ab+cdefghijklmn", "Bearer ab+cdefghijklmn"],
    ["a UUID is redacted by the general pass (why ids use the structured pass)", UUID, D, D],
    ["unicode text is preserved", "Türkçe ığüşöç — 日本語", "Türkçe ığüşöç — 日本語", "Türkçe ığüşöç — 日本語"],
    // The two profiles legitimately differ below: the client also folds `+ / =` into an opaque run.
    ["PROFILES DIFFER: `=` joins the run on the client", `token=${FAKE_OPAQUE} done`, `token=${D} done`, `${D} done`],
    ["PROFILES DIFFER: standard base64 secret (client redacts, server lets the short segments through)", "key=Zm9vYmFy+Zm9vYmFy/Zm9vYmFyZm9vYmFyZm9vYmFy== end", "key=Zm9vYmFy+Zm9vYmFy/Zm9vYmFyZm9vYmFyZm9vYmFy== end", `${D} end`],
    ["PROFILES DIFFER: 40-char run between slashes", `/${x("c", 40)}/`, `/${D}/`, D],
    ["PROFILES DIFFER: long path without spaces (client redacts, server keeps it readable)", "cwd=/Users/example/Developer/project-name/src/index.ts", "cwd=/Users/example/Developer/project-name/src/index.ts", D],
  ];
  const redactText: RedactProfileCase[] = textRows.map(([name, input, server, client]) => {
    expectSame(`${name} [server]`, redact(input), server);
    expectSame(`${name} [client]`, redactClient(input), client);
    return { name, input, server, client };
  });

  const structRows: [string, string, string][] = [
    ["uuid survives (36 chars)", UUID, UUID],
    ["32+ hex id survives", x("f", 40), x("f", 40)],
    ["sk- is still redacted", FAKE_SK, D],
    ["Bearer is still redacted", "Bearer aaaaaaaaaaaaaaaaaaaaaaaa", D],
  ];
  const redactStructured: TextCase[] = structRows.map(([name, input, output]) => {
    expectSame(name, redactStructuredId(input), output);
    return { name, input, output };
  });

  const snapRedacted = (company: string, agentName: string, model: string) => snapshot({
    company: { name: company },
    agents: [{ id: UUID, name: agentName, role: "R", managerId: UUID, model, effort: null, status: "idle", runsThisMonth: 1 }],
    routines: [{ id: UUID, name: "daily", agentId: UUID, nextFireAt: null, lastOutcome: null }],
  });
  // [name, input, hand-written redacted output]
  const eventRows: [string, unknown, unknown][] = [
    ["approval-request: id/kind keep shape, dialogText redacted",
      { type: "approval-request", actionId: UUID, kind: "shell.exec", dialogText: `export KEY=${FAKE_SK} && run` },
      { type: "approval-request", actionId: UUID, kind: "shell.exec", dialogText: `export KEY=${D} && run` }],
    ["approval-request: sk- inside actionId is redacted",
      { type: "approval-request", actionId: FAKE_SK, kind: "shell.exec", dialogText: "Run?" },
      { type: "approval-request", actionId: D, kind: "shell.exec", dialogText: "Run?" }],
    ["agent-turn", { type: "agent-turn", summary: `used ${FAKE_BEARER}` }, { type: "agent-turn", summary: `used ${D}` }],
    ["audit", { type: "audit", summary: `wrote ${FAKE_OPAQUE}` }, { type: "audit", summary: `wrote ${D}` }],
    ["status passes through", { type: "status", state: "running" }, { type: "status", state: "running" }],
    ["output is decoded, redacted, re-encoded",
      { type: "output", textB64: b64(`line1\n${FAKE_SK}\n`) }, { type: "output", textB64: b64(`line1\n${D}\n`) }],
    ["output with non-ASCII text", { type: "output", textB64: b64("çalışıyor ✓\n") }, { type: "output", textB64: b64("çalışıyor ✓\n") }],
    ["output with invalid UTF-8 bytes decodes lossily to U+FFFD", { type: "output", textB64: "//4=" }, { type: "output", textB64: b64("\uFFFD\uFFFD") }],
    ["KNOWN GAP: panel-snapshot lastOutcome is NOT redacted (free text of at most 40 chars; the daemon is trusted to fill it; nextFireAt is a strict datetime and carries no secret in practice)",
      snapshot({ routines: [{ id: UUID, name: "daily", agentId: UUID, nextFireAt: "2026-12-02T07:00:00Z", lastOutcome: FAKE_SK }] }),
      snapshot({ routines: [{ id: UUID, name: "daily", agentId: UUID, nextFireAt: "2026-12-02T07:00:00Z", lastOutcome: FAKE_SK }] })],
    ["panel-snapshot: names redacted, ids structured",
      snapRedacted(`Acme ${FAKE_SK}`, FAKE_OPAQUE, `P/${FAKE_SK}`), snapRedacted(`Acme ${D}`, D, `P/${D}`)],
  ];
  const redactEvents: RedactionCase[] = eventRows.map(([name, input, want]) => {
    const got = redactSessionEventInput(SessionEventInputSchema.parse(input));
    expectSame(name, got, want);
    return { name, input, output: json(got) };
  });

  const commandRows: [string, unknown, unknown][] = [
    ["steer message redacted", { type: "steer", message: `try ${FAKE_SK}` }, { type: "steer", message: `try ${D}` }],
    ["approve actionId keeps uuid", { type: "approve", actionId: UUID }, { type: "approve", actionId: UUID }],
    ["reject actionId redacts sk-", { type: "reject", actionId: FAKE_SK }, { type: "reject", actionId: D }],
    ["kill passes through", { type: "kill" }, { type: "kill" }],
  ];
  const redactCommands: RedactionCase[] = commandRows.map(([name, input, want]) => {
    const got = redactControlCommand(ControlCommandSchema.parse(input));
    expectSame(name, got, want);
    return { name, input, output: json(got) };
  });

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
      snapshot: {
        companyNameMax: 120, agentNameMax: 80, agentRoleMax: 80, modelMax: 200, routineNameMax: 120,
        lastOutcomeMax: 40, runsThisMonthMax: 1_000_000,
        efforts: ["none", "low", "medium", "high", "max"],
        agentStatuses: ["idle", "running", "waiting", "error", "paused"],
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
    // DEFINITION (not code): the daemon relay-session decision table (BRA-095). Consumers implement it as a
    // pure function: given the persisted session id and what the server last said about it, what next?
    // `response`: null (not asked yet) | "ok" (session answers) | "404" (unknown/expired: server restart,
    // eviction, or the session ended) | "auth" (401/403 after the transparent refresh) | "transient"
    // (408/429/5xx/network). `action`: "register" (mint a new session and persist its id) | "reuse" (keep the
    // stored id, never register) | "retry" (keep the stored id, back off, ask again; never register).
    // A failed registration attempt itself retries with the existing 30 s → ×2 → 300 s backoff; it is not
    // part of this table.
    daemonSession: [
      { name: "nothing stored: register", stored: null, response: null, action: "register" },
      { name: "stored session not asked yet: reuse it optimistically, no new registration", stored: "sess_a", response: null, action: "reuse" },
      { name: "stored session answers: reuse it", stored: "sess_a", response: "ok", action: "reuse" },
      { name: "stored session is gone (404): register and persist the new id", stored: "sess_a", response: "404", action: "register" },
      { name: "auth failure keeps the stored session (not a session problem)", stored: "sess_a", response: "auth", action: "retry" },
      { name: "transient failure keeps the stored session and backs off", stored: "sess_a", response: "transient", action: "retry" },
    ],
  };
  return { format: VECTOR_FORMAT, ...body };
}

export type RelayVectors = ReturnType<typeof buildRelayVectors>;
