/**
 * BRA-115 — golden vectors for the relay/daemon contract. This package is the single source:
 * the committed `vectors/relay-contract.json` must equal what the schemas produce, and the
 * consumer section below replays the committed file the same way the API, CLI and desktop do.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildRelayVectors, expectSame, parseCase, type RelayVectors } from "../contract-vectors";
import { serializeVectors } from "../vector-cases";
import {
  AgentRecordSchema,
  ComputerMessageSchema,
  ComputerRecordSchema,
  ConnectionRecordSchema,
  ControlCommandSchema,
  ControlCommandV2Schema,
  ProjectRecordSchema,
  ServerMessageSchema,
  SessionRecordSchema,
  SessionEventInputSchema,
  SessionEventInputV2Schema,
  StoppedWorkSchema,
  WorkCommandSchema,
  WorkEventSchema,
  WorkStopSchema,
  SessionRegistrationSchema,
  deliverableTo,
  parseIncludedEventTypes,
  redact,
  redactControlCommand,
  redactSessionEventInput,
  redactStructuredId,
  redactWorkMessage,
} from "../relay-protocol";
import { redactClient } from "../redact-client";
import { RUN_STATUSES } from "../run-status";
import * as rules from "../work-rules";

const FILE = join(__dirname, "../../vectors/relay-contract.json");
const SUM = `${FILE}.sha256`;
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

// Regenerate on purpose only: never in CI (a rewrite there would turn the equality test below into a no-op).
if (process.env.UPDATE_VECTORS === "1" && !process.env.CI) {
  const text = serializeVectors(buildRelayVectors());
  writeFileSync(FILE, text);
  writeFileSync(SUM, `${sha256(text)}  relay-contract.json\n`);
}
if (!existsSync(FILE)) throw new Error(`${FILE} is missing: run \`UPDATE_VECTORS=1 pnpm --filter @braavo/core test\` and commit it`);
const committed: RelayVectors = JSON.parse(readFileSync(FILE, "utf8"));

describe("relay contract vectors: file is the single source's output", () => {
  it("committed file equals the generated vectors (run UPDATE_VECTORS=1 to regenerate after a contract change)", () => {
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildRelayVectors())));
  });

  it("sidecar sha256 matches the exact file bytes, so a stale or hand-edited copy in another repo is detectable", () => {
    expect(committed.format).toBe(1);
    expect(readFileSync(SUM, "utf8")).toBe(`${sha256(readFileSync(FILE))}  relay-contract.json\n`);
  });

  it("RUN_STATUSES has the 7 values (mobile's 5-value copy was the drift)", () => {
    expect([...RUN_STATUSES]).toEqual(["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED"]);
    expect(committed.constants.runStatuses).toEqual([...RUN_STATUSES]);
  });

  it("surfaces are exactly desktop and cli: `web` is a companion, never a local session", () => {
    expect(committed.constants.surfaces).toEqual(["desktop", "cli"]);
  });
});

describe("relay contract vectors: consumer replay (what every client test does)", () => {
  const replayParse = (schema: { safeParse(v: unknown): { success: boolean; data?: unknown } }, cases: { name: string; input: unknown; expect: string; output?: unknown }[]) => {
    for (const c of cases) {
      const r = schema.safeParse(c.input);
      expect(r.success, c.name).toBe(c.expect === "valid");
      if (c.expect === "valid") expect(JSON.parse(JSON.stringify(r.data)), c.name).toEqual(c.output);
    }
  };

  it("registration", () => replayParse(SessionRegistrationSchema, committed.registration));
  it("session events", () => replayParse(SessionEventInputSchema, committed.sessionEvents));
  it("commands", () => replayParse(ControlCommandSchema, committed.commands));

  it("additive relay types behind the receipts switch", () => {
    replayParse(SessionEventInputV2Schema, committed.receipts.sessionEvents);
    replayParse(ControlCommandV2Schema, committed.receipts.commands);
  });

  it("work contract", () => {
    const w = committed.work;
    replayParse(WorkStopSchema, w.stops);
    replayParse(StoppedWorkSchema, w.stoppedWork);
    replayParse(WorkEventSchema, w.events);
    replayParse(WorkCommandSchema, w.commands);
    replayParse(ProjectRecordSchema, w.records.project);
    replayParse(SessionRecordSchema, w.records.session);
    replayParse(AgentRecordSchema, w.records.agent);
    replayParse(ConnectionRecordSchema, w.records.connection);
    replayParse(ComputerRecordSchema, w.records.computer);
    replayParse(ComputerMessageSchema, w.computerMessages);
    replayParse(ServerMessageSchema, w.serverMessages);
    for (const c of w.redactWork) {
      const message = [ComputerMessageSchema, ServerMessageSchema, WorkEventSchema].map(schema => schema.safeParse(c.input)).find(r => r.success);
      expect(JSON.parse(JSON.stringify(redactWorkMessage(message!.data!))), c.name).toEqual(c.output);
    }
  });

  it("work contract: the server's decisions", () => {
    const r = committed.work.rules;
    for (const c of r.claims) expect(rules.decideClaim(c.input.run, c.input.computerId), c.name).toEqual(c.output);
    for (const c of r.afterClaim) expect(rules.afterClaim(c.input.how, c.input.asked, c.input.atLimit), c.name).toBe(c.output);
    for (const c of r.starts) expect(rules.decideStart(c.input.call, c.input.card, c.input.roomMicros), c.name).toBe(c.output);
    for (const c of r.steps) expect(rules.fitsStep(c.input.message, c.input.last), c.name).toBe(c.output);
    for (const c of r.ends) expect(rules.mayEndAs(c.input.outcome, c.input.steps), c.name).toBe(c.output);
    for (const c of r.callEnds) expect(rules.decideCallEnd(c.input.call, c.input.last, c.input.state), c.name).toBe(c.output);
    for (const c of r.closes) expect(rules.decideClose(c.input.card, c.input.reason), c.name).toBe(c.output);
    for (const c of r.counted) expect(rules.countsAsUsed(c.input.maxMicros, c.input.resolved), c.name).toBe(c.output);
    for (const c of r.goOns) expect(rules.decideGoOn(c.input.now, c.input.pauseId), c.name).toBe(c.output);
    for (const c of r.resolves) expect(rules.decideResolve(c.input.call, c.input.claim), c.name).toBe(c.output);
    for (const c of r.messages) expect(rules.decideMessage(c.input.claim, c.input.message), c.name).toBe(c.output);
    for (const c of r.order) expect(rules.decideOrder(c.input.last, c.input.sequence), c.name).toBe(c.output);
    for (const c of r.follows) expect(rules.mayFollow(c.input.of, c.input.last, c.input.state), c.name).toBe(c.output);
    for (const c of r.settlements) expect(rules.decideSettle(c.input.call, c.input.booked, c.input.next), c.name).toBe(c.output);
    for (const c of r.decisions) expect(rules.mayDecide(c.input.card, c.input.decision), c.name).toBe(c.output);
    for (const c of r.continues) expect(rules.decideContinue(c.input.now, c.input.command), c.name).toEqual(c.output);
  });

  it("redact / redactStructuredId", () => {
    for (const c of committed.redactText) {
      expect(redact(c.input), c.name).toBe(c.server);
      expect(redactClient(c.input), c.name).toBe(c.client);
    }
    for (const c of committed.redactStructured) expect(redactStructuredId(c.input), c.name).toBe(c.output);
  });

  it("event and command redaction", () => {
    for (const c of committed.redactEvents) {
      expect(JSON.parse(JSON.stringify(redactSessionEventInput(SessionEventInputSchema.parse(c.input)))), c.name).toEqual(c.output);
    }
    for (const c of committed.redactCommands) {
      expect(JSON.parse(JSON.stringify(redactControlCommand(ControlCommandSchema.parse(c.input)))), c.name).toEqual(c.output);
    }
  });

  it("opt-in event types and delivery", () => {
    for (const c of committed.includedTypes) expect([...parseIncludedEventTypes(c.input ?? undefined)].sort(), c.name).toEqual(c.output);
    for (const c of committed.deliverable) expect(deliverableTo({ type: c.eventType }, new Set(c.included)), c.name).toBe(c.output);
  });

  it("limits mirror the exported constants", async () => {
    const m = await import("../relay-protocol");
    expect(committed.constants.limits).toEqual({
      maxTextLen: m.MAX_TEXT_LEN, maxOutputB64Len: m.MAX_OUTPUT_B64_LEN, maxActionIdLen: m.MAX_ACTION_ID_LEN,
      maxActionKindLen: m.MAX_ACTION_KIND_LEN, maxLabelLen: m.MAX_LABEL_LEN, maxCwdLen: m.MAX_CWD_LEN,
      maxSnapshotAgents: m.MAX_SNAPSHOT_AGENTS, maxSnapshotRoutines: m.MAX_SNAPSHOT_ROUTINES,
    });
  });

  it("the generator refuses a case whose hand-written expectation disagrees with the implementation", () => {
    expect(() => parseCase(SessionRegistrationSchema, "wrong expectation", { surface: "web" }, "valid")).toThrow(/expected valid/);
    expect(() => parseCase(SessionRegistrationSchema, "wrong want", { surface: "cli", label: " a " }, "valid", { surface: "cli", label: " a " })).toThrow(/hand-written expectation/);
    expect(() => expectSame("x", redact("plain"), "other")).toThrow(/hand-written expectation/);
  });
});

describe("work contract: complete, and not accepted anywhere yet", () => {
  type Row = { expect: string; input: unknown };
  const types = (union: { options: readonly { shape: { type: { value: string } } }[] }) => union.options.map(o => o.shape.type.value);
  const typeOf = (row: Row) => (row.input as { type?: string }).type;
  const w = committed.work;

  it.each([
    ["session events", types(SessionEventInputV2Schema as never), [...committed.sessionEvents, ...committed.receipts.sessionEvents]],
    ["commands", types(ControlCommandV2Schema as never), [...committed.commands, ...committed.receipts.commands]],
    ["computer messages", types(ComputerMessageSchema as never), w.computerMessages],
    ["server messages", types(ServerMessageSchema as never), w.serverMessages],
    ["work events", types(WorkEventSchema as never), w.events],
    ["work commands", types(WorkCommandSchema as never), w.commands],
  ] as [string, string[], Row[]][])("every type of %s has an accepted and a refused example", (_name, all, rows) => {
    for (const type of all) {
      expect(rows.some(r => r.expect === "valid" && typeOf(r) === type), `${type} accepted`).toBe(true);
      expect(rows.some(r => r.expect === "invalid" && typeOf(r) === type), `${type} refused`).toBe(true);
    }
  });

  it("every value of every list is used by an accepted example", () => {
    const seen = new Set<string>();
    const walk = (v: unknown): void => {
      if (typeof v === "string") seen.add(v);
      else if (v && typeof v === "object") Object.values(v).forEach(walk);
    };
    const visit = (v: unknown): void => {
      if (Array.isArray(v)) v.forEach(row => { if (row.expect === "valid") walk(row.output); });
      else if (v && typeof v === "object") Object.values(v).forEach(visit);
    };
    visit({ ...w, constants: undefined, rules: undefined });
    for (const [name, list] of Object.entries(w.constants)) {
      if (Array.isArray(list)) for (const value of list) expect(seen.has(value), `${name}: ${value}`).toBe(true);
    }
  });

  it("every accepted message of the work contract is refused by the unions the relay reads today", () => {
    const rows = [...w.computerMessages, ...w.serverMessages, ...w.events, ...w.commands].filter(r => r.expect === "valid");
    expect(rows.length).toBeGreaterThan(40);
    for (const row of rows) {
      for (const schema of [SessionEventInputSchema, SessionEventInputV2Schema, ControlCommandSchema, ControlCommandV2Schema]) {
        expect(schema.safeParse(row.input).success, row.name).toBe(false);
      }
    }
  });

  it("limit reached is no run status", () => {
    expect(RUN_STATUSES.some(s => /LIMIT/.test(s))).toBe(false);
    for (const status of w.constants.stoppedRunStatuses) expect(RUN_STATUSES).toContain(status);
  });

  it("the transition tables name every state, and nothing leaves the list of states", () => {
    for (const [next, states, said] of [[w.constants.stepNext, w.constants.stepStates, []], [w.constants.callNext, w.constants.callStates, ["happened", "did-not-happen"]]] as [Record<string, string[]>, string[], string[]][]) {
      expect(Object.keys(next).sort()).toEqual(["none", ...states, ...said].sort());
      for (const state of Object.values(next).flat()) expect(states).toContain(state);
    }
  });

  // Not in the vector file: a strict JSON reader refuses a whole file that holds half a character.
  it("free text with half a character is refused, a whole one is not", () => {
    const step = w.computerMessages.find(r => r.name === "run-step")!.input as Record<string, unknown>;
    for (const summary of ["a\ud83d", "\ude00b", "\ude00\ud83d"]) {
      expect(ComputerMessageSchema.safeParse({ ...step, summary }).success).toBe(false);
    }
    expect(ComputerMessageSchema.safeParse({ ...step, summary: "\ud83d\ude00" }).success).toBe(true);
  });

  it("the largest run fits: each step with its own agent and every kind of limit", () => {
    const claimed = w.serverMessages.find(r => r.name === "run-claimed")!.input as { work: { steps: object[]; agents: object[] }; limits: object[] };
    const ids = Array.from({ length: w.constants.limits.maxSteps }, (_, i) => `s${i}`);
    const kinds = w.constants.limitKinds.filter(limit => limit !== "money");
    const limits = [["run", "run_1"], ...ids.map(id => ["step", id])].flatMap(([scope, ownerId]) => kinds.map(limit => ({ limit, scope, ownerId, limitValue: 30, used: 0 })));
    const work = { ...claimed.work, steps: ids.map(stepId => ({ ...claimed.work.steps[0], stepId, agentId: stepId })), agents: ids.map(id => ({ ...claimed.work.agents[0], id })) };
    expect(ServerMessageSchema.safeParse({ ...claimed, work, limits }).success).toBe(true);
  });

  it("the work of a run stays inside its borders", () => {
    const claimed = w.serverMessages.find(r => r.name === "run-claimed")!.input as { work: { input: string; steps: object[]; agents: { id: string; tools: string[] }[] }; cards: object[]; limits: object[]; goesOnFrom: { doneCalls: object[]; finishedSteps: object[] } };
    const { work, cards, limits, goesOnFrom } = claimed;
    const fits = (change: object) => ServerMessageSchema.safeParse({ ...claimed, work: { ...work, ...change } }).success;
    const many = <T,>(n: number, value: T) => Array.from({ length: n }, () => value);
    const L = w.constants.limits;
    const agents = (n: number) => Array.from({ length: n }, (_, i) => ({ ...work.agents[0], id: i === 0 ? work.agents[0].id : `a${i}` }));
    const agent = (change: object) => ({ agents: [{ ...work.agents[0], ...change }] });
    const rows: [string, boolean, boolean][] = [
      ["input", fits({ input: "x".repeat(L.maxInputLen) }), fits({ input: "x".repeat(L.maxInputLen + 1) })],
      ["task", fits({ steps: [{ ...work.steps[0], task: "x".repeat(L.maxInstructionsLen) }] }), fits({ steps: [{ ...work.steps[0], task: "x".repeat(L.maxInstructionsLen + 1) }] })],
      ["steps", fits({ steps: many(L.maxSteps, work.steps[0]) }), fits({ steps: many(L.maxSteps + 1, work.steps[0]) })],
      ["agents", fits({ agents: agents(L.maxAgents) }), fits({ agents: agents(L.maxAgents + 1) })],
      ["tools", fits(agent({ tools: many(L.maxTools, "file.write") })), fits(agent({ tools: many(L.maxTools + 1, "file.write") }))],
      ["instructions", fits(agent({ instructions: "x".repeat(L.maxInstructionsLen) })), fits(agent({ instructions: "x".repeat(L.maxInstructionsLen + 1) }))],
      ["limits", ...([0, 1].map(more => ServerMessageSchema.safeParse({ ...claimed, limits: many(L.maxLimits + more, limits[0]) }).success) as [boolean, boolean])],
      ["done calls", ...([0, 1].map(more => ServerMessageSchema.safeParse({ ...claimed, goesOnFrom: { ...goesOnFrom, doneCalls: many(L.maxCalls + more, goesOnFrom.doneCalls[0]) } }).success) as [boolean, boolean])],
      ["finished steps", ...([0, 1].map(more => ServerMessageSchema.safeParse({ ...claimed, goesOnFrom: { ...goesOnFrom, finishedSteps: many(L.maxSteps + more, goesOnFrom.finishedSteps[0]) } }).success) as [boolean, boolean])],
      ["cards", ...([0, 1].map(more => ServerMessageSchema.safeParse({ ...claimed, cards: many(L.maxClaimCards + more, cards[0]) }).success) as [boolean, boolean])],
    ];
    expect(rows).toEqual(rows.map(([name]) => [name, true, false]));
  });
});
