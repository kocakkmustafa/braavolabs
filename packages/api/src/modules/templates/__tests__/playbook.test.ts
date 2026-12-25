import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
import {
  assertPlaybookEdit, definitionDigest, importedPlaybookConfig, inheritCap, isPlaybookConfig, lastLegMs,
  playbookCaptureEnabled, playbookRunRefusal, readAnyPlaybookMarker, readPlaybookMarker, replayBudget,
} from "../playbook";
import { agentsDigest, authorityDigest, canonicalJson, settingsDigest } from "../playbook-pins";
import { decodeTeamFile, encodeTeamFile } from "../team-file";

const def = { steps: [{ name: "Draft", order: 0, agentRole: "writer", config: { b: 1, a: 2 } }], pipelineType: "SEQUENTIAL", managerAgentId: null, maxDelegationDepth: 3 };
const hex = "a".repeat(64);
const marker = (over: Record<string, unknown> = {}) => ({
  v: 1, sourceRunId: "r1", sourcePipelineId: "p1", capturedBy: "u1", permissionsOf: "u1", capturedAt: new Date(0).toISOString(),
  definitionDigest: hex, agentsDigest: hex, settingsDigest: hex, authorityDigest: hex, cap: { maxSteps: 2, warnRatio: 0.8 }, capSource: { maxSteps: "observed" }, ...over,
});

describe("playbook digests", () => {
  it("canonical JSON ignores key order and undefined", () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined, e: 2 }] })).toBe(canonicalJson({ a: [{ e: 2, d: 1 }], b: 1 }));
  });
  it("definition digest changes with steps or topology, not with key order", () => {
    const d = definitionDigest(def);
    expect(definitionDigest({ ...def, steps: [{ config: { a: 2, b: 1 }, agentRole: "writer", order: 0, name: "Draft" }] })).toBe(d);
    expect(definitionDigest({ ...def, steps: [{ ...def.steps[0], agentRole: "other" }] })).not.toBe(d);
    expect(definitionDigest({ ...def, maxDelegationDepth: 4 })).not.toBe(d);
    expect(definitionDigest({ ...def, managerAgentId: "m" })).not.toBe(d);
  });
  it("agent digest is order free and changes on any add or edit", () => {
    const a = { id: "a", updatedAt: new Date(1) };
    const b = { id: "b", updatedAt: new Date(2) };
    expect(agentsDigest([a, b])).toBe(agentsDigest([b, a]));
    expect(agentsDigest([a, { ...b, updatedAt: new Date(3) }])).not.toBe(agentsDigest([a, b]));
    expect(agentsDigest([a])).not.toBe(agentsDigest([a, b]));
  });
  it("settings digest moves with everything that steers an agent, not with secrets or the monthly limit", () => {
    const base = { config: { brand_voice: "calm", modelMode: "auto" }, teamApprovalFloor: null, description: "d", primitives: ["SALES"] };
    const d = settingsDigest(base);
    const secret = { webhookSecret: randomUUID(), intakeSources: {}, providerSignatures: {}, monthlyBudgetUsd: 5 };
    expect(settingsDigest({ ...base, config: { ...secret, modelMode: "auto", brand_voice: "calm" } })).toBe(d);
    for (const other of [
      { ...base, config: { ...base.config, brand_voice: "loud" } }, { ...base, config: { ...base.config, later: 1 } },
      { ...base, config: "odd" }, { ...base, config: [] }, { ...base, config: null },
      { ...base, teamApprovalFloor: "SUPERVISED" }, { ...base, description: null }, { ...base, primitives: [] },
    ]) expect(settingsDigest(other)).not.toBe(d);
    expect(settingsDigest({ config: null })).toBe(settingsDigest({ config: {} }));
  });
  it("authority digest is order free and asks only for the run owner's rows and the connectors these agents name", async () => {
    const row = (toolName: string) => ({ agentId: "a", installationId: "i", toolName, baseline: "ask", restriction: "deny", providerAccountRef: null });
    const install = { id: "i", accountRevision: "1", scopes: ["read", "find"], audience: null, cachedToolsManifest: [{ name: "read", description: "Send" }, { name: "other" }],
      connector: { mcpServerUrl: "https://one.example.invalid/mcp", authMethod: "NONE" } };
    const db = (rows: object[], over: object = {}, connections: object[] = []) => ({
      integration: { findMany: vi.fn(async () => connections) },
      mcpBinding: { findMany: vi.fn(async () => rows) }, mcpPreference: { findMany: vi.fn(async () => []) },
      tenantConnector: { findMany: vi.fn(async () => [{ ...install, ...over }]) },
    });
    const read = (d: ReturnType<typeof db>, tools: unknown = ["read_file", "mcp_crm_read", 5]) => authorityDigest(d as never, "t", "c", [{ id: "a", tools }], "u");
    const first = db([row("x"), row("y")]);
    expect(await read(first)).toBe(await read(db([row("y"), row("x")])));
    expect(await read(db([row("x")]))).not.toBe(await read(first));
    for (const model of [first.mcpBinding, first.mcpPreference]) {
      expect(model.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "t", accountId: "u", agentId: { in: ["a"] } } }));
    }
    expect(first.tenantConnector.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: "t", connector: { slug: { in: ["crm"] } }, OR: [{ profile: "default" }, { id: { in: [] } }] },
    }));
    expect(await read(db([row("x"), row("y")], { scopes: ["find", "read"] }))).toBe(await read(first));
    for (const same of [{ audience: "https://one.example.invalid" }, { cachedToolsManifest: [{ name: "read", description: "Send" }] }]) {
      expect(await read(db([row("x"), row("y")], same))).toBe(await read(first));
    }
    expect(first.integration.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: "c", company: { tenantId: "t" } } }));
    expect(await read(db([row("x"), row("y")], {}, [{ id: "k", credentials: "one" }]))).not.toBe(await read(db([row("x"), row("y")], {}, [{ id: "k", credentials: "two" }])));
    for (const over of [{ scopes: ["read"] }, { accountRevision: "2" }, { audience: "https://other.example.invalid" }, { cachedToolsManifest: [{ name: "read", description: "List" }] },
      { cachedToolsManifest: "odd" }, { connector: { ...install.connector, mcpServerUrl: "https://one.example.invalid/admin" } }]) {
      expect(await read(db([row("x"), row("y")], over))).not.toBe(await read(first));
    }
    // Agents without a connector tool, or with an odd list, ask for none.
    for (const tools of [["read_file"], "odd", null]) {
      const none = db([]);
      await read(none, tools);
      expect(none.tenantConnector.findMany).not.toHaveBeenCalled();
    }
  });
});

