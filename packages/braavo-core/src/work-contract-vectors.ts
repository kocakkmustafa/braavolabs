/**
 * Golden vectors of the shared work contract (docs: packages/api/src/modules/relay/work-contract.md):
 * limit reached, project, session, agent, connection, computer, and the messages between the server and
 * the computer that runs the work. Part of `vectors/relay-contract.json`, see `contract-vectors.ts`.
 *
 * Every shape starts from one full accepted example. `cases` takes each key away once and refuses it,
 * so an absent value can never pass for an unknown one (null).
 */
import * as p from "./relay-protocol";
import { expectSame, parseCase, type ParseCase, type RedactionCase } from "./vector-cases";

type Row = Record<string, unknown>;
type Schema = Parameters<typeof parseCase>[0];
type Change = [name: string, change: Row];

const x = (ch: string, n: number) => ch.repeat(n);
const COMPUTER = "3f2b8a40-5c1d-8e6f-9a7b-0d1e2f3a4b5c";
const HASH = x("0123456789abcdef", 4);
const AT = "2027-01-02T07:00:00Z";
const BIG = Number.MAX_SAFE_INTEGER;

function cases(schema: Schema, label: string, base: Row, valid: Change[], invalid: Change[]): ParseCase[] {
  const without = (key: string) => Object.fromEntries(Object.entries(base).filter(([k]) => k !== key));
  return [
    parseCase(schema, label, base, "valid", base),
    parseCase(schema, `${label}: unknown fields are stripped`, { ...base, extra: 1 }, "valid", base),
    ...valid.map(([name, change]) => parseCase(schema, `${label}: ${name}`, { ...base, ...change }, "valid", { ...base, ...change })),
    ...Object.keys(base).map(key => parseCase(schema, `${label}: without ${key}`, without(key), "invalid")),
    ...invalid.map(([name, change]) => parseCase(schema, `${label}: ${name}`, { ...base, ...change }, "invalid")),
  ];
}
/** Free text is trimmed before its length is counted, and counted in code points. Without `max`: no border rows (file size). */
const texts = (schema: Schema, label: string, base: Row, key: string, max?: number): ParseCase[] => [
  parseCase(schema, `${label}: ${key} is trimmed`, { ...base, [key]: " \u00a0a b\n" }, "valid", { ...base, [key]: "a b" }),
  parseCase(schema, `${label}: ${key} of spaces only`, { ...base, [key]: " \u00a0 " }, "invalid"),
  ...(max === undefined ? [] : [
    parseCase(schema, `${label}: ${key} at ${max} characters inside spaces`, { ...base, [key]: ` ${x("t", max)} ` }, "valid", { ...base, [key]: x("t", max) }),
    parseCase(schema, `${label}: ${key} of ${max} characters outside the basic plane`, { ...base, [key]: x("😀", max) }, "valid", { ...base, [key]: x("😀", max) }),
    parseCase(schema, `${label}: ${key} of ${max + 1} characters outside the basic plane`, { ...base, [key]: x("😀", max + 1) }, "invalid"),
  ]),
];
const each = (key: string, values: readonly string[]): Change[] => values.map(value => [`${key} ${value}`, { [key]: value }]);

const kept = { checkpointId: "cp_12", finishedSteps: 2, finishedTurns: 25, partialAnswer: false };
const stop = { reason: p.LIMIT_REACHED, limit: "turns", scope: "step", limitValue: 25, used: 25, kept, stoppedAt: AT };
const claimed = { messageId: "msg_00000001", runId: "run_1", claimId: "claim_1" };
const ofStep = { ...claimed, stepId: "step_1", attempt: 1 };

const BAD_IDS: [string, string][] = [
  ["is empty", ""], ["has 65 characters", x("i", 65)], ["has a space", "a b"], ["has a slash", "a/b"], ["ends with a line break", "run_1\n"],
];

