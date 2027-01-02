/**
 * Golden vectors of the shared work contract (docs: packages/api/src/modules/relay/work-contract.md):
 * limit reached, project, session, agent, connection, computer, the messages between the server and the
 * computer that runs the work, and the server's decisions. Part of `vectors/relay-contract.json`, see `contract-vectors.ts`.
 *
 * Every shape starts from one full accepted example. `cases` then refuses it once for each field that is missing,
 * null without being allowed to, or of a wrong form, so an implementation cannot pass with a looser check.
 */
import * as p from "./relay-protocol";
import * as rules from "./work-rules";
import { expectSame, json, parseCase, type ParseCase, type RedactionCase } from "./vector-cases";

type Row = Record<string, unknown>;
type Schema = Parameters<typeof parseCase>[0];
type Change = [name: string, change: Row];

const x = (ch: string, n: number) => ch.repeat(n);
const COMPUTER = "3f2b8a40-5c1d-8e6f-9a7b-0d1e2f3a4b5c";
const OTHER_COMPUTER = "7a1c9d20-4b3e-8f5a-8c6d-1e2f3a4b5c6d";
const HEX = x("0123456789abcdef", 4);
const HASH = `v1:${HEX}`;
const AT = "2027-01-02T07:00:00Z";
const BIG = Number.MAX_SAFE_INTEGER;
const MESSAGE = "msg-5f0c2a7d91b34e68", CALL = "call-8d21f6ab03c7e594", CARD = "card-e4b790c65d1f2a38";
const STOP = "stop-3c9a1f7e5b2d4860";
const MODEL = "ANTHROPIC/claude-fable-5-2";

/** The wrong forms of one value, by what it is. */
function wrongForms(key: string, value: unknown): Change[] {
  const as = (what: string, wrong: unknown): Change => [`${key} ${what}`, { [key]: wrong }];
  if (typeof value === "boolean") return [as("as text", String(value))];
  if (typeof value === "number") return [as("is negative", -1), as("is not an integer", 1.5), as("as text", String(value))];
  if (typeof value !== "string") return [];
  if (key === "computerId" || value === COMPUTER) return [as("is no UUID", "laptop"), as("in capital letters", COMPUTER.toUpperCase())];
  if (/(^id|Id)$/.test(key)) return [as("has a space", `${value.slice(0, 16)} b`), as("ends with a line break", `${value}\n`), key === "turnId" ? as("has 129 characters", x("i", 129)) : as("has 65 characters", x("i", 65)), as("is empty", "")];
  if (value === AT) return [as("with an offset", "2027-01-02T10:00:00+03:00"), as("without seconds", "2027-01-02T07:00Z"), as("on an impossible date", "2027-02-30T00:00:00Z")];
  if (value === HASH) return [as("without its version", HEX), as("of another version", `v2:${HEX}`), as("in capital letters", `v1:${HEX.toUpperCase()}`), as("is one character short", HASH.slice(0, -1))];
  return [];
}

function cases(schema: Schema, label: string, base: Row, nullable: string[], valid: Change[], invalid: Change[]): ParseCase[] {
  const without = (key: string) => Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));
  const accept = (name: string, change: Row) => parseCase(schema, `${label}: ${name}`, { ...base, ...change }, "valid", { ...base, ...change });
  const refuse = (name: string, change: Row) => parseCase(schema, `${label}: ${name}`, { ...base, ...change }, "invalid");
  const keys = Object.keys(base);
  const rows = [
    parseCase(schema, label, base, "valid", base),
    parseCase(schema, `${label}: unknown fields are stripped`, { ...base, extra: 1 }, "valid", base),
    ...valid.map(([name, change]) => accept(name, change)),
  ];
  for (const key of nullable) {
    if (!keys.includes(key) || !rows.some(row => (row.output as Row)[key] === null)) throw new Error(`${label}: no accepted example with ${key} null`);
  }
  return [
    ...rows,
    ...keys.map(key => parseCase(schema, `${label}: without ${key}`, without(key), "invalid")),
    ...keys.filter(key => !nullable.includes(key)).map(key => refuse(`${key} is null`, { [key]: null })),
    ...keys.flatMap(key => wrongForms(key, base[key])).map(([name, change]) => refuse(name, change)),
    ...invalid.map(([name, change]) => refuse(name, change)),
  ];
}
/** Free text is trimmed before its length is counted, and counted in code points. Without `max`: no border rows (file size). */
const texts = (schema: Schema, label: string, base: Row, key: string, max?: number): ParseCase[] => {
  const accept = (name: string, value: string, want = value) => parseCase(schema, `${label}: ${key} ${name}`, { ...base, [key]: value }, "valid", { ...base, [key]: want });
  const refuse = (name: string, value: string) => parseCase(schema, `${label}: ${key} ${name}`, { ...base, [key]: value }, "invalid");
  return [
    accept("is trimmed", " \u00a0a b\n", "a b"),
    refuse("of spaces only", " \u00a0 "),
    refuse("of characters nobody sees", "\u200b\u2060\ufe0f"),
    refuse("with a NUL", "a\u0000b"),
    refuse("with a mark that turns the reading direction", "a\u202eb"),
    ...(max === undefined ? [] : [
      accept(`at ${max} characters inside spaces`, ` ${x("t", max)} `, x("t", max)),
      refuse(`at ${max + 1} characters`, x("t", max + 1)),
      accept(`of ${max} characters outside the basic plane`, x("😀", max)),
      refuse(`of ${max + 1} characters outside the basic plane`, x("😀", max + 1)),
    ]),
  ];
};
const each = (key: string, values: readonly string[]): Change[] => values.map(value => [`${key} ${value}`, { [key]: value }]);
const without = (value: Row, key: string) => Object.fromEntries(Object.entries(value).filter(([k]) => k !== key));

const kept = { checkpointId: "cp_12", finishedSteps: 2, finishedTurns: 25, partialAnswer: false };
const stop = { reason: p.LIMIT_REACHED, stopId: STOP, limit: "turns", scope: "step", ownerId: "step_1", limitValue: 25, used: 25, kept, stoppedAt: AT };
const moneyStop = { ...stop, limit: "money", scope: "run", ownerId: "run_1", limitValue: 5_000_000, used: 4_700_000 };
const claimed = { messageId: MESSAGE, runId: "run_1", claimId: "claim_1" };
const ordered = { ...claimed, sequence: 1 };
const ofStep = { ...ordered, stepId: "step_1", attempt: 1 };
const OWNER_ERRORS: Change[] = [
  ["account that names an owner", { scope: "account" }],
  ["run without its owner", { scope: "run", ownerId: null }],
  ["unknown scope", { scope: "tenant" }],
];