describe("cap inheritance", () => {
  it("inherits every job budget limit and takes the lower USD of jobBudget and budgetUsd", () => {
    const { cap, capSource } = inheritCap({ jobBudget: { maxUsd: 5, maxTokens: 1000, maxSteps: 4, timeoutMs: 60000, maxRetries: 1, warnRatio: 0.5 }, budgetUsd: 2, observedSteps: 3 });
    expect(cap).toEqual({ maxUsd: 2, maxTokens: 1000, maxSteps: 4, timeoutMs: 60000, maxRetries: 1, warnRatio: 0.5 });
    expect(capSource).toEqual({ maxUsd: "inherited", maxTokens: "inherited", maxSteps: "inherited", timeoutMs: "inherited", maxRetries: "inherited" });
  });
  it("bounds steps by the observed count when the run had no step limit", () => {
    const { cap, capSource } = inheritCap({ jobBudget: null, budgetUsd: null, observedSteps: 3 });
    expect(cap).toEqual({ maxSteps: 3, warnRatio: 0.8 });
    expect(capSource).toEqual({ maxSteps: "observed" });
  });
  it("treats budgetUsd 0 as no budget and never makes up a USD limit", () => {
    expect(inheritCap({ jobBudget: null, budgetUsd: 0, observedSteps: 1 }).cap).toEqual({ maxSteps: 1, warnRatio: 0.8 });
    expect(inheritCap({ jobBudget: { maxUsd: 0.1, warnRatio: 0.8 }, budgetUsd: null, observedSteps: 2 }).capSource.maxUsd).toBe("inherited");
  });
  it("does not apply a USD limit that an earlier capture took from the cost, and keeps one a person set", () => {
    const cap = { maxSteps: 2, maxUsd: 0.02, warnRatio: 0.8 };
    const read = (maxUsd: "observed" | "inherited") =>
      readPlaybookMarker({ playbook: marker({ cap: { ...cap }, capSource: { maxSteps: "observed", maxUsd } }) });
    expect(read("observed")).toMatchObject({ cap: { maxSteps: 2, warnRatio: 0.8 }, capSource: { maxSteps: "observed" } });
    expect(read("observed")!.cap.maxUsd).toBeUndefined();
    expect(read("inherited")!.cap).toEqual(cap);
  });
  it("keeps a lower jobBudget USD over a higher budgetUsd", () => {
    expect(inheritCap({ jobBudget: { maxUsd: 1, warnRatio: 0.8 }, budgetUsd: 9, observedSteps: 1 }).cap.maxUsd).toBe(1);
  });
});