export function buildWorkVectors() {
  const stops = cases(p.WorkStopSchema, "stop", stop, [
    ...each("limit", p.LIMIT_KINDS),
    ...each("scope", p.LIMIT_SCOPES),
    ["limit and use not known", { limitValue: null, used: null }],
    ["used below the limit: the next call could have passed it", { limit: "money", scope: "run", limitValue: 5_000_000, used: 4_700_000 }],
    ["nothing kept to go on from", { kept: { checkpointId: null, finishedSteps: 0, finishedTurns: 0, partialAnswer: false } }],
    ["output limit with the cut answer kept", { limit: "output", scope: "chat", limitValue: 4096, used: 4096, kept: { ...kept, partialAnswer: true } }],
    ["the largest safe integer", { limitValue: BIG, used: BIG }],
  ], [
    ["unknown reason", { reason: "done" }],
    ["unknown limit", { limit: "tokens" }],
    ["unknown scope", { scope: "account" }],
    ["negative use", { used: -1 }],
    ["use is not an integer", { used: 1.5 }],
    ["limit beyond the safe integer range", { limitValue: 9007199254740992 }],
    ["use as text", { used: "25" }],
    ["stoppedAt with an offset", { stoppedAt: "2027-01-02T10:00:00+03:00" }],
    ["kept is null", { kept: null }],
    ...Object.keys(kept).map((key): Change => [`kept without ${key}`, { kept: Object.fromEntries(Object.entries(kept).filter(([k]) => k !== key)) }]),
    ["kept with a negative count", { kept: { ...kept, finishedSteps: -1 } }],
    ["kept checkpointId is empty", { kept: { ...kept, checkpointId: "" } }],
  ]);

  const stoppedWork = [
    ...cases(p.StoppedWorkSchema, "stopped run", { kind: "run", id: "run_1", status: "PAUSED", stop }, each("status", p.STOPPED_RUN_STATUSES), [
      ...each("status", ["COMPLETED", "CANCELLED", "RUNNING", "PENDING", "LIMIT_REACHED"]),
      ["no stop", { stop: null }],
      ["unknown kind", { kind: "task" }],
    ]),
    ...cases(p.StoppedWorkSchema, "stopped step", { kind: "step", id: "step_1", status: "FAILED", stop }, each("status", p.STOPPED_STEP_STATUSES), [
      ...each("status", ["COMPLETED", "RUNNING", "ROLLED_BACK", "PAUSED"]),
    ]),
    ...cases(p.StoppedWorkSchema, "stopped chat", { kind: "chat", id: "chat_1", status: "idle", stop }, each("status", p.STOPPED_CHAT_STATES), [
      ...each("status", ["running", "PAUSED"]),
    ]),
  ];

  const target = { kind: "run", id: "run_1" };
  const workEvents = cases(p.WorkStopEventSchema, "work-stop", { type: p.WORK_STOP, target, stop }, [
    ["a step", { target: { kind: "step", id: "step_1" } }],
    ["a chat", { target: { kind: "chat", id: "chat_1" } }],
    ["goes on again", { stop: null }],
  ], [
    ["unknown target kind", { target: { kind: "project", id: "p" } }],
    ["target without id", { target: { kind: "run" } }],
    ["stop without its limit", { stop: { reason: p.LIMIT_REACHED } }],
    ["another type", { type: "status" }],
  ]);

  const continueCommands = cases(p.ContinueCommandSchema, "continue",
    { type: p.CONTINUE, commandId: "cmd_00000001", target, checkpointId: "cp_12", limit: "turns", newLimit: null }, [
      ...each("limit", p.LIMIT_KINDS.filter(kind => kind !== "money")),
      ["money with the new total", { limit: "money", newLimit: 7_500_000 }],
    ], [
      ["money without a new total", { limit: "money" }],
      ["money with a new total of 0", { limit: "money", newLimit: 0 }],
      ["money with a part of a millionth", { limit: "money", newLimit: 0.5 }],
      ["a new value for another limit", { newLimit: 50 }],
      ["no checkpoint", { checkpointId: null }],
      ["commandId too short", { commandId: "cmd" }],
      ["another type", { type: "resume" }],
    ]);

  const project = { id: "proj_1", name: "Website", companyId: "comp_1", computerId: COMPUTER, archived: false, updatedAt: AT };
  const session = {
    id: "chat_1", kind: "chat", title: "Opening hours", projectId: "proj_1", agentId: "agent_1", runId: null, computerId: COMPUTER,
    model: "ANTHROPIC/claude-fable-5-2", state: "idle", stop: null, updatedAt: AT,
  };
  const agent = { id: "agent_1", companyId: "comp_1", name: "Ada", role: "Engineer", managerId: "agent_2", model: "ANTHROPIC/claude-fable-5-2", effort: "high", status: "idle" };
  const connection = { id: "conn_1", companyId: "comp_1", kind: "tool", provider: "GITHUB", label: "Work", state: "ready", keyPlace: "computer", billing: "unknown" };
  const computer = { id: COMPUTER, name: "Studio", surface: "cli", state: "online", lastSeenAt: AT };
  const records = {
    project: cases(p.WorkProjectSchema, "project", project, [
      ["of no company and on no computer", { companyId: null, computerId: null }],
      ["archived", { archived: true }],
      ["id at 64 characters", { id: x("i", 64) }],
      ["name at 120 characters", { name: x("n", 120) }],
    ], [
      ...BAD_IDS.map(([name, id]): Change => [`id ${name}`, { id }]),
      ["blank name", { name: "  " }],
      ["name at 121 characters", { name: x("n", 121) }],
      ["computerId in capital letters", { computerId: COMPUTER.toUpperCase() }],
      ["computerId is no UUID", { computerId: "laptop" }],
      ["archived as text", { archived: "no" }],
      ["updatedAt without seconds", { updatedAt: "2027-01-02T07:00Z" }],
    ]).concat(texts(p.WorkProjectSchema, "project", project, "name", 120)),
    session: cases(p.WorkSessionSchema, "session", session, [
      ["code", { kind: "code" }],
      ["run", { kind: "run", runId: "run_1" }],
      ...each("state", p.WORK_SESSION_STATES),
      ["nothing chosen yet, on the server", { title: null, projectId: null, agentId: null, computerId: null, model: null }],
      ...["waiting", "idle", "ended"].map((state): Change => [`${state} at a limit`, { state, stop }]),
    ], [
      ["running at a limit", { state: "running", stop }],
      ["run without its run", { kind: "run" }],
      ["chat that names a run", { runId: "run_1" }],
      ["unknown kind", { kind: "task" }],
      ["unknown state", { state: "paused" }],
      ["title at 121 characters", { title: x("t", 121) }],
      ["model at 201 characters", { model: x("m", 201) }],
      ["an unreadable stop", { stop: { reason: p.LIMIT_REACHED } }],
    ]).concat(texts(p.WorkSessionSchema, "session", session, "title", 120), texts(p.WorkSessionSchema, "session", session, "model", 200)),
    agent: cases(p.WorkAgentSchema, "agent", agent, [
      ...each("status", ["idle", "running", "waiting", "error", "paused"]),
      ...each("effort", ["none", "low", "medium", "high", "max"]),
      ["no manager, model or effort", { managerId: null, model: null, effort: null }],
    ], [
      ["manages itself", { managerId: "agent_1" }],
      ["unknown status", { status: "sleeping" }],
      ["unknown effort", { effort: "ultra" }],
      ["name at 81 characters", { name: x("n", 81) }],
      ["role at 81 characters", { role: x("r", 81) }],
      ["of no company", { companyId: null }],
    ]).concat(texts(p.WorkAgentSchema, "agent", agent, "name", 80), texts(p.WorkAgentSchema, "agent", agent, "role", 80), texts(p.WorkAgentSchema, "agent", agent, "model", 200)),
    connection: cases(p.WorkConnectionSchema, "connection", connection, [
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
      ["billing is null", { billing: null }],
      ["provider is an address", { provider: "https://example.com" }],
      ["provider at 81 characters", { provider: x("P", 81) }],
      ["label at 121 characters", { label: x("l", 121) }],
    ]).concat(texts(p.WorkConnectionSchema, "connection", connection, "label", 120)),
    computer: cases(p.WorkComputerSchema, "computer", computer, [
      ...each("surface", p.SURFACES),
      ...each("state", p.COMPUTER_STATES),
      ["never seen", { state: "unknown", lastSeenAt: null }],
    ], [
      ["a phone runs no work", { surface: "mobile" }],
      ["unknown state", { state: "asleep" }],
      ["name at 81 characters", { name: x("n", 81) }],
      ["lastSeenAt on an impossible date", { lastSeenAt: "2027-02-30T00:00:00Z" }],
    ]).concat(texts(p.WorkComputerSchema, "computer", computer, "name", 80)),
  };

  const C = p.ComputerMessageSchema;
  const step = { type: "run-step", ...ofStep, name: "Write the page", state: "running", reasoning: "The page is missing.", summary: null, stop: null, at: AT };
  const tool = { type: "run-tool", ...ofStep, callId: "call_1", tool: "file.write", state: "started", at: AT };
  const settle = { type: "run-settle", ...ofStep, callId: "call_2", model: "ANTHROPIC/claude-fable-5-2", inputTokens: 1200, outputTokens: 300, costMicros: 8100, basis: "provider", at: AT };
  const card = { type: "run-card", ...ofStep, cardId: "card_1", kind: "action", text: "Send the newsletter to 40 people?", actionHash: HASH, amountMicros: null };
  const end = { type: "run-end", ...claimed, outcome: "completed", summary: "The page is written.", stop: null, at: AT };
  const computerMessages = [
    ...cases(C, "run-claim", { type: "run-claim", messageId: "msg_00000001", runId: "run_1", computerId: COMPUTER }, [
      ["messageId at 64 characters", { messageId: x("m", 64) }],
    ], [
      ["messageId at 7 characters", { messageId: x("m", 7) }],
      ["messageId at 65 characters", { messageId: x("m", 65) }],
      ...BAD_IDS.map(([name, runId]): Change => [`runId ${name}`, { runId }]),
      ["computerId is no UUID", { computerId: "laptop" }],
    ]),
    ...cases(C, "run-heartbeat", { type: "run-heartbeat", ...claimed, sequence: 1 }, [["a later one", { sequence: 400 }]], [
      ["sequence 0", { sequence: 0 }],
      ["claimId is null", { claimId: null }],
    ]),
    ...cases(C, "run-step", step, [
      ...each("state", ["waiting", "completed", "failed", "unknown"]),
      ["stopped at a limit", { state: "stopped", stop, summary: "Two of three parts are done." }],
      ["a second attempt", { attempt: 2 }],
      ["reasoning at 4000 characters", { reasoning: x("r", p.MAX_TEXT_LEN) }],
    ], [
      ["blank reasoning", { reasoning: " " }],
      ["reasoning at 4001 characters", { reasoning: x("r", p.MAX_TEXT_LEN + 1) }],
      ["stopped without a limit", { state: "stopped" }],
      ["completed with a limit", { state: "completed", stop }],
      ["unknown state", { state: "done" }],
      ["attempt 0", { attempt: 0 }],
    ]),
    ...cases(C, "run-tool", tool, each("state", p.RUN_TOOL_STATES), [
      ["unknown state", { state: "done" }],
      ["tool with a space", { tool: "rm -rf" }],
      ["tool at 121 characters", { tool: x("t", 121) }],
    ]),
    ...cases(C, "run-settle", settle, [
      ["a cut call at its highest cost", { basis: "worst-case", inputTokens: null, outputTokens: null, costMicros: 90_000 }],
      ["a local model", { basis: "no-charge", model: "OLLAMA/llama", costMicros: 0 }],
      ["price not known", { basis: "unknown", costMicros: null }],
      ["a paid tool call without a model", { callId: "call_1", model: null, inputTokens: null, outputTokens: null, costMicros: 5 }],
    ], [
      ["unknown price written as 0", { basis: "unknown", costMicros: 0 }],
      ["known price without a cost", { costMicros: null }],
      ["no charge with a cost", { basis: "no-charge" }],
      ["unknown basis", { basis: "guess" }],
      ["negative cost", { costMicros: -1 }],
      ["cost in parts of a millionth", { costMicros: 0.5 }],
      ["negative tokens", { inputTokens: -1 }],
      ["input tokens without a model", { model: null, outputTokens: null }],
      ["output tokens without a model", { model: null, inputTokens: null }],
      ["model is empty", { model: "" }],
    ]),
    ...cases(C, "run-card", card, [
      ["spend with its amount", { kind: "spend", amountMicros: 2_500_000 }],
      ["spend with an amount nobody knows", { kind: "spend" }],
      ["question", { kind: "question", text: "Which colour?", actionHash: null }],
    ], [
      ["action without its hash", { actionHash: null }],
      ["spend without its hash", { kind: "spend", amountMicros: 1, actionHash: null }],
      ["question with a hash", { kind: "question" }],
      ["action with an amount", { amountMicros: 1 }],
      ["hash in capital letters", { actionHash: HASH.toUpperCase() }],
      ["hash at 63 characters", { actionHash: HASH.slice(1) }],
      ["blank text", { text: " " }],
      ["text at 4001 characters", { text: x("t", p.MAX_TEXT_LEN + 1) }],
      ["unknown kind", { kind: "limit" }],
    ]),
    ...cases(C, "run-end", end, [
      ...each("outcome", ["failed", "cancelled", "handed-back", "unknown"]),
      ["stopped at a limit", { outcome: "stopped", stop }],
      ["without a summary", { summary: null }],
    ], [
      ["stopped without a limit", { outcome: "stopped" }],
      ["completed with a limit", { stop }],
      ["unknown outcome", { outcome: "done" }],
    ]),
    ...texts(C, "run-step", step, "name", 120),
    ...texts(C, "run-step", step, "reasoning", p.MAX_TEXT_LEN),
    ...texts(C, "run-step", step, "summary"),
    ...texts(C, "run-settle", settle, "model", 200),
    ...texts(C, "run-card", card, "text"),
    ...texts(C, "run-end", end, "summary"),
    parseCase(C, "a server message is not a computer message", { type: "run-stop", ...claimed }, "invalid"),
    parseCase(C, "unknown type", { type: "run-log", ...claimed }, "invalid"),
  ];

  const S = p.ServerMessageSchema;
  const offer = { type: "run-offer", runId: "run_1", companyId: "comp_1", projectId: "proj_1", title: "Write the page", checkpointId: null };
  const decision = { type: "run-decision", ...claimed, cardId: "card_1", decision: "approved", actionHash: HASH, answer: null, decidedAt: AT };
  const serverMessages = [
    ...cases(S, "run-offer", offer, [
      ["goes on from a checkpoint", { checkpointId: "cp_12" }],
      ["of no project", { projectId: null }],
    ], [
      ["blank title", { title: "" }],
      ["title at 121 characters", { title: x("t", 121) }],
    ]),
    ...cases(S, "run-claimed", { type: "run-claimed", ...claimed, leaseMs: 90_000, budgetMicros: 5_000_000 }, [
      ["no limit set by the person", { budgetMicros: null }],
      ["nothing left to spend", { budgetMicros: 0 }],
      ["the longest lease", { leaseMs: 600_000 }],
    ], [
      ["lease of 0", { leaseMs: 0 }],
      ["lease over the longest", { leaseMs: 600_001 }],
      ["negative budget", { budgetMicros: -1 }],
    ]),
    ...cases(S, "run-ack", { type: "run-ack", ...claimed, duplicate: false, leaseMs: null }, [
      ["of a heartbeat", { leaseMs: 90_000 }],
      ["taken before", { duplicate: true }],
    ], [
      ["duplicate is null", { duplicate: null }],
      ["lease over the longest", { leaseMs: 600_001 }],
    ]),
    ...cases(S, "run-refused", { type: "run-refused", messageId: "msg_00000001", runId: "run_1", reason: "refused" }, each("reason", p.RUN_REFUSALS), [
      ["unknown reason", { reason: "other-account" }],
    ]),
    ...cases(S, "run-decision", decision, [
      ["rejected", { decision: "rejected", actionHash: null }],
      ["withdrawn", { decision: "withdrawn", actionHash: null }],
      ["answered", { decision: "answered", actionHash: null, answer: "Blue." }],
    ], [
      ["approved without the action", { actionHash: null }],
      ["rejected with an action", { decision: "rejected" }],
      ["answered without text", { decision: "answered", actionHash: null }],
      ["approved with text", { answer: "Yes, but later." }],
      ["unknown decision", { decision: "expired", actionHash: null }],
    ]),
    ...cases(S, "run-stop", { type: "run-stop", ...claimed }, [], [["claimId is empty", { claimId: "" }]]),
    ...texts(S, "run-offer", offer, "title", 120),
    ...texts(S, "run-decision", { ...decision, decision: "answered", actionHash: null, answer: "Blue." }, "answer"),
    parseCase(S, "a computer message is not a server message", { type: "run-heartbeat", ...claimed, sequence: 1 }, "invalid"),
    parseCase(S, "unknown type", { type: "run-pause", ...claimed }, "invalid"),
  ];

  // Fabricated secret shapes. Inputs on which both redaction profiles agree.
  const KEY = "sk-FAKEVECTOR1234567890", D = "«redacted»", LONG_ID = x("f", 40);
  // [name, schema, input, hand-written change]
  const redactRows: [string, Schema, Row, Row][] = [
    ["run-claim is untouched", C, { type: "run-claim", messageId: LONG_ID, runId: LONG_ID, computerId: COMPUTER }, {}],
    ["run-heartbeat is untouched", C, { type: "run-heartbeat", ...claimed, sequence: 1 }, {}],
    ["run-step: name, reasoning and summary", C, { ...step, runId: LONG_ID, name: `n ${KEY}`, reasoning: `r ${KEY}`, summary: `s ${KEY}` }, { name: `n ${D}`, reasoning: `r ${D}`, summary: `s ${D}` }],
    ["run-step: no summary stays null", C, step, {}],
    ["run-tool is untouched", C, { ...tool, callId: LONG_ID }, {}],
    ["run-settle: a long model name stays, a key does not", C, { ...settle, model: `P/${x("m", 40)} ${KEY}` }, { model: `P/${x("m", 40)} ${D}` }],
    ["run-settle: no model stays null", C, { ...settle, model: null, inputTokens: null, outputTokens: null }, {}],
    ["run-card: text, never the hash", C, { ...card, text: `Use ${KEY}?` }, { text: `Use ${D}?` }],
    ["run-end: summary", C, { ...end, summary: `s ${KEY}` }, { summary: `s ${D}` }],
    ["run-offer: title", S, { ...offer, runId: LONG_ID, title: `t ${KEY}` }, { title: `t ${D}` }],
    ["run-claimed is untouched", S, { type: "run-claimed", ...claimed, claimId: LONG_ID, leaseMs: 90_000, budgetMicros: null }, {}],
    ["run-ack is untouched", S, { type: "run-ack", ...claimed, duplicate: false, leaseMs: null }, {}],
    ["run-refused is untouched", S, { type: "run-refused", messageId: LONG_ID, runId: LONG_ID, reason: "refused" }, {}],
    ["run-decision: answer, never the hash", S, { ...decision, decision: "answered", actionHash: null, answer: `a ${KEY}` }, { answer: `a ${D}` }],
    ["run-decision: a yes is untouched", S, decision, {}],
    ["run-stop is untouched", S, { type: "run-stop", ...claimed }, {}],
  ];
  const redactWork: RedactionCase[] = redactRows.map(([name, schema, input, change]) => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) throw new Error(`vector "${name}": the input is not valid`);
    const output = { ...input, ...change };
    expectSame(name, p.redactWorkMessage(parsed.data as p.ComputerMessage | p.ServerMessage), output);
    return { name, input, output };
  });

  return {
    constants: {
      limitKinds: [...p.LIMIT_KINDS],
      limitScopes: [...p.LIMIT_SCOPES],
      stoppedRunStatuses: [...p.STOPPED_RUN_STATUSES],
      stoppedStepStatuses: [...p.STOPPED_STEP_STATUSES],
      stoppedChatStates: [...p.STOPPED_CHAT_STATES],
      sessionKinds: [...p.WORK_SESSION_KINDS],
      sessionStates: [...p.WORK_SESSION_STATES],
      connectionKinds: [...p.CONNECTION_KINDS],
      connectionStates: [...p.CONNECTION_STATES],
      connectionKeyPlaces: [...p.CONNECTION_KEY_PLACES],
      connectionBilling: [...p.CONNECTION_BILLING],
      computerStates: [...p.COMPUTER_STATES],
      computerSurfaces: [...p.SURFACES],
      agentStatuses: [...p.WorkAgentSchema.shape.status.options],
      agentEfforts: [...p.WorkAgentSchema.shape.effort.unwrap().options],
      stepStates: [...p.RUN_STEP_STATES],
      toolStates: [...p.RUN_TOOL_STATES],
      spendBases: [...p.SPEND_BASES],
      cardKinds: [...p.RUN_CARD_KINDS],
      endOutcomes: [...p.RUN_END_OUTCOMES],
      refusals: [...p.RUN_REFUSALS],
      cardDecisions: [...p.CARD_DECISIONS],
      computerMessageTypes: p.ComputerMessageSchema.options.map(o => o.shape.type.value),
      serverMessageTypes: p.ServerMessageSchema.options.map(o => o.shape.type.value),
      maxLeaseMs: p.MAX_LEASE_MS,
    },
    stops, stoppedWork, workEvents, continueCommands, records, computerMessages, serverMessages, redactWork,
  };
}

/** The additive relay types behind RELAY_COMMAND_RECEIPTS (relay-commands-v2.md), refused while it is off. */
export function buildReceiptVectors() {
  const E = p.SessionEventInputV2Schema, K = p.ControlCommandV2Schema;
  const steer = { type: "steer", message: "use tabs", commandId: "cmd_00000001", turnId: "run-1" };
  const optional = (schema: Schema, name: string, input: Row) => parseCase(schema, name, input, "valid", input);
  return {
    sessionEvents: [
      ...cases(E, "turn", { type: p.TURN, turnId: "chat-1" }, [["none open", { turnId: null }], ["at 128 characters", { turnId: x("t", 128) }]], [
        ["at 129 characters", { turnId: x("t", 129) }], ["begins with a dash", { turnId: "-1" }],
      ]),
      ...cases(E, "command-receipt", { type: p.COMMAND_RECEIPT, commandId: "cmd_00000001", outcome: "written" }, [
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
