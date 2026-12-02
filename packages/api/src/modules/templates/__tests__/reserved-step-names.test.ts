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

const snapshot = (steps: unknown): CompanyTemplateSnapshot => ({
  name: "T",
  description: null,
  primitives: [],
  agents: [],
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
  m.agentFindMany.mockResolvedValue([]);
  m.memoryFindMany.mockResolvedValue([]);
  m.tenantTx.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn({
      company: { create: vi.fn().mockResolvedValue({ id: "co-new", slug: "s" }) },
      agent: { create: vi.fn() },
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