export function buildWorkVectors() {
  const stops = [
    ...cases(p.WorkStopSchema, "stop", stop, ["limitValue", "used"], [
      ...each("limit", p.LIMIT_KINDS.filter(kind => kind !== "money")),
      ["of a run", { scope: "run", ownerId: "run_1" }],
      ["of a chat", { scope: "chat", ownerId: "chat_1" }],
      ["limit and use not known", { limitValue: null, used: null }],
      ["at the most steps of a run", { limit: "steps", scope: "run", ownerId: "run_1", limitValue: 20, used: 20 }],
      ["no saved point, but finished steps", { kept: { ...kept, checkpointId: null } }],
      ["nothing kept, it goes on from the beginning", { kept: { checkpointId: null, finishedSteps: 0, finishedTurns: 0, partialAnswer: false } }],
      ["output limit with the cut answer kept", { limit: "output", scope: "chat", ownerId: "chat_1", limitValue: 4096, used: 4096, kept: { ...kept, partialAnswer: true } }],
      ["the largest safe integer", { limitValue: BIG, used: BIG }],
    ], [
      ...OWNER_ERRORS,
      ["unknown reason", { reason: "done" }],
      ["unknown limit", { limit: "loops" }],
      ["time of a company", { limit: "time", scope: "company", ownerId: "comp_1" }],
      ["limit beyond the safe integer range", { limitValue: 9007199254740992 }],
      ...Object.keys(kept).map((key): Change => [`kept without ${key}`, { kept: without(kept, key) }]),
      ...["finishedSteps", "finishedTurns", "partialAnswer"].map((key): Change => [`kept with ${key} null`, { kept: { ...kept, [key]: null } }]),
      ["kept with a negative count of steps", { kept: { ...kept, finishedSteps: -1 } }],
      ["kept with a negative count of turns", { kept: { ...kept, finishedTurns: -1 } }],
      ["kept checkpointId is empty", { kept: { ...kept, checkpointId: "" } }],
    ]),
    ...cases(p.WorkStopSchema, "money stop", moneyStop, ["used", "ownerId"], [
      ["monthly limit of the account", { scope: "account", ownerId: null }],
      ["monthly limit of a company", { scope: "company", ownerId: "comp_1" }],
      ["monthly limit of a project", { scope: "project", ownerId: "proj_1" }],
      ["monthly limit of an agent", { scope: "agent", ownerId: "agent_1" }],
      ["a price nobody knows", { used: null }],
    ], [["limit not known", { limitValue: null }]]).filter(row => !/ownerId is null/.test(row.name)),
  ];

  const stoppedWork = [
    ...cases(p.StoppedWorkSchema, "stopped run", { kind: "run", id: "run_1", status: "PAUSED", stop }, [], each("status", p.STOPPED_RUN_STATUSES), [
      ...each("status", ["COMPLETED", "CANCELLED", "RUNNING", "PENDING", "LIMIT_REACHED"]),
      ["unknown kind", { kind: "task" }],
    ]),
    ...cases(p.StoppedWorkSchema, "stopped step", { kind: "step", id: "step_1", status: "FAILED", stop }, [], each("status", p.STOPPED_STEP_STATUSES), [
      ...each("status", ["COMPLETED", "RUNNING", "ROLLED_BACK", "PAUSED"]),
    ]),
    ...cases(p.StoppedWorkSchema, "stopped chat", { kind: "chat", id: "chat_1", status: "idle", stop }, [], each("status", p.STOPPED_CHAT_STATES), [
      ...each("status", ["running", "PAUSED"]),
    ]),
  ];

  const target = { kind: "run", id: "run_1" };
  const TARGETS: Change[] = [["of a step", { target: { kind: "step", id: "step_1" } }], ["of a chat", { target: { kind: "chat", id: "chat_1" } }]];
  const TARGET_ERRORS: Change[] = [["unknown target kind", { target: { kind: "project", id: "p" } }], ["target kind is null", { target: { kind: null, id: "run_1" } }], ["target id is null", { target: { kind: "run", id: null } }], ["target without id", { target: { kind: "run" } }], ["target id with a space", { target: { kind: "run", id: "a b" } }]];
  const E = p.WorkEventSchema;
  const summarised = { type: "work-summarised", target: { kind: "chat", id: "chat_1" }, summarisedTurns: 40, keptTurns: 12, summary: "The shop opens at nine.", at: AT };
  const events = [
    ...cases(E, "work-stop", { type: "work-stop", target, stop }, ["stop"], [...TARGETS, ["goes on again", { stop: null }]], [...TARGET_ERRORS, ["stop without its limit", { stop: { reason: p.LIMIT_REACHED } }]]),
    ...cases(E, "work-summarised", summarised, ["summary"], [["the summary stays on the computer", { summary: null }], ["nothing kept word for word", { keptTurns: 0 }]], [...TARGET_ERRORS, ["of no turn", { summarisedTurns: 0 }]]),
    ...texts(E, "work-summarised", summarised, "summary"),
    ...cases(E, "work-answer", { type: "work-answer", commandId: "cmd_00000001", result: "accepted", limitNow: null }, ["limitNow"], [
      ...each("result", p.WORK_ANSWERS.filter(result => result !== "limit-changed")),
      ["limit-changed with the value now", { result: "limit-changed", limitNow: 6_000_000 }],
    ], [
      ["limit-changed with a negative value", { result: "limit-changed", limitNow: -1 }],
      ["limit-changed without the value", { result: "limit-changed" }],
      ["accepted with a value", { limitNow: 1 }],
      ["unknown result", { result: "ok" }],
    ]),
    parseCase(E, "unknown event type", { type: "work-log", target }, "invalid"),
  ];

  const K = p.WorkCommandSchema;
  const goOn = { type: "continue", commandId: "cmd_00000001", target, stopId: STOP, limit: "turns", scope: "step", ownerId: "step_1", seenLimit: 25, newLimit: null };
  const raise = { limit: "money", scope: "run", ownerId: "run_1", seenLimit: 5_000_000, newLimit: 7_500_000 };
  const commands = [
    ...cases(K, "continue", goOn, ["ownerId", "seenLimit", "newLimit"], [
      ...TARGETS,
      ...each("limit", p.LIMIT_KINDS.filter(kind => kind !== "money")),
      ["the limit was not known", { seenLimit: null }],
      ["money with the new total", raise],
      ["money of a company", { ...raise, scope: "company", ownerId: "comp_1" }],
      ["money of the account", { ...raise, scope: "account", ownerId: null }],
      ["money without a raise: there is room by now", { ...raise, newLimit: null }],
    ], [
      ...TARGET_ERRORS,
      ...OWNER_ERRORS,
      ["money without the limit the person saw", { ...raise, seenLimit: null }],
      ["money without the limit the person saw, and without a raise", { ...raise, seenLimit: null, newLimit: null }],
      ["money with the same total", { ...raise, newLimit: 5_000_000 }],
      ["money with a lower total", { ...raise, newLimit: 1 }],
      ["money with a part of a millionth", { ...raise, newLimit: 5_000_000.5 }],
      ["a new value for another limit", { newLimit: 50 }],
      ["turns of an agent", { scope: "agent", ownerId: "agent_1" }],
      ["unknown limit", { limit: "loops" }],
      ["commandId too short", { commandId: "cmd" }],
    ]),
    ...cases(K, "go-on", { type: "go-on", commandId: "cmd_00000001", runId: "run_1", pauseId: "pause_1" }, [], [], []),
    ...cases(K, "resolve-call", { type: "resolve-call", commandId: "cmd_00000001", runId: "run_1", callId: CALL, answer: "happened" }, [], [
      ["did not happen", { answer: "did-not-happen" }],
    ], [["nobody knows", { answer: "unknown" }]]),
    parseCase(K, "unknown command", { type: "resume", commandId: "cmd_00000001" }, "invalid"),
  ];

  const project = { id: "proj_1", name: "Website", companyId: "comp_1", computerId: COMPUTER, archived: false, updatedAt: AT };
  const session = {
    id: "chat_1", kind: "chat", title: "Opening hours", projectId: "proj_1", agentId: "agent_1", runId: null, computerId: COMPUTER,
    model: MODEL, state: "idle", stop: null, pauseId: null, updatedAt: AT,
  };
  const agent = { id: "agent_1", companyId: "comp_1", name: "Ada", role: "Engineer", managerId: "agent_2", model: MODEL, effort: "high", status: "idle" };
  const connection = { id: "conn_1", companyId: "comp_1", kind: "tool", provider: "GITHUB", label: "Work", state: "ready", keyPlace: "computer", billing: "unknown" };
  const computer = { id: COMPUTER, name: "Studio", surface: "cli", state: "online", contract: 1, lastSeenAt: AT };
  const records = {
    project: [...cases(p.ProjectRecordSchema, "project", project, ["companyId", "computerId"], [
      ["of no company and on no computer", { companyId: null, computerId: null }],
      ["archived", { archived: true }],
      ["id at 64 characters", { id: x("i", 64) }],
    ], [["id with a slash", { id: "a/b" }]]), ...texts(p.ProjectRecordSchema, "project", project, "name", 120)],
    session: [...cases(p.SessionRecordSchema, "session", session, ["title", "projectId", "agentId", "runId", "computerId", "model", "stop", "pauseId"], [
      ["code", { kind: "code" }],
      ["run", { kind: "run", runId: "run_1" }],
      ["a paused run", { kind: "run", runId: "run_1", state: "waiting", pauseId: "pause_1" }],
      ...each("state", p.SESSION_RECORD_STATES),
      ["nothing chosen yet, on the server", { title: null, projectId: null, agentId: null, computerId: null, model: null }],
      ...["waiting", "idle", "ended"].map((state): Change => [`${state} at a limit`, { state, stop }]),
    ], [
      ["a paused chat", { state: "waiting", pauseId: "pause_1" }],
      ["a paused run that runs", { kind: "run", runId: "run_1", state: "running", pauseId: "pause_1" }],
      ["a pause and a limit", { kind: "run", runId: "run_1", state: "waiting", pauseId: "pause_1", stop }],
      ["a paused run with a malformed pauseId", { kind: "run", runId: "run_1", state: "waiting", pauseId: "a b" }],
      ["running at a limit", { state: "running", stop }],
      ["run without its run", { kind: "run" }],
      ["chat that names a run", { runId: "run_1" }],
      ["run with a malformed id", { kind: "run", runId: "a b" }],
      ["unknown kind", { kind: "task" }],
      ["unknown state", { state: "paused" }],
      ["an unreadable stop", { stop: { reason: p.LIMIT_REACHED } }],
    ]), ...texts(p.SessionRecordSchema, "session", session, "title", 120), ...texts(p.SessionRecordSchema, "session", session, "model", 200)],
    agent: [...cases(p.AgentRecordSchema, "agent", agent, ["managerId", "model", "effort"], [
      ...each("status", p.AgentRecordSchema.shape.status.options),
      ...each("effort", p.AgentRecordSchema.shape.effort.unwrap().options),
      ["no manager, model or effort", { managerId: null, model: null, effort: null }],
    ], [
      ["manages itself", { managerId: "agent_1" }],
      ["unknown status", { status: "sleeping" }],
      ["unknown effort", { effort: "ultra" }],
    ]), ...texts(p.AgentRecordSchema, "agent", agent, "name", 80), ...texts(p.AgentRecordSchema, "agent", agent, "role", 80), ...texts(p.AgentRecordSchema, "agent", agent, "model", 200)],
    connection: [...cases(p.ConnectionRecordSchema, "connection", connection, ["companyId", "label"], [
      ...each("kind", p.CONNECTION_KINDS),
      ...each("state", p.CONNECTION_STATES),
      ...each("keyPlace", p.CONNECTION_KEY_PLACES),
      ...each("billing", p.CONNECTION_BILLING),
      ["of the whole account, without a label", { companyId: null, label: null }],
      ["provider at 80 characters", { provider: x("P", 80) }],
    ], [
      ["unknown kind", { kind: "key" }],
      ["unknown state", { state: "connected" }],
      ["unknown place of the key", { keyPlace: "cloud" }],
      ["unknown billing", { billing: "trial" }],
      ["provider is an address", { provider: "https://example.com" }],
      ["provider at 81 characters", { provider: x("P", 81) }],
    ]), ...texts(p.ConnectionRecordSchema, "connection", connection, "label", 120)],
    computer: [...cases(p.ComputerRecordSchema, "computer", computer, ["contract", "lastSeenAt"], [
      ...each("surface", p.SURFACES),
      ...each("state", p.COMPUTER_STATES),
      ["never seen, and it knows no work contract", { state: "unknown", contract: null, lastSeenAt: null }],
    ], [
      ["a phone runs no work", { surface: "mobile" }],
      ["unknown state", { state: "asleep" }],
      ["contract 0", { contract: 0 }],
    ]), ...texts(p.ComputerRecordSchema, "computer", computer, "name", 80)],
  };

  const C = p.ComputerMessageSchema;
  const claim = { type: "run-claim", messageId: MESSAGE, runId: "run_1", computerId: COMPUTER, contract: 1 };
  const step = { type: "run-step", ...ofStep, name: "Write the page", state: "running", reasoning: "The page is missing.", summary: "Half of it stands.", checkpointId: "cp_3", stop: null, at: AT };
  const call = { type: "run-call", ...ofStep, callId: CALL, kind: "tool", name: "file.write", state: "started", outside: true, actionHash: HASH, maxMicros: 0, cardId: CARD, at: AT };
  const settle = { type: "run-settle", ...ofStep, callId: CALL, cardId: null, model: MODEL, inputTokens: 1200, outputTokens: 300, costMicros: 8100, basis: "provider", at: AT };
  const card = { type: "run-card", ...ofStep, cardId: CARD, kind: "action", text: "Send the newsletter to 40 people?", hidden: false, actionHash: HASH, amountMicros: null };
  const end = { type: "run-end", ...ordered, outcome: "completed", summary: "The page is written.", checkpointId: null, stop: null, at: AT };
  const stoppedHere = { ...stop, kept: { ...kept, checkpointId: "cp_3" } };
  const computerMessages = [
    ...cases(C, "run-claim", claim, [], [["messageId at 64 characters", { messageId: x("m", 64) }], ["of a later contract", { contract: 2 }]], [
      ["messageId at 15 characters", { messageId: x("m", 15) }],
      ["contract 0", { contract: 0 }],
    ]),
    ...cases(C, "run-heartbeat", { type: "run-heartbeat", ...claimed }, [], [], []),
    ...cases(C, "run-step", step, ["summary", "checkpointId", "stop"], [
      ...each("state", ["waiting", "completed", "failed", "unknown"]),
      ["stopped at a limit", { state: "stopped", stop: stoppedHere }],
      ["nothing to say or go on from yet", { summary: null, checkpointId: null }],
      ["a second attempt", { attempt: 2 }],
    ], [
      ["stopped without a limit", { state: "stopped" }],
      ["completed with a limit", { state: "completed", stop: stoppedHere }],
      ["stopped with two points to go on from", { state: "stopped", stop }],
      ["unknown state", { state: "done" }],
      ["an unreadable stop", { state: "stopped", stop: { reason: p.LIMIT_REACHED } }],
      ["attempt 0", { attempt: 0 }],
      ["sequence 0", { sequence: 0 }],
    ]),
    ...texts(C, "run-step", step, "name", 120),
    ...texts(C, "run-step", step, "reasoning", p.MAX_TEXT_LEN),
    ...texts(C, "run-step", step, "summary"),
    ...cases(C, "run-call", call, ["actionHash", "maxMicros", "cardId"], [
      ...each("state", p.RUN_CALL_STATES),
      ["a model, at its highest cost", { kind: "model", name: MODEL, outside: false, actionHash: null, maxMicros: 90_000, cardId: null }],
      ["a model a card allowed", { kind: "model", name: MODEL, outside: false, maxMicros: 90_000 }],
      ["a tool without an effect outside", { outside: false, actionHash: null, cardId: null }],
      ["outside, allowed without a card", { cardId: null }],
      ["highest cost not known", { maxMicros: null }],
      ["name at 200 characters", { name: x("t", 200) }],
    ], [
      ["unknown state", { state: "done" }],
      ["a model call that changes something outside", { kind: "model", name: MODEL }],
      ["outside without its action", { actionHash: null, cardId: null }],
      ["a card without its action", { outside: false, actionHash: null }],
      ["unknown kind", { kind: "agent", outside: false, actionHash: null, cardId: null }],
      ["no kind", { kind: null, outside: false, actionHash: null, cardId: null }],
      ["name with a space", { name: "rm -rf" }],
      ["name at 201 characters", { name: x("t", 201) }],
    ]),
    ...cases(C, "run-settle", settle, ["cardId", "model", "inputTokens", "outputTokens", "costMicros"], [
      ["a cut call at its highest cost", { basis: "worst-case", inputTokens: null, outputTokens: null, costMicros: 90_000 }],
      ["a local model", { basis: "no-charge", model: "OLLAMA/llama", costMicros: 0 }],
      ["price not known", { basis: "unknown", costMicros: null }],
      ["an approved purchase names its card", { cardId: CARD, model: null, inputTokens: null, outputTokens: null, costMicros: 2_500_000 }],
    ], [
      ["unknown price written as 0", { basis: "unknown", costMicros: 0 }],
      ["known price without a cost", { costMicros: null }],
      ["no charge with a cost", { basis: "no-charge" }],
      ["unknown basis", { basis: "guess" }],
      ["input tokens without a model", { model: null, outputTokens: null }],
      ["output tokens without a model", { model: null, inputTokens: null }],
      ["cardId with a space", { cardId: "card e4b790c65d1f2a38" }],
    ]),
    ...texts(C, "run-settle", settle, "model", 200),
    ...cases(C, "run-card", card, ["actionHash", "amountMicros"], [
      ["spend with its amount", { kind: "spend", amountMicros: 2_500_000 }],
      ["spend with an amount nobody knows", { kind: "spend" }],
      ["question", { kind: "question", text: "Which colour?", actionHash: null }],
      ["text that leaves something out", { hidden: true }],
      ["text with the marks Arabic sentences use", { text: "\u2068Ada\u2069 asks" }],
    ], [
      ["action without its hash", { actionHash: null }],
      ["spend without its hash", { kind: "spend", amountMicros: 1, actionHash: null }],
      ["question with a hash", { kind: "question" }],
      ["action with an amount", { amountMicros: 1 }],
      ["spend with a negative amount", { kind: "spend", amountMicros: -1 }],
      ["unknown kind", { kind: "limit" }],
    ]),
    ...texts(C, "run-card", card, "text"),
    parseCase(C, "run-card: text at 4001 characters", { ...card, text: x("t", p.MAX_TEXT_LEN + 1) }, "invalid"),
    ...cases(C, "run-card-close", { type: "run-card-close", ...ordered, cardId: CARD, reason: "approved-here" }, [], each("reason", ["rejected-here", "answered-here", "not-needed"]), [["closed without saying how", { reason: "decided-here" }], ["unknown reason", { reason: "approved" }]]),
    ...cases(C, "run-end", end, ["summary", "checkpointId", "stop"], [
      ...each("outcome", ["failed", "cancelled", "unknown"]),
      ["paused with the point to go on from", { outcome: "paused", checkpointId: "cp_3" }],
      ["handed back", { outcome: "handed-back", checkpointId: "cp_3" }],
      ["stopped at a limit", { outcome: "stopped", checkpointId: "cp_3", stop: stoppedHere }],
      ["without a summary", { summary: null }],
    ], [
      ["stopped without a limit", { outcome: "stopped" }],
      ["completed with a limit", { checkpointId: "cp_3", stop: stoppedHere }],
      ["an unreadable stop", { outcome: "stopped", checkpointId: "cp_3", stop: { kept: { checkpointId: "cp_3" } } }],
      ["two points to go on from", { outcome: "stopped", checkpointId: "cp_4", stop: stoppedHere }],
      ["checkpointId with a space", { checkpointId: "a b" }],
      ["unknown outcome", { outcome: "done" }],
    ]),
    ...texts(C, "run-end", end, "summary"),
    parseCase(C, "a server message is not a computer message", { type: "run-stop", ...claimed, mode: "end" }, "invalid"),
    parseCase(C, "unknown type", { type: "run-log", ...claimed }, "invalid"),
  ];

  const S = p.ServerMessageSchema;
  const offer = { type: "run-offer", runId: "run_1", companyId: "comp_1", projectId: "proj_1", title: "Write the page", continues: false };
  const decision = { type: "run-decision", ...claimed, cardId: CARD, decision: "approved", actionHash: HASH, words: null, signed: "{\"protocol\":\"braavo.signed-approval\"}", decidedAt: AT };
  const answered = { ...decision, decision: "answered", actionHash: null, words: "Blue.", signed: null };
  const budget = { scope: "run", ownerId: "run_1", limitMicros: 5_000_000, usedMicros: 1_200_000 };
  const doneCall = { callId: CALL, stepId: "step_1", actionHash: HASH };
  const from = { checkpointId: "cp_3", finishedSteps: [{ stepId: "step_0", attempt: 1 }], doneCalls: [doneCall] };
  const limitNow = { limit: "turns", scope: "step", ownerId: "step_1", limitValue: 25, used: 3 };
  const openCard = { cardId: CARD, stepId: "step_1", kind: "action", text: "Send the newsletter?", actionHash: HASH, state: "open" };
  const question = { ...openCard, kind: "question", actionHash: null };
  const noRoom = { scope: "company", ownerId: "comp_1", limitMicros: 5_000_000, usedMicros: 4_990_000 };
  const planStep = { stepId: "step_1", attempt: 2, name: "Write the page", group: 0, agentId: "agent_1", task: "Write the opening hours." };
  const worker = { id: "agent_1", name: "Ada", role: "Engineer", instructions: "Write short.", model: MODEL, effort: "high", tools: ["file.write"] };
  const work = { input: "{\"topic\":\"hours\"}", steps: [planStep], agents: [worker] };
  const runClaimed = { type: "run-claimed", ...claimed, contract: 1, leaseMs: 90_000, budget, limits: [limitNow], goesOnFrom: from, cards: [openCard], work };
  const inWork = (change: Row): Row => ({ work: { ...work, ...change } });
  const withStep = (change: Row) => inWork({ steps: [{ ...planStep, ...change }] });
  const withAgent = (change: Row) => inWork({ agents: [{ ...worker, ...change }] });
  const inner = (label: string, value: Row, put: (next: Row) => Row, nullable: string[]): Change[] => Object.keys(value).flatMap((key): Change[] => [
    [`${label} without ${key}`, put(without(value, key))],
    ...(nullable.includes(key) ? [] : [[`${label} with ${key} null`, put({ ...value, [key]: null })] as Change]),
    ...wrongForms(key, value[key]).map(([name, change]): Change => [`${label} with ${name}`, put({ ...value, ...change })]),
  ]);
  const serverMessages = [
    ...cases(S, "run-offer", offer, ["projectId"], [["goes on with begun work", { continues: true }], ["of no project", { projectId: null }]], []),
    ...texts(S, "run-offer", offer, "title", 120),
    ...cases(S, "run-claimed", runClaimed, ["budget", "goesOnFrom"], [
      ["no money limit", { budget: null }],
      ["the limit of the company leaves the least", { budget: { ...budget, scope: "company", ownerId: "comp_1" } }],
      ["the limit of the account", { budget: { ...budget, scope: "account", ownerId: null } }],
      ["from the beginning, no cards", { goesOnFrom: null, cards: [] }],
      ["only whole steps are finished", { goesOnFrom: { ...from, checkpointId: null, doneCalls: [] } }],
      ["only one call happened", { goesOnFrom: { checkpointId: null, finishedSteps: [], doneCalls: [doneCall] } }],
      ["a limit of the run, no other ones", { limits: [{ ...limitNow, limit: "time", scope: "run", ownerId: "run_1" }] }],
      ["no limits", { limits: [] }],
      ["a question is open", { cards: [question] }],
      ...["approved", "approved-here", "rejected", "rejected-here"].map((state): Change => [`a card that is ${state}`, { cards: [{ ...openCard, state }] }]),
      ...["answered", "answered-here", "rejected"].map((state): Change => [`a question that is ${state}`, { cards: [{ ...question, state }] }]),
      ["a spend card", { cards: [{ ...openCard, kind: "spend" }] }],
      ["what is used is not known", { budget: { ...budget, usedMicros: null } }],
      ["the longest lease", { leaseMs: p.MAX_LEASE_MS }],
      ["no input", inWork({ input: null })],
      ["model and effort are left to the computer", withAgent({ model: null, effort: null, tools: [] })],
      ["task and instructions word for word", inWork({ steps: [{ ...planStep, task: " a\u0000\u202eb " }], agents: [{ ...worker, instructions: "" }] })],
    ], [
      ["lease of 0", { leaseMs: 0 }],
      ["lease over the longest", { leaseMs: p.MAX_LEASE_MS + 1 }],
      ...OWNER_ERRORS.map(([name, change]): Change => [`budget of ${name}`, { budget: { ...budget, ...change } }]),
      ...inner("budget", budget, next => ({ budget: next }), ["usedMicros"]).filter(([name]) => name !== "budget with ownerId null"),
      ["goes on from nothing", { goesOnFrom: { checkpointId: null, finishedSteps: [], doneCalls: [] } }],
      ...inner("goesOnFrom", from, next => ({ goesOnFrom: next }), ["checkpointId"]),
      ...inner("a finished step", { stepId: "step_0", attempt: 1 }, next => ({ goesOnFrom: { ...from, finishedSteps: [next] } }), []),
      ...inner("a call that happened", doneCall, next => ({ goesOnFrom: { ...from, doneCalls: [next] } }), []),
      ...inner("a limit", limitNow, next => ({ limits: [next] }), []),
      ["a limit of money", { limits: [{ ...limitNow, limit: "money" }] }],
      ["a limit of a company", { limits: [{ ...limitNow, scope: "company" }] }],
      ...inner("a card", openCard, next => ({ cards: [next] }), ["actionHash"]),
      ["an action card without its action", { cards: [{ ...openCard, actionHash: null }] }],
      ["a question with an action", { cards: [{ ...question, actionHash: HASH }] }],
      ["an approved question", { cards: [{ ...question, state: "approved-here" }] }],
      ["an answered action", { cards: [{ ...openCard, state: "answered" }] }],
      ["a used card", { cards: [{ ...openCard, state: "used" }] }],
      ["a card of unknown kind", { cards: [{ ...openCard, kind: "limit" }] }],
      ["a card with blank text", { cards: [{ ...openCard, text: " " }] }],
      ...inner("work", work, next => ({ work: next }), ["input"]),
      ...inner("a step", planStep, next => inWork({ steps: [next] }), []),
      ...inner("an agent", worker, next => inWork({ agents: [next] }), ["model", "effort"]),
      ["no steps", inWork({ steps: [] })],
      ["no agents", inWork({ agents: [] })],
      ["an agent with a malformed id", inWork({ steps: [{ ...planStep, agentId: "a b" }], agents: [{ ...worker, id: "a b" }] })],
      ["a second agent with a malformed id", inWork({ agents: [worker, { ...worker, id: "a b" }] })],
      ["a second agent without an id", inWork({ agents: [worker, { ...worker, id: null }] })],
      ["an agent whose model is blank", withAgent({ model: " " })],
      ["an agent whose name is blank", withAgent({ name: " " })],
      ["an agent whose role is blank", withAgent({ role: " " })],
      ["an unknown effort", withAgent({ effort: "ultra" })],
      ["a task over the border", withStep({ task: x("t", p.MAX_INSTRUCTIONS_LEN + 1) })],
      ["a step whose name is blank", withStep({ name: " " })],
      ["attempt 0", withStep({ attempt: 0 })],
      ["empty input", inWork({ input: "" })],
      ["a step whose agent is missing", withStep({ agentId: "agent_9" })],
      ["a tool name with a space", withAgent({ tools: ["rm -rf"] })],
    ]),
    ...cases(S, "run-ack", { type: "run-ack", ...claimed, duplicate: false, leaseMs: 90_000 }, ["leaseMs"], [
      ["not of a heartbeat", { leaseMs: null }],
      ["taken before", { duplicate: true }],
    ], [["lease of 0", { leaseMs: 0 }], ["lease over the longest", { leaseMs: p.MAX_LEASE_MS + 1 }]]),
    ...cases(S, "run-refused", { type: "run-refused", messageId: MESSAGE, runId: "run_1", reason: "refused", expectedSequence: null, limit: null }, ["expectedSequence", "limit"], [
      ...each("reason", p.RUN_REFUSALS.filter(reason => reason !== "out-of-order" && reason !== "no-room")),
      ["no-room with its limit", { reason: "no-room", limit: noRoom }],
      ["no-room in the account, a price is not known", { reason: "no-room", limit: { ...noRoom, scope: "account", ownerId: null, usedMicros: null } }],
      ["out-of-order with the missing one", { reason: "out-of-order", expectedSequence: 4 }],
    ], [
      ["out-of-order with 0", { reason: "out-of-order", expectedSequence: 0 }],
      ["out-of-order without the missing one", { reason: "out-of-order" }],
      ["no-room without its limit", { reason: "no-room" }],
      ["another reason with a limit", { limit: noRoom }],
      ...inner("no-room: its limit", noRoom, next => ({ reason: "no-room", limit: next }), ["usedMicros"]),
      ["another reason with a sequence", { expectedSequence: 4 }],
      ["unknown reason", { reason: "other-account" }],
    ]),
    ...cases(S, "run-decision", decision, ["actionHash", "words", "signed"], [
      ["approved on the server's word", { signed: null }],
      ["rejected", { decision: "rejected", actionHash: null }],
      ["rejected with words", { decision: "rejected", actionHash: null, words: "Not this week." }],
      ["withdrawn", { decision: "withdrawn", actionHash: null, signed: null }],
      ["answered", answered],
    ], [
      ["approved without the action", { actionHash: null }],
      ["rejected with an action", { decision: "rejected" }],
      ["answered without words", { ...answered, words: null }],
      ["approved with words", { words: "Yes, but later." }],
      ["withdrawn with words", { decision: "withdrawn", actionHash: null, signed: null, words: "Too late." }],
      ["a signed answer", { ...answered, signed: "{}" }],
      ["signed is empty", { signed: "" }],
      ["signed at 4001 characters", { signed: x("s", p.MAX_TEXT_LEN + 1) }],
      ["no decision at all", { decision: null, actionHash: null, signed: null }],
      ["unknown decision", { decision: "expired", actionHash: null, signed: null }],
      ["words that redaction would change", { ...answered, words: `Use ${x("f", 40)}` }],
    ]),
    ...texts(S, "run-decision", answered, "words"),
    ...cases(S, "run-stop", { type: "run-stop", ...claimed, mode: "end" }, [], each("mode", p.RUN_STOP_MODES), [["unknown mode", { mode: "kill" }]]),
    parseCase(S, "a computer message is not a server message", { type: "run-heartbeat", ...claimed }, "invalid"),
    parseCase(S, "unknown type", { type: "run-pause", ...claimed }, "invalid"),
  ];

  // Fabricated secret shapes. Inputs on which both redaction profiles agree.
  const KEY = "sk-FAKEVECTOR1234567890", D = "«redacted»", LONG_ID = x("f", 40);
  // [name, schema, input, hand-written change]
  const redactRows: [string, Schema, Row, Row][] = [
    ["run-claim is untouched", C, { ...claim, messageId: LONG_ID, runId: LONG_ID }, {}],
    ["run-heartbeat is untouched", C, { type: "run-heartbeat", ...claimed }, {}],
    ["run-step: name, reasoning and summary", C, { ...step, runId: LONG_ID, name: `n ${KEY}`, reasoning: `r ${KEY}`, summary: `s ${KEY}` }, { name: `n ${D}`, reasoning: `r ${D}`, summary: `s ${D}` }],
    ["run-step: no summary stays null", C, { ...step, summary: null }, {}],
    ["run-call is untouched, its name too", C, { ...call, callId: LONG_ID, name: LONG_ID }, {}],
    ["run-settle: a long model name stays, a key does not", C, { ...settle, model: `P/${x("m", 40)} ${KEY}` }, { model: `P/${x("m", 40)} ${D}` }],
    ["run-settle: no model stays null", C, { ...settle, model: null, inputTokens: null, outputTokens: null }, {}],
    ["run-card: a whole text stays approvable", C, card, {}],
    ["run-card: a key in the text, never the hash", C, { ...card, text: `Use ${KEY}?` }, { text: `Use ${D}?`, hidden: true }],
    ["run-card: a long file name is blanked, so the card is hidden", C, { ...card, text: `Delete ${x("report-", 6)}2027.pdf ?` }, { text: `Delete ${D} ?`, hidden: true }],
    ["run-card: a character nobody sees hides it", C, { ...card, text: "Pay a\u200bb?" }, { hidden: true }],
    ["run-card: the marks of Arabic sentences do not", C, { ...card, text: "\u2068Ada\u2069 asks" }, {}],
    ["run-card: hidden stays hidden", C, { ...card, hidden: true }, {}],
    ["run-card-close is untouched", C, { type: "run-card-close", ...ordered, cardId: LONG_ID, reason: "not-needed" }, {}],
    ["run-end: summary", C, { ...end, summary: `s ${KEY}` }, { summary: `s ${D}` }],
    ["run-offer: title", S, { ...offer, runId: LONG_ID, title: `t ${KEY}` }, { title: `t ${D}` }],
    ["run-claimed is untouched, its work too", S, { ...runClaimed, work: { ...work, input: KEY } }, {}],
    ["run-ack is untouched", S, { type: "run-ack", ...claimed, duplicate: false, leaseMs: null }, {}],
    ["run-refused is untouched", S, { type: "run-refused", messageId: LONG_ID, runId: LONG_ID, reason: "refused", expectedSequence: null, limit: null }, {}],
    ["run-decision is untouched: words that would change were refused before", S, answered, {}],
    ["run-stop is untouched", S, { type: "run-stop", ...claimed, mode: "end" }, {}],
    ["work-stop is untouched", E, { type: "work-stop", target, stop }, {}],
    ["work-summarised: summary", E, { ...summarised, summary: `s ${KEY}` }, { summary: `s ${D}` }],
    ["work-answer is untouched", E, { type: "work-answer", commandId: LONG_ID, result: "accepted", limitNow: null }, {}],
  ];
  const redactWork: RedactionCase[] = redactRows.map(([name, schema, input, change]) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new Error(`vector "${name}": the input is not valid`);
    const output = { ...input, ...change };
    expectSame(name, p.redactWorkMessage(parsed.data as p.ComputerMessage), output);
    return { name, input, output };
  });

  return {
    constants: {
      contract: p.WORK_CONTRACT,
      limitKinds: [...p.LIMIT_KINDS],
      limitScopes: [...p.LIMIT_SCOPES],
      stoppedRunStatuses: [...p.STOPPED_RUN_STATUSES],
      stoppedStepStatuses: [...p.STOPPED_STEP_STATUSES],
      stoppedChatStates: [...p.STOPPED_CHAT_STATES],
      sessionKinds: [...p.SESSION_RECORD_KINDS],
      sessionStates: [...p.SESSION_RECORD_STATES],
      agentStatuses: [...p.AgentRecordSchema.shape.status.options],
      agentEfforts: [...p.AgentRecordSchema.shape.effort.unwrap().options],
      connectionKinds: [...p.CONNECTION_KINDS],
      connectionStates: [...p.CONNECTION_STATES],
      connectionKeyPlaces: [...p.CONNECTION_KEY_PLACES],
      connectionBilling: [...p.CONNECTION_BILLING],
      computerStates: [...p.COMPUTER_STATES],
      computerSurfaces: [...p.SURFACES],
      stepStates: [...p.RUN_STEP_STATES],
      callKinds: [...p.RUN_CALL_KINDS],
      callStates: [...p.RUN_CALL_STATES],
      spendBases: [...p.SPEND_BASES],
      cardKinds: [...p.RUN_CARD_KINDS],
      endOutcomes: [...p.RUN_END_OUTCOMES],
      stopModes: [...p.RUN_STOP_MODES],
      refusals: [...p.RUN_REFUSALS],
      cardDecisions: [...p.CARD_DECISIONS],
      workAnswers: [...p.WORK_ANSWERS],
      computerMessageTypes: p.ComputerMessageSchema.options.map(o => o.shape.type.value),
      serverMessageTypes: p.ServerMessageSchema.options.map(o => o.shape.type.value),
      workEventTypes: p.WorkEventSchema.options.map(o => o.shape.type.value),
      workCommandTypes: p.WorkCommandSchema.options.map(o => o.shape.type.value),
      stepNext: p.RUN_STEP_NEXT,
      callNext: p.RUN_CALL_NEXT,
      cardNext: p.RUN_CARD_NEXT,
      limits: {
        maxLeaseMs: p.MAX_LEASE_MS, maxSteps: p.MAX_WORK_STEPS, maxAgents: p.MAX_WORK_AGENTS, maxTools: p.MAX_WORK_TOOLS,
        maxCards: p.MAX_WORK_CARDS, maxClaimCards: p.MAX_CLAIM_CARDS, maxCalls: p.MAX_WORK_CALLS, maxLimits: p.MAX_WORK_LIMITS, cardUseMs: p.CARD_USE_MS, maxInstructionsLen: p.MAX_INSTRUCTIONS_LEN, maxInputLen: p.MAX_INPUT_LEN,
      },
    },
    stops, stoppedWork, events, commands, records, computerMessages, serverMessages, redactWork,
    rules: buildRuleVectors(),
  };
}

