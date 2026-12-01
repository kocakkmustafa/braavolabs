/**
 * BRA-115 — golden vectors for the relay/daemon contract. This package is the single source:
 * the committed `vectors/relay-contract.json` must equal what the schemas produce, and the
 * consumer section below replays the committed file the same way the API, CLI and desktop do.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildRelayVectors, type RelayVectors } from "../contract-vectors";
import {
  ControlCommandSchema,
  SessionEventInputSchema,
  SessionRegistrationSchema,
  deliverableTo,
  parseIncludedEventTypes,
  redact,
  redactControlCommand,
  redactSessionEventInput,
  redactStructuredId,
} from "../relay-protocol";
import { redactClient } from "../redact-client";
import { RUN_STATUSES } from "../run-status";

const FILE = join(__dirname, "../../vectors/relay-contract.json");
const serialize = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

if (process.env.UPDATE_VECTORS === "1") writeFileSync(FILE, serialize(buildRelayVectors()));

const committed: RelayVectors = existsSync(FILE) ? JSON.parse(readFileSync(FILE, "utf8")) : (undefined as never);

describe("relay contract vectors: file is the single source's output", () => {
  it("committed file equals the generated vectors (run UPDATE_VECTORS=1 to regenerate after a contract change)", () => {
    expect(committed).toEqual(JSON.parse(JSON.stringify(buildRelayVectors())));
  });

  it("digest covers every section, so a copy edited by hand is detectable", () => {
    const { format, digest, ...body } = committed;
    expect(format).toBe(1);
    expect(createHash("sha256").update(JSON.stringify(body)).digest("hex")).toBe(digest);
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

  it("the generator refuses a case whose hand-written expectation disagrees with the schema", () => {
    expect(SessionRegistrationSchema.safeParse({ surface: "web" }).success).toBe(false);
  });
});
