/**
 * BRA-111b — template publish (export snapshot) and install (materialise) reject pipelines whose step names
 * are reserved for the hierarchical runner's bookkeeping rows (`manager:dispatch`, `delegate:*`).
 * Install throws inside the transaction callback, so nothing it wrote is committed (real tenantTx rolls back).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../company/company-capacity", () => ({ assertCompanyCapacity: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../company/agent-capacity", () => ({ assertAgentBatchCapacity: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../company/owner-seed", () => ({ seedCreatorAsOwner: vi.fn().mockResolvedValue(undefined) }));

const m = vi.hoisted(() => ({
  companyFindFirst: vi.fn(),
  agentFindMany: vi.fn(),
  pipelineFindMany: vi.fn(),
  memoryFindMany: vi.fn(),
  tenantTx: vi.fn(),
  pipelineCreate: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findFirst: m.companyFindFirst },
    agent: { findMany: m.agentFindMany },
    pipeline: { findMany: m.pipelineFindMany },
    memoryItem: { findMany: m.memoryFindMany },
  },
  tenantTx: m.tenantTx,
}));

import {
  assertSnapshotPublishable,
  exportCompanyToTemplate,
  materialiseTemplate,
  type CompanyTemplateSnapshot,
} from "../templates.service";

const stepsOf = (...names: string[]) => names.map((name, order) => ({ name, agentRole: "worker", order }));

const pipelineRow = (steps: unknown) => ({
  name: "P", description: null, trigger: "MANUAL", schedule: null, pipelineType: "SEQUENTIAL",
  managerAgentId: null, maxDelegationDepth: 3, steps, config: {},
});

const worker = { handle: "worker-id", name: "Editor", role: "worker", systemPrompt: "[redacted]",
  model: "small", maxTokens: 500, tools: [] };

const snapshot = (steps: unknown): CompanyTemplateSnapshot => ({
  name: "T",
  description: null,
  primitives: [],
  agents: [worker],
  pipelines: [
    {
      name: "P", trigger: "MANUAL", pipelineType: "SEQUENTIAL", maxDelegationDepth: 3, steps, config: {},
    } as CompanyTemplateSnapshot["pipelines"][number],
  ],
  memorySeeds: [],
});

beforeEach(() => {
  vi.clearAllMocks();
  m.companyFindFirst.mockResolvedValue({ id: "co-1", name: "C", description: null, primitives: [] });
  m.agentFindMany.mockResolvedValue([{ ...worker, id: worker.handle }]);
  m.pipelineFindMany.mockResolvedValue([]);
  m.memoryFindMany.mockResolvedValue([]);
  m.tenantTx.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn({
      company: { create: vi.fn().mockResolvedValue({ id: "co-new", slug: "s" }) },
      agent: { create: vi.fn().mockResolvedValue({ id: "new-worker" }) },
      pipeline: { create: m.pipelineCreate },
      memoryItem: { create: vi.fn() },
      companyTemplate: { update: vi.fn() },
      templateInstall: { create: vi.fn() },
      activityLog: { create: vi.fn() },
    }),
  );
});

describe("publish snapshot", () => {
  it("export itself (also used by the read-only micro-app export) still works for a legacy reserved step name", async () => {
    m.pipelineFindMany.mockResolvedValue([pipelineRow(stepsOf("ok", "manager:dispatch"))]);
    const snap = await exportCompanyToTemplate("co-1", "tenant-1");
    expect(snap.pipelines).toHaveLength(1);
  });

  it.each(["manager:dispatch", "delegate:legacy"])("assertSnapshotPublishable rejects a %s step (422)", async (name) => {
    m.pipelineFindMany.mockResolvedValue([pipelineRow(stepsOf("ok", name))]);
    const snap = await exportCompanyToTemplate("co-1", "tenant-1");
    expect(() => assertSnapshotPublishable(snap)).toThrowError(expect.objectContaining({ statusCode: 422 }));
  });

  it("clean pipelines are publishable", async () => {
    m.pipelineFindMany.mockResolvedValue([pipelineRow(stepsOf("a", "b"))]);
    const snap = await exportCompanyToTemplate("co-1", "tenant-1");
    expect(() => assertSnapshotPublishable(snap)).not.toThrow();
  });
});

describe("materialiseTemplate (install)", () => {
  it.each(["manager:dispatch", "Delegate:x"])("a snapshot with a %s step is rejected (422), no pipeline written", async (name) => {
    await expect(materialiseTemplate("tpl-1", "tenant-1", snapshot(stepsOf("ok", name)), {}, undefined, { role: "OWNER" })).rejects.toMatchObject({
      statusCode: 422,
    });
    expect(m.pipelineCreate).not.toHaveBeenCalled();
  });

  it("a clean snapshot installs", async () => {
    await expect(materialiseTemplate("tpl-1", "tenant-1", snapshot(stepsOf("a", "b")), {}, undefined, { role: "OWNER" })).resolves.toMatchObject({
      companyId: "co-new",
    });
    expect(m.pipelineCreate).toHaveBeenCalledTimes(1);
  });
});

describe("portable company definitions", () => {
  it("excludes memory and nested credentials, preserves approval and rewires the manager", async () => {
    m.memoryFindMany.mockResolvedValue([{ type: "SEMANTIC", content: "private-memory" }]);
    m.companyFindFirst.mockResolvedValue({ id: "co-1", name: "Draft", description: "token=private-note",
      primitives: ["CONTENT", { nested: { password: "private-primitive" } }] });
    m.agentFindMany.mockResolvedValue([{ id: "source-manager", name: "Manager", role: "lead",
      systemPrompt: "Authorization: Bearer private-token", model: "small", maxTokens: 500, tools: [] }]);
    m.pipelineFindMany.mockResolvedValue([{ ...pipelineRow([{ name: "Draft", agentRole: "lead", order: 1,
      config: { needsApproval: true, risk: "high", nested: [{ bearer: "private-step" }] } }]),
      pipelineType: "HIERARCHICAL", managerAgentId: "source-manager", trigger: "SCHEDULED",
      schedule: "0 9 * * *", config: { headers: [{ Authorization: "private-header" }] } }]);
    const exported = await exportCompanyToTemplate("co-1", "tenant-1");
    expect(m.memoryFindMany).toHaveBeenCalledWith({
      where: { companyId: "co-1", id: { in: expect.arrayContaining(["lead"]) } }, select: { id: true }, take: 1,
    });
    expect(JSON.stringify(exported)).not.toMatch(/private-|source-manager/);
    expect(exported.memorySeeds).toEqual([]);
    expect(exported.primitives).toEqual(["CONTENT"]);
    expect(exported.pipelines[0].managerAgentHandle).toBe(exported.agents[0].handle);
    const createMemory = vi.fn();
    m.tenantTx.mockImplementationOnce(fn => fn({
      company: { create: vi.fn().mockResolvedValue({ id: "copy", slug: "copy" }) },
      agent: { create: vi.fn().mockResolvedValue({ id: "new-manager" }) },
      pipeline: { create: m.pipelineCreate }, memoryItem: { create: createMemory },
      companyTemplate: { update: vi.fn() }, templateInstall: { create: vi.fn() }, activityLog: { create: vi.fn() },
    }));
    exported.memorySeeds.push({ type: "SEMANTIC", content: "private-legacy" });
    exported.pipelines[0].config = { nested: { credentials: "private-legacy" } };
    await materialiseTemplate("tpl", "tenant-2", exported, {}, "user", { role: "OWNER" });
    expect(createMemory).not.toHaveBeenCalled();
    expect(m.pipelineCreate.mock.calls[0][0].data).toMatchObject({
      enabled: false, trigger: "SCHEDULED", schedule: "0 9 * * *", managerAgentId: "new-manager",
      config: {}, steps: [{ name: "Draft", config: { needsApproval: true, risk: "high" } }],
    });
    expect(JSON.stringify(m.pipelineCreate.mock.calls)).not.toContain("private-");
  });

  it.each(["EVENT", "WEBHOOK", "MANUAL"] as const)("never enables imported %s pipelines", async trigger => {
    const legacy = snapshot(stepsOf("draft"));
    legacy.pipelines[0].trigger = trigger;
    await materialiseTemplate("tpl", "tenant", legacy, {}, "user", { role: "OWNER" });
    expect(m.pipelineCreate.mock.calls[0][0].data.enabled).toBe(false);
  });
});

describe("AJS-09: the gates of a stage travel with the definition", () => {
  const gated = [
    { name: "design", agentRole: "worker", order: 0, config: { milestone: true } },
    { name: "send", agentRole: "worker", order: 1, config: { needsApproval: true, risk: "high", approveBefore: true, milestone: false } },
  ];

  it("from the company through the template into the new company", async () => {
    m.pipelineFindMany.mockResolvedValue([pipelineRow(gated)]);
    const exported = await exportCompanyToTemplate("co-1", "tenant-1");
    expect(exported.pipelines[0].steps).toEqual(gated);
    await materialiseTemplate("tpl", "tenant-2", exported, {}, "user", { role: "OWNER" });
    expect(m.pipelineCreate.mock.calls[0][0].data.steps).toEqual(gated);
  });

  it.each(["approveBefore", "milestone"])("a %s that is not true or false travels as the runner reads it: never lost, and no export fails for it", async gate => {
    for (const [value, set] of [["yes", true], ["v1", true], [1, true], [{}, true], [null, false], [0, false], ["", false], ["No", false], ["false", false]] as const) {
      const steps = [{ name: "send", agentRole: "worker", order: 0, config: { [gate]: value } }];
      const plain = [{ ...steps[0], config: { [gate]: set } }];
      m.pipelineFindMany.mockResolvedValue([pipelineRow(steps)]);
      expect((await exportCompanyToTemplate("co-1", "tenant-1")).pipelines[0].steps).toEqual(plain);
      m.pipelineCreate.mockClear();
      await materialiseTemplate("tpl", "tenant-2", snapshot(steps), {}, "user", { role: "OWNER" });
      expect(m.pipelineCreate.mock.calls[0][0].data.steps).toEqual(plain);
    }
  });

  it("a step without gates gets no new key", async () => {
    const steps = [{ name: "send", agentRole: "worker", order: 0, config: { needsApproval: true } }];
    m.pipelineFindMany.mockResolvedValue([pipelineRow(steps)]);
    expect(JSON.stringify((await exportCompanyToTemplate("co-1", "tenant-1")).pipelines[0].steps)).toBe(JSON.stringify(steps));
  });
});

it("rejects malformed approval config before any write", async () => {
  const bad = snapshot([{ name: "x", agentRole: "lead", order: 1, config: { risk: { secret: "private" } } }]);
  await expect(materialiseTemplate("tpl", "tenant", bad, {}, "user", { role: "OWNER" }))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(m.tenantTx).not.toHaveBeenCalled();
});

it.each(["0 9 * * * * token=private", "0 9 * * * * https://private.invalid", "0 9 * * * * extra",
  "0 9 * * *private", "0 1 2 3 4 5 password=private"])("rejects extra or embedded schedule text: %s", async schedule => {
  m.pipelineFindMany.mockResolvedValue([{ ...pipelineRow(stepsOf("a")), trigger: "SCHEDULED", schedule }]);
  await expect(exportCompanyToTemplate("co-1", "tenant-1")).rejects.toMatchObject({ statusCode: 400 });
});

it.each(["0  9 * * *", "*/15 8-18 * * MON-FRI", "0 30 8 1,15 JAN,JUN *"])("preserves an exact cron: %s", async schedule => {
  m.pipelineFindMany.mockResolvedValue([{ ...pipelineRow(stepsOf("a")), trigger: "SCHEDULED", schedule }]);
  expect((await exportCompanyToTemplate("co-1", "tenant-1")).pipelines[0].schedule).toBe(schedule);
});