/** What the server decides, with hand-written answers. A client replays the ones it shows or predicts. */
function buildRuleVectors() {
  type Call<I, O> = { name: string; input: I; output: O };
  const table = <I, O>(decide: (input: I) => O, rows: [string, I, O][]): Call<I, O>[] => rows.map(([name, input, output]) => {
    expectSame(name, decide(input), output);
    return { name, input: json(input), output };
  });

  type After = { how: Parameters<typeof rules.afterClaim>[0]; asked: rules.StopMode | null; atLimit: boolean };
  const AFTER: [After["how"], none: string, end: string, pause: string, handBack: string][] = [
    ["completed", "ended", "ended", "ended", "ended"],
    ["failed", "ended", "ended", "ended", "ended"],
    ["cancelled", "ended", "ended", "ended", "ended"],
    ["stopped", "limit", "ended", "limit", "limit"],
    ["paused", "paused", "ended", "paused", "paused"],
    ["handed-back", "offered", "ended", "paused", "offered"],
    ["unknown", "offered", "ended", "paused", "offered"],
    ["lease-over", "offered", "ended", "paused", "offered"],
  ];
  const afterClaim = table((i: After) => rules.afterClaim(i.how, i.asked, i.atLimit) as string, [
    ...AFTER.flatMap(([how, ...states]) => ([null, ...p.RUN_STOP_MODES] as const).map((asked, i): [string, After, string] => [`${how}, asked ${asked ?? "nothing"}`, { how, asked, atLimit: false }, states[i]])),
    ...(["lease-over", "unknown", "handed-back", "paused"] as const).map((how): [string, After, string] => [`${how}, a step had stopped at a limit`, { how, asked: null, atLimit: true }, "limit"]),
    ["lease-over at a limit, the person had asked for the end", { how: "lease-over", asked: "end", atLimit: true }, "ended"],
    ["failed after a step had stopped at a limit", { how: "failed", asked: null, atLimit: true }, "ended"],
  ]);

  const free: rules.RunNow = { state: "offered", unknownCall: false, computerId: null, checkpoint: null, finishedSteps: [], resultsOn: null, doneCalls: [] };
  const done = [{ stepId: "step_0", attempt: 1 }];
  const sent = [{ callId: CALL, stepId: "step_1", actionHash: HASH }];
  const here = { checkpointId: "cp_3", computerId: COMPUTER };
  const begun: rules.RunNow = { ...free, checkpoint: here, finishedSteps: done, resultsOn: COMPUTER };
  type Claim = { run: rules.RunNow; computerId: string };
  const by = (run: rules.RunNow, computerId = COMPUTER): Claim => ({ run, computerId });
  const claims = table((i: Claim) => rules.decideClaim(i.run, i.computerId), [
    ["a new run", by(free), { answer: "claimed", goesOnFrom: null }],
    ["a claim holds it, also one of the same computer", by({ ...begun, state: "claimed" }), { answer: "taken" }],
    ["an old offer of a run that stopped at a limit", by({ ...begun, state: "limit" }), { answer: "limit" }],
    ["an old offer of a paused run", by({ ...begun, state: "paused" }), { answer: "paused" }],
    ["an old offer of a run that ended", by({ ...begun, state: "ended" }), { answer: "ended" }],
    ["a limit, and a call without a known end", by({ ...begun, state: "limit", unknownCall: true }), { answer: "limit" }],
    ["an ended run with a call without a known end", by({ ...begun, state: "ended", unknownCall: true }), { answer: "ended" }],
    ["the lease was lost after a saved point", by(begun), { answer: "claimed", goesOnFrom: { checkpointId: "cp_3", finishedSteps: done, doneCalls: [] } }],
    ["an old offer after a continue: the newest point binds", by({ ...free, checkpoint: { checkpointId: "cp_12", computerId: COMPUTER } }), { answer: "claimed", goesOnFrom: { checkpointId: "cp_12", finishedSteps: [], doneCalls: [] } }],
    ["the finished steps lie on another computer", by({ ...free, finishedSteps: done, resultsOn: COMPUTER }, OTHER_COMPUTER), { answer: "other-computer" }],
    ["the server finished its steps", by({ ...free, finishedSteps: done }), { answer: "other-computer" }],
    ["a point of the server, no finished steps", by({ ...free, checkpoint: { checkpointId: "cp_12", computerId: null } }), { answer: "claimed", goesOnFrom: null }],
    ["only whole steps are finished", by({ ...free, finishedSteps: done, resultsOn: COMPUTER }), { answer: "claimed", goesOnFrom: { checkpointId: null, finishedSteps: done, doneCalls: [] } }],
    ["a call outside happened, its step is not finished", by({ ...free, doneCalls: sent }), { answer: "claimed", goesOnFrom: { checkpointId: null, finishedSteps: [], doneCalls: sent } }],
    ["the point lies on another computer", by(begun, OTHER_COMPUTER), { answer: "other-computer" }],
    ["the point lies on another computer, no step is finished", by({ ...free, checkpoint: here }, OTHER_COMPUTER), { answer: "other-computer" }],
    ["another computer was chosen for it", by({ ...free, computerId: COMPUTER }, OTHER_COMPUTER), { answer: "other-computer" }],
    ["this computer was chosen for it", by({ ...free, computerId: COMPUTER }), { answer: "claimed", goesOnFrom: null }],
    ["a call outside has no known end", by({ ...begun, unknownCall: true }), { answer: "unknown-call" }],
  ]);

  const SPOKEN: [rules.Spoken, live: string, stopping: string, over: string][] = [
    [{ type: "run-heartbeat" }, "ack", "ack", "stale-claim"],
    [{ type: "run-step", state: "running" }, "ack", "stopped", "stale-claim"],
    [{ type: "run-step", state: "waiting" }, "ack", "stopped", "stale-claim"],
    [{ type: "run-step", state: "completed" }, "ack", "ack", "stale-claim"],
    [{ type: "run-step", state: "failed" }, "ack", "ack", "stale-claim"],
    [{ type: "run-step", state: "stopped" }, "ack", "ack", "stale-claim"],
    [{ type: "run-step", state: "unknown" }, "ack", "ack", "stale-claim"],
    [{ type: "run-call", state: "started" }, "ack", "stopped", "stale-claim"],
    [{ type: "run-call", state: "succeeded" }, "ack", "ack", "ack"],
    [{ type: "run-call", state: "failed" }, "ack", "ack", "ack"],
    [{ type: "run-call", state: "unknown" }, "ack", "ack", "ack"],
    [{ type: "run-settle" }, "ack", "ack", "ack"],
    [{ type: "run-card" }, "ack", "stopped", "stale-claim"],
    [{ type: "run-card-close" }, "ack", "ack", "stale-claim"],
    [{ type: "run-end" }, "ack", "ack", "stale-claim"],
  ];
  const messages = table((i: { claim: rules.ClaimState; message: rules.Spoken }) => rules.decideMessage(i.claim, i.message) as string,
    SPOKEN.flatMap(([msg, ...answers]) => (["live", "stopping", "over"] as const).map((state, i): [string, { claim: rules.ClaimState; message: rules.Spoken }, string] =>
      [`${msg.type}${msg.state ? ` ${msg.state}` : ""}, claim ${state}`, { claim: state, message: msg }, answers[i]])));

  const order = table((i: { last: number; sequence: number }) => rules.decideOrder(i.last, i.sequence) as string, [
    ["the first", { last: 0, sequence: 1 }, "ack"],
    ["the next", { last: 7, sequence: 8 }, "ack"],
    ["one is missing", { last: 7, sequence: 9 }, "out-of-order"],
    ["a new message with an old place", { last: 7, sequence: 7 }, "conflict"],
  ]);

  const FOLLOW: ["step" | "call", string, string[], string[]][] = [
    ["step", "none", ["running"], ["waiting", "completed", "failed", "stopped", "unknown"]],
    ["step", "running", ["running", "waiting", "completed", "failed", "stopped", "unknown"], []],
    ["step", "waiting", ["running", "failed", "stopped", "unknown"], ["waiting", "completed"]],
    ...["completed", "failed", "stopped"].map((last): ["step", string, string[], string[]] => ["step", last, [], [...p.RUN_STEP_STATES]]),
    ["step", "unknown", ["completed", "failed"], ["running", "waiting", "stopped", "unknown"]],
    ["call", "none", [...p.RUN_CALL_STATES], []],
    ["call", "started", ["succeeded", "failed", "unknown"], ["started"]],
    ["call", "succeeded", [], [...p.RUN_CALL_STATES]],
    ["call", "failed", [], [...p.RUN_CALL_STATES]],
    ["call", "unknown", ["succeeded", "failed"], ["started", "unknown"]],
    ["call", "happened", ["succeeded"], ["started", "failed", "unknown"]],
    ["call", "did-not-happen", ["failed"], ["started", "succeeded", "unknown"]],
  ];
  const follows = table((i: { of: "step" | "call"; last: string; state: string }) => rules.mayFollow(i.of, i.last, i.state),
    FOLLOW.flatMap(([of, last, yes, no]) => [...yes, ...no].map((state): [string, { of: "step" | "call"; last: string; state: string }, boolean] =>
      [`${of}: ${state} after ${last}`, { of, last, state }, yes.includes(state)])));

  const IN_STEP: [rules.Spoken, last: string[]][] = [
    [{ type: "run-step", state: "completed" }, ["running", "unknown"]],
    [{ type: "run-call", state: "started" }, ["running"]],
    [{ type: "run-card" }, ["running", "waiting"]],
    ...(["run-call", "run-settle"] as const).map((type): [rules.Spoken, string[]] => [type === "run-call" ? { type, state: "succeeded" } : { type }, ["none", ...p.RUN_STEP_STATES]]),
  ];
  const steps = table((i: { message: rules.Spoken; last: string }) => rules.fitsStep(i.message, i.last),
    IN_STEP.flatMap(([msg, fits]) => ["none", ...p.RUN_STEP_STATES].map((last): [string, { message: rules.Spoken; last: string }, boolean] =>
      [`${msg.type}${msg.state ? ` ${msg.state}` : ""}, the step said ${last}`, { message: msg, last }, fits.includes(last)])));
  const ends = table((i: { outcome: string; steps: string[] }) => rules.mayEndAs(i.outcome, i.steps), [
    ["every step is completed", { outcome: "completed", steps: ["completed", "completed"] }, true],
    ["a step never began", { outcome: "completed", steps: ["completed", "none"] }, false],
    ["a step failed", { outcome: "completed", steps: ["failed"] }, false],
    ["a step has no end", { outcome: "completed", steps: ["running"] }, false],
    ...p.RUN_END_OUTCOMES.filter(o => o !== "completed").map((outcome): [string, { outcome: string; steps: string[] }, boolean] => [`${outcome} while a step has no end`, { outcome, steps: ["running"] }, true]),
  ]);

  const yes: rules.CardNow = { stepId: "step_1", actionHash: HASH, kind: "action", amountMicros: null, state: "approved", decidedAgoMs: 60_000, deciderStands: true };
  const paid: rules.CardNow = { ...yes, kind: "spend", amountMicros: 2_500_000 };
  const outside = { stepId: "step_1", kind: "tool" as "tool" | "model", outside: true, actionHash: HASH as string | null, maxMicros: 0 as number | null, cardId: CARD as string | null };
  const buys = { ...outside, maxMicros: 2_500_000 };
  const asksModel = { stepId: "step_1", kind: "model" as const, outside: false, actionHash: null, maxMicros: 90_000, cardId: null };
  type Start = { call: typeof outside; card: rules.CardNow | null; roomMicros: number | null };
  const starting = (call: typeof outside, card: rules.CardNow | null = null, roomMicros: number | null = null): Start => ({ call, card, roomMicros });
  const starts = table((i: Start) => rules.decideStart(i.call, i.card, i.roomMicros) as string, [
    ["an action with its yes", starting(outside, yes), "ack"],
    ["a yes the computer got from the person in front of it", starting(outside, { ...yes, state: "approved-here" }), "ack"],
    ["a yes of this moment", starting(outside, { ...yes, decidedAgoMs: 0 }), "ack"],
    ["a yes one millisecond before its end", starting(outside, { ...yes, decidedAgoMs: p.CARD_USE_MS - 1 }), "ack"],
    ["a yes of 30 minutes ago", starting(outside, { ...yes, decidedAgoMs: p.CARD_USE_MS }), "no-approval"],
    ["a yes without a known time", starting(outside, { ...yes, decidedAgoMs: null }), "no-approval"],
    ["a yes from the future", starting(outside, { ...yes, decidedAgoMs: -1 }), "no-approval"],
    ["a yes that was used", starting(outside, { ...yes, state: "used" }), "no-approval"],
    ["a yes of a person who may not say it any more", starting(outside, { ...yes, deciderStands: false }), "no-approval"],
    ["a yes to another action", starting({ ...outside, actionHash: `v1:${x("0", 64)}` }, yes), "no-approval"],
    ["a yes to another step", starting({ ...outside, stepId: "step_2" }, yes), "no-approval"],
    ...(["open", "rejected", "rejected-here", "answered", "answered-here", "withdrawn", "not-needed"] as const).map((state): [string, Start, string] => [`a card that is ${state}`, starting(outside, { ...yes, state }), "no-approval"]),
    ["a question allows nothing", starting(outside, { ...yes, actionHash: null, kind: "question" }), "no-approval"],
    ["a card nobody knows", starting(outside), "no-approval"],
    ["an action without a cost and without a card: the computer's rule allowed it", starting({ ...outside, cardId: null }), "ack"],
    ["a purchase with its yes", starting(buys, paid), "ack"],
    ["a purchase above the shown amount", starting({ ...buys, maxMicros: 2_500_001 }, paid), "no-approval"],
    ["a purchase of unknown cost on a card with an amount", starting({ ...buys, maxMicros: null }, paid), "no-approval"],
    ["a purchase of unknown cost, and the card said so", starting({ ...buys, maxMicros: null }, { ...paid, amountMicros: null }), "ack"],
    ["a purchase on a card that spoke of no money", starting(buys, yes), "no-approval"],
    ["a purchase without a card", starting({ ...buys, cardId: null }), "no-approval"],
    ["a paid tool that changes nothing outside, without a card", starting({ ...buys, outside: false, actionHash: null, cardId: null }), "no-approval"],
    ["a tool of unknown price without a card", starting({ ...buys, outside: false, actionHash: null, cardId: null, maxMicros: null }), "no-approval"],
    ["a paid tool that changes nothing outside, with its yes", starting({ ...buys, outside: false }, paid), "ack"],
    ["a free tool that changes nothing outside", starting({ ...outside, outside: false, actionHash: null, cardId: null }), "ack"],
    ["a purchase with its yes, but the limit has no room", starting(buys, paid, 2_499_999), "no-room"],
    ["a model call that just fits", starting(asksModel, null, 90_000), "ack"],
    ["a model call that could pass the limit", starting(asksModel, null, 89_999), "no-room"],
    ["a model call of unknown price under a limit", starting({ ...asksModel, maxMicros: null }, null, BIG), "no-room"],
    ["a model call of unknown price without a limit", starting({ ...asksModel, maxMicros: null }), "ack"],
    ["a free call at a used up limit", starting({ ...asksModel, maxMicros: 0 }, null, 0), "ack"],
    ["a free call past a limit that was lowered", starting({ ...asksModel, maxMicros: 0 }, null, -1), "ack"],
  ]);
  type CallEnd = { call: { outside: boolean; maxMicros: number | null; cardId: string | null }; last: string; state: string };
  const harmless = { outside: false, maxMicros: 0, cardId: null }, sends = { ...harmless, outside: true };
  const callEnds = table((i: CallEnd) => rules.decideCallEnd(i.call, i.last, i.state) as string, [
    ["it was started", { call: sends, last: "started", state: "succeeded" }, "ack"],
    ["a free call inside, without a start", { call: harmless, last: "none", state: "succeeded" }, "ack"],
    ["a call outside, without a start", { call: sends, last: "none", state: "succeeded" }, "unasked"],
    ["a call outside of unknown end, without a start", { call: sends, last: "none", state: "unknown" }, "unasked"],
    ["a paid call, without a start", { call: { ...harmless, maxMicros: 1 }, last: "none", state: "failed" }, "unasked"],
    ["a call of unknown price, without a start", { call: { ...harmless, maxMicros: null }, last: "none", state: "succeeded" }, "unasked"],
    ["a call with a card, without a start", { call: { ...harmless, cardId: CARD }, last: "none", state: "succeeded" }, "unasked"],
    ["another end after its end", { call: sends, last: "succeeded", state: "failed" }, "conflict"],
    ["a person said it did not happen", { call: sends, last: "did-not-happen", state: "succeeded" }, "conflict"],
  ]);
  type Close = { card: { kind: string; state: rules.CardState } | null; reason: Parameters<typeof rules.decideClose>[1] };
  const closing = (kind: string, state: rules.CardState, reason: Close["reason"]): Close => ({ card: { kind, state }, reason });
  const REASONS = ["approved-here", "rejected-here", "answered-here", "not-needed"] as const;
  const DECIDED = ["rejected", "rejected-here", "answered", "answered-here", "used", "not-needed", "withdrawn"] as const;
  const closes = table((i: Close) => rules.decideClose(i.card, i.reason) as string, [
    ...REASONS.map((reason): [string, Close, string] => [`an open action: ${reason}`, closing("action", "open", reason), reason === "answered-here" ? "conflict" : "ack"]),
    ...REASONS.map((reason): [string, Close, string] => [`an open question: ${reason}`, closing("question", "open", reason), reason === "approved-here" ? "conflict" : "ack"]),
    ...(["approved", "approved-here"] as const).flatMap(state => REASONS.map((reason): [string, Close, string] => [`${reason} after ${state}`, closing("action", state, reason), reason === "not-needed" ? "ack" : "conflict"])),
    ...DECIDED.flatMap(state => REASONS.map((reason): [string, Close, string] => [`${reason} after ${state}`, closing(state.startsWith("answered") ? "question" : "action", state, reason), "conflict"])),
    ["a card that never came", { card: null, reason: "not-needed" }, "conflict"],
  ]);  type Counted = { maxMicros: number | null; resolved: "happened" | "did-not-happen" | null };
  const counted = table((i: Counted) => rules.countsAsUsed(i.maxMicros, i.resolved), [
    ["an open call", { maxMicros: 90_000, resolved: null }, 90_000],
    ["a person said it happened", { maxMicros: 90_000, resolved: "happened" }, 90_000],
    ["a person said it did not happen", { maxMicros: 90_000, resolved: "did-not-happen" }, 0],
    ["its price is not known", { maxMicros: null, resolved: null }, null],
  ]);

  const booking: rules.Booking = { stepId: "step_1", attempt: 1, cardId: null, model: MODEL, inputTokens: 1200, outputTokens: 300, costMicros: 8100, basis: "provider" };
  const unknownCost: rules.Booking = { ...booking, inputTokens: null, outputTokens: null, costMicros: null, basis: "unknown" };
  const worst: rules.Booking = { ...booking, inputTokens: null, outputTokens: null, costMicros: 90_000, basis: "worst-case" };
  const itsCall: { stepId: string; attempt: number; cardId: string | null } = { stepId: "step_1", attempt: 1, cardId: null };
  const settlements = table((i: { call: typeof itsCall | null; booked: rules.Booking | null; next: rules.Booking }) => rules.decideSettle(i.call, i.booked, i.next) as string, [
    ["a new call, also of a later claim", { call: itsCall, booked: null, next: booking }, "book"],
    ["the same call again", { call: itsCall, booked: booking, next: booking }, "duplicate"],
    ["the unknown price is known now", { call: itsCall, booked: unknownCost, next: booking }, "correct"],
    ["the cut call has its real cost now", { call: itsCall, booked: worst, next: booking }, "correct"],
    ["a known cost does not change", { call: itsCall, booked: booking, next: { ...booking, costMicros: 1 } }, "conflict"],
    ["a known cost does not become unknown", { call: itsCall, booked: booking, next: unknownCost }, "conflict"],
    ["a highest cost is not replaced by another one", { call: itsCall, booked: worst, next: { ...worst, costMicros: 1 } }, "conflict"],
    ["a cost without a known call is booked and shown", { call: null, booked: null, next: booking }, "book"],
    ["a card its call did not name", { call: itsCall, booked: null, next: { ...booking, cardId: CARD } }, "conflict"],
    ["a step its call did not name", { call: itsCall, booked: null, next: { ...booking, stepId: "step_2" } }, "conflict"],
    ["an attempt its call did not name", { call: itsCall, booked: null, next: { ...booking, attempt: 2 } }, "conflict"],
    ["other tokens alone", { call: null, booked: booking, next: { ...booking, outputTokens: 301 } }, "conflict"],
    ["other input tokens alone", { call: null, booked: booking, next: { ...booking, inputTokens: 1 } }, "conflict"],
    ["another basis alone", { call: null, booked: booking, next: { ...booking, basis: "worst-case" } }, "conflict"],
    ["another step", { call: null, booked: unknownCost, next: { ...booking, stepId: "step_2" } }, "conflict"],
    ["another attempt", { call: null, booked: unknownCost, next: { ...booking, attempt: 2 } }, "conflict"],
    ["another model", { call: itsCall, booked: unknownCost, next: { ...booking, model: "OLLAMA/llama" } }, "conflict"],
    ["another card", { call: null, booked: unknownCost, next: { ...booking, cardId: CARD } }, "conflict"],
  ]);

  const cardNow = { kind: "action", hidden: false, state: "open" as rules.CardState };
  type Decide = { card: typeof cardNow; decision: "approved" | "rejected" | "answered" };
  const decisions = table((i: Decide) => rules.mayDecide(i.card, i.decision), [
    ["a yes to an action", { card: cardNow, decision: "approved" }, true],
    ["a yes to a spend card", { card: { ...cardNow, kind: "spend" }, decision: "approved" }, true],
    ["a yes to a card with hidden text", { card: { ...cardNow, hidden: true }, decision: "approved" }, false],
    ["a no to a card with hidden text", { card: { ...cardNow, hidden: true }, decision: "rejected" }, true],
    ["a yes to a closed card", { card: { ...cardNow, state: "not-needed" }, decision: "approved" }, false],
    ["a yes after a no at the computer", { card: { ...cardNow, state: "rejected-here" }, decision: "approved" }, false],
    ["a no after a yes", { card: { ...cardNow, state: "approved" }, decision: "rejected" }, false],
    ["a yes to a question", { card: { ...cardNow, kind: "question" }, decision: "approved" }, false],
    ["an answer to a question", { card: { ...cardNow, kind: "question" }, decision: "answered" }, true],
    ["an answer to an action", { card: cardNow, decision: "answered" }, false],
  ]);

  type Going = { now: rules.StoppedNow; command: Parameters<typeof rules.decideContinue>[1] };
  const stoppedAt = { stopId: STOP, limit: "money", scope: "run", ownerId: "run_1" } as const;
  const now: rules.StoppedNow = { state: "limit", stop: stoppedAt, limitNow: 5_000_000, usedNow: 4_700_000, mayRaise: true };
  const ask = { stopId: STOP, limit: "money", scope: "run", ownerId: "run_1", seenLimit: 5_000_000, newLimit: 7_500_000 } as const;
  const ofCompany = { scope: "company", ownerId: "comp_1" } as const;
  const no = (result: rules.ContinueAnswer["result"], limitNow: number | null = null): rules.ContinueAnswer => ({ result, limitNow, raise: null });
  const continues = table((i: Going) => rules.decideContinue(i.now, i.command), [
    ["a raise of the run's limit", { now, command: ask }, { result: "accepted", limitNow: null, raise: { scope: "run", ownerId: "run_1", to: 7_500_000 } }],
    ["a late continue for the run's limit does not raise the company's", { now: { ...now, stop: { ...stoppedAt, ...ofCompany } }, command: ask }, no("not-newest")],
    ["the limit of another company", { now: { ...now, stop: { ...stoppedAt, ...ofCompany } }, command: { ...ask, scope: "company", ownerId: "comp_2" } }, no("not-newest")],
    ["a company with the same id as the run", { now: { ...now, stop: { ...stoppedAt, scope: "company" } }, command: ask }, no("not-newest")],
    ["the claim of the stopped step still lives", { now: { ...now, state: "claimed" }, command: ask }, no("too-early")],
    ["an earlier stop, while a claim lives", { now: { ...now, state: "claimed" }, command: { ...ask, stopId: "stop-00000000000000aa" } }, no("not-newest")],
    ["a chat", { now: { ...now, state: null }, command: { ...ask, newLimit: null } }, no("accepted")],
    ["an earlier stop", { now, command: { ...ask, stopId: "stop-00000000000000aa" } }, no("not-newest")],
    ["a later stop at the same point and limit", { now: { ...now, stop: { ...stoppedAt, stopId: "stop-00000000000000bb" } }, command: ask }, no("not-newest")],
    ["another kind of limit", { now: { ...now, stop: { ...stoppedAt, limit: "turns" } }, command: ask }, no("not-newest")],
    ["the work is not stopped any more", { now: { ...now, stop: null }, command: ask }, no("not-newest")],
    ["somebody else changed the limit meanwhile", { now: { ...now, limitNow: 6_000_000 }, command: ask }, no("limit-changed", 6_000_000)],
    ["the limit was taken away meanwhile", { now: { ...now, limitNow: null }, command: ask }, no("not-newest")],
    ["no right to raise it", { now: { ...now, mayRaise: false }, command: ask }, no("not-allowed")],
    ["the raise is not enough", { now: { ...now, usedNow: 7_500_000 }, command: ask }, no("no-room")],
    ["how much is used is not known", { now: { ...now, usedNow: null }, command: ask }, no("no-room")],
    ["no raise and still no room", { now: { ...now, usedNow: 5_000_000 }, command: { ...ask, newLimit: null } }, no("no-room")],
    ["no raise, a new month has room", { now: { ...now, usedNow: 0, mayRaise: false }, command: { ...ask, newLimit: null } }, no("accepted")],
    ["no raise, the limit is gone", { now: { ...now, limitNow: null }, command: { ...ask, newLimit: null } }, no("accepted")],
    ["turns: the same allowance again", { now: { ...now, stop: { ...stoppedAt, limit: "turns" }, limitNow: 25, usedNow: 25, mayRaise: false }, command: { ...ask, limit: "turns", seenLimit: 25, newLimit: null } }, no("accepted")],
  ]);

  type Lift = { now: { state: rules.RunState; pauseId: string | null }; pauseId: string };
  const goOns = table((i: Lift) => rules.decideGoOn(i.now, i.pauseId) as string, [
    ["the pause the person saw", { now: { state: "paused", pauseId: "pause_1" }, pauseId: "pause_1" }, "accepted"],
    ["a later pause", { now: { state: "paused", pauseId: "pause_2" }, pauseId: "pause_1" }, "not-newest"],
    ...(["offered", "claimed", "limit", "ended"] as const).map((state): [string, Lift, string] => [`the run is ${state} by now`, { now: { state, pauseId: "pause_1" }, pauseId: "pause_1" }, "not-newest"]),
  ]);
  type Resolve = { call: { outside: boolean; last: string }; claim: rules.ClaimState };
  const resolves = table((i: Resolve) => rules.decideResolve(i.call, i.claim) as string, [
    ["the computer does not know", { call: { outside: true, last: "unknown" }, claim: "live" }, "accepted"],
    ["the claim ended without a word about it", { call: { outside: true, last: "started" }, claim: "over" }, "accepted"],
    ["the computer still works on it", { call: { outside: true, last: "started" }, claim: "live" }, "not-newest"],
    ["the computer still works on it after a stop", { call: { outside: true, last: "started" }, claim: "stopping" }, "not-newest"],
    ["its end is known", { call: { outside: true, last: "succeeded" }, claim: "over" }, "not-newest"],
    ["a person said it before", { call: { outside: true, last: "happened" }, claim: "over" }, "not-newest"],
    ["a model call", { call: { outside: false, last: "started" }, claim: "over" }, "not-newest"],
  ]);

  return { afterClaim, claims, messages, order, follows, steps, ends, starts, callEnds, closes, counted, settlements, decisions, continues, goOns, resolves };
}