describe("replay limit", () => {
  const cap = { maxUsd: 2, maxSteps: 3, warnRatio: 0.8 };
  it("fills missing dimensions from the cap", () => {
    expect(replayBudget(cap, null)).toEqual({ maxUsd: 2, maxSteps: 3, warnRatio: 0.8 });
  });
  it("lets a request tighten the cap and add uncapped dimensions", () => {
    expect(replayBudget(cap, { maxUsd: 1, maxTokens: 50, warnRatio: 0.5 })).toEqual({ maxUsd: 1, maxSteps: 3, maxTokens: 50, warnRatio: 0.5 });
  });
  it("keeps the earlier warning ratio of cap and request", () => {
    expect(replayBudget({ maxSteps: 3, warnRatio: 0.5 }, { maxSteps: 2, warnRatio: 0.8 }).warnRatio).toBe(0.5);
  });
  it("accepts exactly the cap", () => {
    expect(replayBudget(cap, { maxUsd: 2, maxSteps: 3, warnRatio: 0.8 })).toEqual(cap);
  });
  it("refuses any dimension above the cap", () => {
    expect(() => replayBudget(cap, { maxUsd: 2.01, warnRatio: 0.8 })).toThrow(/maxUsd .* above this playbook's replay limit/);
    expect(() => replayBudget(cap, { maxSteps: 4, warnRatio: 0.8 })).toThrow(/maxSteps/);
  });
});

describe("time of the last leg", () => {
  const at = (ms: number) => new Date(ms);
  it("is the time between start and end, and unknown when it cannot be proved", () => {
    expect(lastLegMs({ startedAt: at(10), completedAt: at(25) })).toBe(15);
    expect(lastLegMs({ startedAt: at(10), completedAt: at(10) })).toBe(0);
    for (const run of [{ startedAt: null, completedAt: at(1) }, { startedAt: at(1), completedAt: null }, { startedAt: at(2), completedAt: at(1) }]) {
      expect(lastLegMs(run)).toBeNull();
    }
  });
});

describe("a playbook in a team file", () => {
  const team = (pipeline: object) => ({
    name: "Team", description: null, primitives: [],
    agents: [{ handle: "h", name: "Writer", role: "writer", systemPrompt: "", model: "m", maxTokens: 10, tools: [] }],
    pipelines: [{ name: "Job", trigger: "MANUAL", pipelineType: "SEQUENTIAL", maxDelegationDepth: 3, steps: [{ name: "Draft", agentRole: "writer", order: 0 }], ...pipeline }],
  });
  const cap = { maxUsd: 1.5, maxSteps: 2, warnRatio: 0.8 };
  it("takes its limit along and nothing else of its settings", () => {
    const file = encodeTeamFile(team({ config: { playbookCap: cap, note: "private" } }));
    expect(file).not.toContain("private");
    expect(decodeTeamFile(file).pipelines[0].config).toEqual({ playbookCap: cap });
  });
  it("writes an ordinary job exactly as before", () => {
    for (const config of [undefined, null, {}, "odd", { webhookEvents: [] }]) {
      expect(encodeTeamFile(team({ config }))).toMatch(/"steps":\[[^\]]*\],"config":\{\}\}\],"memorySeeds":\[\]/);
    }
  });
  it("refuses a limit that cannot be read, or one on a job that starts by itself", () => {
    for (const pipeline of [
      { config: { playbookCap: null } }, { config: { playbookCap: "x" } }, { config: { playbookCap: { maxUsd: -1 } } },
      { config: { playbookCap: { ...cap, extra: 1 } } }, { trigger: "WEBHOOK", config: { playbookCap: cap } },
      { trigger: "SCHEDULED", schedule: "0 9 * * *", config: { playbookCap: cap } },
    ]) expect(() => encodeTeamFile(team(pipeline))).toThrow(/Invalid template definition/);
  });
});