it("strips embedded memory references and nested tool settings while preserving portable labels", async () => {
  const id = "c" + "a".repeat(24);
  m.memoryFindMany.mockResolvedValue([{ id }]);
  m.agentFindMany.mockResolvedValue([{ id: "old", name: "Agent", role: "writer",
    systemPrompt: "ctx" + id + "x", model: "small", maxTokens: 500,
    tools: [{ name: "draft", connector: "mail", scopes: ["drafts.create"], settings: { token: "private" } }] }]);
  const snapshot = await exportCompanyToTemplate("co-1", "tenant-1");
  expect(m.memoryFindMany.mock.calls[0][0].where.id.in).not.toContain(id);
  expect(snapshot.agents[0].systemPrompt).toBe("[redacted]");
  expect(snapshot.agents[0].tools).toEqual([{ name: "draft", connector: "mail", scopes: ["drafts.create"] }]);
});

it("rejects structural labels matching a private memory id", async () => {
  m.memoryFindMany.mockResolvedValue([{ id: "short-reference" }]);
  m.pipelineFindMany.mockResolvedValue([pipelineRow(stepsOf("short-reference"))]);
  await expect(exportCompanyToTemplate("co-1", "tenant-1")).rejects.toMatchObject({ statusCode: 400 });
});

it("keeps colon scopes on current and legacy declarations without settings", async () => {
  const request = { name: "draft", connector: "mail", scopes: ["items:read"] };
  m.agentFindMany.mockResolvedValue([{ id: "old", name: "Agent", role: "writer", model: "small",
    maxTokens: 500, tools: [{ ...request, settings: { binding: "opaque" } }] }]);
  const current = await exportCompanyToTemplate("co-1", "tenant-1");
  expect(current.agents[0].tools).toEqual([request]);
  const { portableSnapshot } = await import("../portable-snapshot");
  current.agents[0].tools = [{ ...request, settings: { binding: "opaque" } }];
  expect(portableSnapshot(current).agents[0].tools).toEqual([request]);
});