/** The additive relay types behind RELAY_COMMAND_RECEIPTS (relay-commands-v2.md), refused while it is off. */
export function buildReceiptVectors() {
  const E = p.SessionEventInputV2Schema, K = p.ControlCommandV2Schema;
  const steer = { type: "steer", message: "use tabs", commandId: "cmd_00000001", turnId: "run-1" };
  const optional = (schema: Schema, name: string, input: Row) => parseCase(schema, name, input, "valid", input);
  return {
    sessionEvents: [
      ...cases(E, "turn", { type: p.TURN, turnId: "chat-1" }, ["turnId"], [["none open", { turnId: null }], ["at 128 characters", { turnId: x("t", 128) }]], [
        ["at 129 characters", { turnId: x("t", 129) }], ["begins with a dash", { turnId: "-1" }],
      ]),
      ...cases(E, "command-receipt", { type: p.COMMAND_RECEIPT, commandId: "cmd_00000001", outcome: "written" }, [], [
        ...each("outcome", p.COMMAND_OUTCOMES), ["with the turn", { turnId: "chat-1" }],
      ], [["unknown outcome", { outcome: "done" }], ["commandId at 7 characters", { commandId: x("c", 7) }], ["turnId is null", { turnId: null }]]),
    ],
    commands: [
      optional(K, "steer with both ids", steer),
      optional(K, "steer without ids", { type: "steer", message: "use tabs" }),
      optional(K, "kill with its id", { type: "kill", commandId: "cmd_00000001" }),
      parseCase(K, "kill drops a turnId", { type: "kill", turnId: "run-1" }, "valid", { type: "kill" }),
      parseCase(K, "approve drops a commandId", { type: "approve", actionId: "a", commandId: "cmd_00000001" }, "valid", { type: "approve", actionId: "a" }),
      parseCase(K, "reject drops a commandId", { type: "reject", actionId: "a", commandId: "cmd_00000001" }, "valid", { type: "reject", actionId: "a" }),
      parseCase(K, "steer with a malformed commandId", { ...steer, commandId: "a b c d e f" }, "invalid"),
      parseCase(K, "steer with a malformed turnId", { ...steer, turnId: "" }, "invalid"),
      parseCase(K, "kill with a malformed commandId", { type: "kill", commandId: "short" }, "invalid"),
      parseCase(K, "approve without actionId", { type: "approve", commandId: "cmd_00000001" }, "invalid"),
      parseCase(K, "reject without actionId", { type: "reject", commandId: "cmd_00000001" }, "invalid"),
    ],
  };
}