describe("marker and freeze", () => {
  it("reads no marker on an ordinary config", () => {
    expect(readPlaybookMarker({})).toBeNull();
    expect(readPlaybookMarker(null)).toBeNull();
    expect(readPlaybookMarker([])).toBeNull();
    expect(isPlaybookConfig({ webhookEvents: [] })).toBe(false);
  });
  it("parses a valid marker and refuses a damaged one (fail closed)", () => {
    expect(readPlaybookMarker({ playbook: marker() })?.sourceRunId).toBe("r1");
    for (const bad of [marker({ v: 2 }), marker({ cap: { maxSteps: -1 } }), marker({ extra: 1 }), marker({ definitionDigest: "x" }), null, "x"]) {
      expect(() => readPlaybookMarker({ playbook: bad })).toThrow(/damaged/);
    }
  });
  it("tells an imported playbook from a captured one and refuses a mix of the two", () => {
    const config = importedPlaybookConfig({ maxSteps: 2, warnRatio: 0.8 });
    expect(readPlaybookMarker(config)).toBeNull();
    expect(readAnyPlaybookMarker(config)?.cap).toEqual({ maxSteps: 2, warnRatio: 0.8 });
    expect(isPlaybookConfig(config)).toBe(true);
    for (const bad of [{ ...marker(), imported: true }, { ...config.playbook, imported: false }, { ...config.playbook, cap: null }]) {
      expect(() => readAnyPlaybookMarker({ playbook: bad })).toThrow(/damaged/);
    }
  });
  it("freezes trigger, schedule and steps on a playbook, damaged or not, and allows other edits", () => {
    for (const config of [{ playbook: marker() }, { playbook: "damaged" }]) {
      expect(() => assertPlaybookEdit(config, { trigger: "SCHEDULED" })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, { schedule: "* * * * *" })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, { steps: [] })).toThrow(/frozen/);
      expect(() => assertPlaybookEdit(config, {})).not.toThrow();
    }
    expect(() => assertPlaybookEdit({}, { trigger: "SCHEDULED", steps: [] })).not.toThrow();
  });
  it("lets the steps of an imported playbook be written anew, never its trigger or schedule", () => {
    const config = importedPlaybookConfig({ maxSteps: 2, warnRatio: 0.8 });
    expect(() => assertPlaybookEdit(config, { steps: [] })).not.toThrow();
    for (const patch of [{ trigger: "SCHEDULED" }, { schedule: "* * * * *" }, { trigger: "MANUAL", steps: [] }]) {
      expect(() => assertPlaybookEdit(config, patch)).toThrow(/frozen/);
    }
    expect(() => assertPlaybookEdit({ playbook: { ...config.playbook, cap: null } }, { steps: [] })).toThrow(/frozen/);
  });
  it("capture flag is off unless exactly true", () => {
    const prev = process.env.PLAYBOOK_CAPTURE;
    try {
      delete process.env.PLAYBOOK_CAPTURE; expect(playbookCaptureEnabled()).toBe(false);
      process.env.PLAYBOOK_CAPTURE = "1"; expect(playbookCaptureEnabled()).toBe(false);
      process.env.PLAYBOOK_CAPTURE = "true"; expect(playbookCaptureEnabled()).toBe(true);
    } finally { if (prev === undefined) delete process.env.PLAYBOOK_CAPTURE; else process.env.PLAYBOOK_CAPTURE = prev; }
  });
});

