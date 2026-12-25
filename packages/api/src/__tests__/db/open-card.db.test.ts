/** A card and the run that waits for it appear together (run/open-card.ts), whatever changes the run at that moment. Real PostgreSQL. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient, RunStatus } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(), notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

describe.skipIf(!hasTestDb)("a card and its run (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let runId: string;
  let stepId: string;
  const spend = vi.fn();
  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "opencard");
    const { registerTool } = await import("../../modules/agent/registry");
    registerTool({ name: "open_card_probe", description: "probe", inputSchema: { type: "object", properties: {} },
      meta: { requiresApproval: true, riskLevel: "high" }, handler: spend } as never);
  }, 60_000);
  afterAll(async () => { await dropTenants(db, [seed.tenantId]); await db.$disconnect(); });
  afterEach(() => { vi.unstubAllEnvs(); });
  beforeEach(async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    runId = await seedRun(db, seed, "RUNNING");
    const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "a", role: "a", systemPrompt: "" } });
    stepId = (await db.runStep.create({ data: { runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt: new Date() } })).id;
  });

  const cards = () => db.approval.count({ where: { runId } });
  const status = async () => (await db.run.findUniqueOrThrow({ where: { id: runId } })).status;
  const asWorker = async <T>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithoutTenant("worker:pipeline-runs", fn);
  const tool = (name: string, input: unknown) => asWorker(async () => (await import("../../modules/agent/tool-executor")).executeTool(name, input,
    { tenantId: seed.tenantId, companyId: seed.companyId, runId, runStepId: stepId } as never));
  const ways: Record<string, () => Promise<unknown>> = {
    "a step": () => asWorker(async () => (await import("../../modules/pipeline/step-approval")).requireStepApproval(
      { tenantId: seed.tenantId, runId, stepIndex: 0, stepName: "test", agentRole: "a", config: { needsApproval: true } })),
    "a question": () => tool("ask_user", { question: "which one?" }),
    "a tool": () => tool("open_card_probe", {}),
  };

  /** Holds the run while `ask` is on its way, looks at what is visible then, and leaves the run in `then`. */
  async function during(ask: () => Promise<unknown>, first: RunStatus, then: RunStatus) {
    let pending!: Promise<unknown>;
    let visible = -1;
    await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const [holder] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid FROM runs WHERE id = ${runId} FOR NO KEY UPDATE`;
      if (then !== first) await tx.run.update({ where: { id: runId }, data: { status: then } });
      pending = ask();
      await vi.waitFor(async () => {
        const [row] = await db.$queryRaw<{ blocked: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${holder.pid}::int = ANY(pg_blocking_pids(pid))) AS blocked`;
        expect(row.blocked).toBe(true);
      }, { timeout: 10_000 });
      visible = await cards();
    }, { timeout: 20_000 });
    return { result: await pending, visible };
  }

  it.each(Object.keys(ways))("%s: nobody can see the card before the run waits for it", async (way) => {
    const { visible } = await during(ways[way], "RUNNING", "RUNNING");
    expect(visible).toBe(0);
    expect(await cards()).toBe(1);
    expect(await status()).toBe("WAITING_APPROVAL");
  }, 30_000);

  it.each(Object.keys(ways))("%s: a stop that lands at the same moment stays a stop, and no card is left", async (way) => {
    await during(ways[way], "RUNNING", "CANCELLED");
    expect(await cards()).toBe(0);
    expect(await status()).toBe("CANCELLED");
  }, 30_000);

  it.each(["false", "true"])("a run that already waits is set going by the other answer at the same moment: it waits again, with a card (dual write %s)", async (dual) => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL" } });
    await during(ways["a question"], "WAITING_APPROVAL", "RUNNING");
    expect(await cards()).toBe(1);
    expect(await status()).toBe("WAITING_APPROVAL");
  }, 30_000);

  it("a worker that lost the run makes no card and leaves the run as it is, waiting or not", async () => {
    const { runAsOwner } = await import("../../modules/run/owner-context");
    const { openCard } = await import("../../modules/run/open-card");
    const inside = vi.fn();
    for (const [now, dual] of [["RUNNING", "false"], ["WAITING_APPROVAL", "true"]] as const) {
      vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
      await db.run.update({ where: { id: runId }, data: { status: now, ownerFence: 5 } });
      await expect(runAsOwner({ tenantId: seed.tenantId, runId, fence: 4, takenOver: false }, () => asWorker(() => openCard(runId, seed.tenantId, inside))))
        .rejects.toMatchObject({ lost: true });
      expect(await status()).toBe(now);
    }
    expect(inside).not.toHaveBeenCalled();
  });
});