it("does not treat prose as a structural role or step identifier", async () => {
  const prose = "The orchid shipment arrives next Thursday";
  const { portableSnapshot } = await import("../portable-snapshot");
  for (const steps of [stepsOf(prose), [{ name: "Draft", order: 1, agentRole: prose }]]) {
    m.pipelineFindMany.mockResolvedValue([pipelineRow(steps)]);
    await expect(exportCompanyToTemplate("co-1", "tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    expect(() => portableSnapshot(snapshot(steps))).toThrow("Invalid template definition");
  }
  const raw = snapshot(stepsOf("Draft"));
  raw.name = raw.pipelines[0].name = prose;
  expect(JSON.stringify(portableSnapshot(raw))).not.toContain(prose);
});

describe.each(["SEQUENTIAL", "HIERARCHICAL"] as const)("%s step references", pipelineType => {
  const managerAgentId = pipelineType === "HIERARCHICAL" ? worker.handle : null;
  const steps = stepsOf("Collect", "Review");

  it("rejects an unmatched later step on export and before any install write", async () => {
    const invalid = [steps[0], { ...steps[1], agentRole: "absent" }];
    m.pipelineFindMany.mockResolvedValue([{ ...pipelineRow(invalid), pipelineType, managerAgentId }]);
    await expect(exportCompanyToTemplate("co-1", "tenant-1")).rejects.toMatchObject({ statusCode: 400 });
    const raw = snapshot(invalid);
    Object.assign(raw.pipelines[0], { pipelineType, managerAgentHandle: managerAgentId ?? undefined });
    await expect(materialiseTemplate("tpl", "tenant-2", raw, {}, "user", { role: "OWNER" }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(m.tenantTx).not.toHaveBeenCalled();
  });

  it("round trips role and name references, manager and schedule", async () => {
    const valid = [steps[0], { ...steps[1], agentRole: "EDITOR" }];
    const schedule = "10 8 * * TUE";
    m.pipelineFindMany.mockResolvedValue([{ ...pipelineRow(valid), pipelineType, managerAgentId,
      trigger: "SCHEDULED", schedule }]);
    const exported = await exportCompanyToTemplate("co-1", "tenant-1");
    await materialiseTemplate("tpl", "tenant-2", JSON.parse(JSON.stringify(exported)), {}, "user", { role: "OWNER" });
    expect(m.pipelineCreate.mock.calls[0][0].data).toMatchObject({
      pipelineType, schedule, enabled: false, steps: valid,
      managerAgentId: managerAgentId ? "new-worker" : null,
    });
  });
});
