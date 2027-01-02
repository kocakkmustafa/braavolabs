/**
 * BRA-115 — the API's relay protocol copy replays the shared golden vectors (single source:
 * packages/braavo-core/vectors/relay-contract.json). The API copy is byte-identical to
 * @braavo/core's (parity.test.ts); this proves the behaviour too, on the same cases the CLI,
 * desktop and (later) mobile/Rust consume.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as protocol from "../protocol";
import {
  BASE_EVENT_TYPES, ControlCommandSchema, SESSION_STATES, SURFACES, SessionEventInputSchema, SessionRegistrationSchema,
  deliverableTo, parseIncludedEventTypes, redact, redactControlCommand, redactSessionEventInput, redactStructuredId,
  MAX_TEXT_LEN, MAX_OUTPUT_B64_LEN, MAX_ACTION_ID_LEN, MAX_ACTION_KIND_LEN, MAX_LABEL_LEN, MAX_CWD_LEN,
  MAX_SNAPSHOT_AGENTS, MAX_SNAPSHOT_ROUTINES,
} from "../protocol";

const v = JSON.parse(readFileSync(join(__dirname, "../../../../../braavo-core/vectors/relay-contract.json"), "utf8"));
const json = (x: unknown) => JSON.parse(JSON.stringify(x));

type Case = { name: string; input: unknown; expect: string; output?: unknown };
const replay = (schema: { safeParse(i: unknown): { success: boolean; data?: unknown } }, cases: Case[]) => {
  for (const c of cases) {
    const r = schema.safeParse(c.input);
    expect(r.success, c.name).toBe(c.expect === "valid");
    if (c.expect === "valid") expect(json(r.data), c.name).toEqual(c.output);
  }
};

describe("API relay protocol replays the shared contract vectors", () => {
  it("constants", () => {
    expect([...SURFACES]).toEqual(v.constants.surfaces);
    expect([...SESSION_STATES]).toEqual(v.constants.sessionStates);
    expect([...BASE_EVENT_TYPES]).toEqual(v.constants.baseEventTypes);
    expect(v.constants.limits).toEqual({
      maxTextLen: MAX_TEXT_LEN, maxOutputB64Len: MAX_OUTPUT_B64_LEN, maxActionIdLen: MAX_ACTION_ID_LEN,
      maxActionKindLen: MAX_ACTION_KIND_LEN, maxLabelLen: MAX_LABEL_LEN, maxCwdLen: MAX_CWD_LEN,
      maxSnapshotAgents: MAX_SNAPSHOT_AGENTS, maxSnapshotRoutines: MAX_SNAPSHOT_ROUTINES,
    });
  });
  it("registration", () => replay(SessionRegistrationSchema, v.registration));
  it("session events", () => replay(SessionEventInputSchema, v.sessionEvents));
  it("commands", () => replay(ControlCommandSchema, v.commands));
  it("redaction", () => {
    // The API is the `server` profile; clients replay the `client` profile (stricter base64-aware run).
    for (const c of v.redactText) expect(redact(c.input), c.name).toBe(c.server);
    for (const c of v.redactStructured) expect(redactStructuredId(c.input), c.name).toBe(c.output);
    for (const c of v.redactEvents) expect(json(redactSessionEventInput(SessionEventInputSchema.parse(c.input))), c.name).toEqual(c.output);
    for (const c of v.redactCommands) expect(json(redactControlCommand(ControlCommandSchema.parse(c.input))), c.name).toEqual(c.output);
  });
  it("additive relay types behind the receipts switch", () => {
    replay(protocol.SessionEventInputV2Schema, v.receipts.sessionEvents);
    replay(protocol.ControlCommandV2Schema, v.receipts.commands);
  });
  it("work contract", () => {
    const w = v.work;
    replay(protocol.WorkStopSchema, w.stops);
    replay(protocol.StoppedWorkSchema, w.stoppedWork);
    replay(protocol.WorkEventSchema, w.events);
    replay(protocol.WorkCommandSchema, w.commands);
    replay(protocol.ProjectRecordSchema, w.records.project);
    replay(protocol.SessionRecordSchema, w.records.session);
    replay(protocol.AgentRecordSchema, w.records.agent);
    replay(protocol.ConnectionRecordSchema, w.records.connection);
    replay(protocol.ComputerRecordSchema, w.records.computer);
    replay(protocol.ComputerMessageSchema, w.computerMessages);
    replay(protocol.ServerMessageSchema, w.serverMessages);
    for (const c of w.redactWork) {
      const message = [protocol.ComputerMessageSchema, protocol.ServerMessageSchema, protocol.WorkEventSchema].map(schema => schema.safeParse(c.input)).find(r => r.success);
      expect(json(protocol.redactWorkMessage(message!.data!)), c.name).toEqual(c.output);
    }
  });
  it("opt-in types and delivery", () => {
    for (const c of v.includedTypes) expect([...parseIncludedEventTypes(c.input ?? undefined)].sort(), c.name).toEqual(c.output);
    for (const c of v.deliverable) expect(deliverableTo({ type: c.eventType }, new Set<string>(c.included)), c.name).toBe(c.output);
  });
});