describe("runner gate", () => {
  const agents = [{ id: "a", updatedAt: new Date(1) }];
  const config = { playbook: marker({ definitionDigest: definitionDigest(def), agentsDigest: agentsDigest(agents), settingsDigest: settingsDigest({ config: {} }), cap: { maxUsd: 1, maxSteps: 2, warnRatio: 0.8 }, capSource: { maxUsd: "inherited", maxSteps: "observed" } }) };
  const run = (over: Record<string, unknown> = {}, pOver: Record<string, unknown> = {}) => ({
    trigger: "manual", jobBudget: { maxUsd: 1, maxSteps: 2, warnRatio: 0.8 }, ...over,
    pipeline: { ...def, trigger: "MANUAL", config, company: { id: "c", agents, config: {} }, ...pOver },
  });
  it("lets ordinary pipelines and capped hand-started replays through", () => {
    expect(playbookRunRefusal(run({ trigger: "webhook:x", jobBudget: null }, { config: {}, trigger: "WEBHOOK" }))).toBeNull();
    expect(playbookRunRefusal(run())).toBeNull();
    expect(playbookRunRefusal(run({ jobBudget: { maxUsd: 0.5, maxSteps: 1, maxTokens: 9, warnRatio: 0.5 } }))).toBeNull();
  });
  it("refuses automatic, uncapped, over-cap, changed or damaged playbook runs", () => {
    expect(playbookRunRefusal(run({ trigger: "webhook:orders" }, { trigger: "WEBHOOK" }))).toBe("playbook_not_manual");
    expect(playbookRunRefusal(run({ trigger: "scheduled" }))).toBe("playbook_not_manual");
    expect(playbookRunRefusal(run({}, { trigger: "WEBHOOK" }))).toBe("playbook_not_manual");
    expect(playbookRunRefusal(run({ jobBudget: null }))).toBe("playbook_over_cap");
    expect(playbookRunRefusal(run({ jobBudget: { maxSteps: 2 } }))).toBe("playbook_over_cap");
    expect(playbookRunRefusal(run({ jobBudget: { maxUsd: 1.5, maxSteps: 2 } }))).toBe("playbook_over_cap");
    expect(playbookRunRefusal(run({ jobBudget: { maxUsd: "x" } }))).toBe("playbook_over_cap");
    expect(playbookRunRefusal(run({}, { steps: [] }))).toBe("playbook_definition_changed");
    expect(playbookRunRefusal(run({}, { company: { id: "c", agents: [{ id: "a", updatedAt: new Date(2) }], config: {} } }))).toBe("playbook_agents_changed");
    expect(playbookRunRefusal(run({}, { company: { id: "c", agents, config: { brand_voice: "loud" } } }))).toBe("playbook_settings_changed");
    expect(playbookRunRefusal(run({}, { config: { playbook: "x" } }))).toBe("playbook_damaged");
  });
  it("holds an imported playbook to its cap and a start by hand, whatever its steps, agents and settings are", () => {
    const imported = { config: importedPlaybookConfig({ maxUsd: 1, maxSteps: 2, warnRatio: 0.8 }), company: { id: "c", agents: [], config: "odd" } };
    expect(playbookRunRefusal(run({}, imported))).toBeNull();
    expect(playbookRunRefusal(run({ trigger: "scheduled" }, imported))).toBe("playbook_not_manual");
    expect(playbookRunRefusal(run({ jobBudget: { maxUsd: 2, maxSteps: 2 } }, imported))).toBe("playbook_over_cap");
    expect(playbookRunRefusal(run({}, { ...imported, steps: [] }))).toBeNull();
  });
});
