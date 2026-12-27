/**
 * BRA-227 PR-4a r2 — real Postgres (run once as the schema owner, once with TEST_RUNTIME_DATABASE_URL = aicos_app; see paid-core.db.test.ts):
 *   R2  a held (tenant, tool) lock: the call is refused as TEMPORARY ("not run") after the 5 s lock limit, nothing is written, the grant
 *       is intact and runs once the lock is free
 *   R5a the loser of the card race is deterministic: five concurrent identical calls → five PENDING_APPROVAL answers, ONE
 *       `approval.requested` row, ONE push notification, ONE pending card
 *   R5b the per-minute counter filters by TOOL and by TENANT: another tool's rows and another tenant's rows are not counted,
 *       the same tenant + same tool are (each filter removed → red)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/approval/paid-spend")>();
  return { ...actual, PAID_CALLS_PER_MINUTE: LIMITS };
});

const d = hasTestDb ? describe : describe.skip;
const MIN = 60_000;
const viaRun = (tenantId: string) => ({ run: { tenantId } });

d("paid-call execution core on a real database", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let runId: string;
  let otherRunId: string;
  let stepId: string;
  let otherStepId: string;
  let agentId: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let computeActionHash: typeof import("../../modules/approval/exact-action").computeActionHash;

  const handler = vi.fn();
  const mk = (name: string) => ({
    name, description: "paid", inputSchema: { type: "object", properties: { n: { type: "number" } } },
    meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => 0.01 },
    handler: (i: unknown) => handler(name, i),
  });
  const tool = mk("paid_core");
  const toolB = mk("paid_core_b");

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pcore");
    other = await seedTenant(db, "pcore-o");
    runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    otherRunId = await seedRun(db, other, "RUNNING", "RUNNING");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    stepId = (await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "a", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    otherStepId = (await db.runStep.create({ data: { runId: otherRunId, stepIndex: 0, name: "o", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ computeActionHash } = await import("../../modules/approval/exact-action"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    handler.mockReset();
    handler.mockResolvedValue({ ok: true });
    for (const k of Object.keys(LIMITS)) delete LIMITS[k];
    LIMITS.paid_core = 3;
    LIMITS.paid_core_b = 100;
    await db.activityLog.deleteMany({ where: { tenantId: { in: [seed.tenantId, other.tenantId] }, action: { startsWith: "tool.spend" } } });
    await db.approval.deleteMany({ where: { runId: { in: [runId, otherRunId] } } });
    await db.run.updateMany({ where: { id: { in: [runId, otherRunId] } }, data: { status: "RUNNING" } });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

  const spendFor = (limitUsd = 100) =>
    createPaidSpend({ limitMicros: Math.round(limitUsd * 1e6), seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });

  async function grantFor(t: { name: string }, input: unknown, o: { forRun?: string; forSeed?: Seed; decidedAgoMs?: number; id?: string } = {}) {
    const forSeed = o.forSeed ?? seed;
    const forRun = o.forRun ?? runId;
    const actionHash = computeActionHash({ tenantId: forSeed.tenantId, runId: forRun, type: "SPEND", toolName: t.name, input, amountUsd: 0.01 });
    const id = o.id ?? randomUUID();
    await db.approval.create({
      data: {
        id, runId: forRun, tenantId: forSeed.tenantId, type: "SPEND", status: "APPROVED", decidedBy: await decider(db, forSeed), description: "g",
        metadata: { toolName: t.name, input } as never,
        nonce: randomUUID(), actionHash, decidedAt: new Date(Date.now() - (o.decidedAgoMs ?? 1000)), expiresAt: new Date(Date.now() + 600 * MIN),
      },
    });
    return id;
  }
  const call = (t: { name: string }, input: unknown, extra: Record<string, unknown> = {}, forSeed: Seed = seed) =>
    runWithTenant(forSeed.tenantId, () =>
      executeTool(t.name, input, {
        runId: forSeed === seed ? runId : otherRunId, runStepId: forSeed === seed ? stepId : otherStepId,
        companyId: forSeed.companyId, tenantId: forSeed.tenantId, autonomy: "AUTONOMOUS",
        extraTools: new Map([[tool.name, tool as never], [toolB.name, toolB as never]]),
        spend: spendFor(), sequential: true, ...extra,
      } as never),
    );
  const spendRows = (t = seed.tenantId, r = runId) => db.activityLog.findMany({ where: { tenantId: t, resourceId: r, action: "tool.spend" } });
  const consumed = (id: string) => db.approval.findUniqueOrThrow({ where: { id, ...viaRun(seed.tenantId) } }).then((a) => a.consumedAt);


  const LOCK_LIMIT_MS = 5000;
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  describe("R2 · lock wait limit", () => {
    it("a held (tenant, tool) lock → temporary refusal after about 5 s, nothing written, grant intact; free again → the same grant runs once", async () => {
      const id = await grantFor(tool, { n: 1 });
      const holder = makeClient();
      let release!: () => void;
      const released = new Promise<void>((res) => { release = res; });
      let holding!: () => void;
      const held = new Promise<void>((res) => { holding = res; });
      // the holder lets go after 12 s whatever happens: without a lock limit the call below waits for it and comes back "completed"
      const holderDone = holder.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('paid-tool'), hashtext(${`${seed.tenantId}:${tool.name}`}))`;
        holding();
        await Promise.race([released, sleep(12_000)]);
      }, { timeout: 30_000, maxWait: 10_000 });
      try {
        await held;
        const t0 = Date.now();
        const r = await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id });
        const waited = Date.now() - t0;
        expect(r.status).toBe("FAILED");
        expect(r.paidRefused).toBe(true);
        expect(r.paidRefusedPermanent).toBeUndefined();
        expect(r.error).toMatch(/not run/i);
        expect(waited).toBeGreaterThanOrEqual(LOCK_LIMIT_MS - 700);
        expect(waited).toBeLessThan(LOCK_LIMIT_MS + 4000);
        expect(handler).not.toHaveBeenCalled();
        expect(await spendRows()).toHaveLength(0);
        expect(await consumed(id)).toBeNull();
      } finally {
        release();
        await holderDone;
        await holder.$disconnect();
      }
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).status).toBe("COMPLETED");
      expect(handler).toHaveBeenCalledTimes(1);
      expect(await spendRows()).toHaveLength(1);
    }, 40_000);
  });

  describe("R5a · card race, deterministic", () => {
    it("five concurrent identical calls: all five answer PENDING_APPROVAL with the same card; exactly ONE requested row, ONE push, ONE pending card", async () => {
      const push = await import("../../services/push");
      (push.notifyTenantUsers as unknown as ReturnType<typeof vi.fn>).mockClear();
      const res = await Promise.all(Array.from({ length: 5 }, () => call(tool, { n: 55 })));
      expect(res.map((r) => r.status)).toEqual(Array(5).fill("PENDING_APPROVAL"));
      expect(new Set(res.map((r) => r.approvalId)).size).toBe(1);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "approval.requested", details: { path: ["approvalId"], equals: res[0].approvalId } } })).toBe(1);
      expect(push.notifyTenantUsers).toHaveBeenCalledTimes(1);
      expect(await db.approval.count({ where: { runId, tenantId: seed.tenantId, status: "PENDING" } })).toBe(1);
    });
  });

  describe("R5b · the minute counter filters by tool and by tenant", () => {
    const spendRow = (t: Seed, r: string, toolName: string, n: number) =>
      db.activityLog.createMany({ data: Array.from({ length: n }, () => ({ tenantId: t.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: r, details: { toolName, estimatedMicros: 1 } as never })) });
    it("rows of ANOTHER TOOL of the same tenant are not counted (limit 2, five rows of the other tool → the call runs)", async () => {
      LIMITS.paid_core = 2;
      await spendRow(seed, runId, "paid_core_b", 5);
      const id = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).status).toBe("COMPLETED");
    });
    it("rows of the same tool of ANOTHER TENANT are not counted (limit 2, five foreign rows → the call runs)", async () => {
      LIMITS.paid_core = 2;
      await spendRow(other, otherRunId, "paid_core", 5);
      const id = await grantFor(tool, { n: 1 });
      expect((await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id })).status).toBe("COMPLETED");
    });
    it("the same tenant + the same tool ARE counted (limit 2, two rows → refused, grant intact)", async () => {
      LIMITS.paid_core = 2;
      await spendRow(seed, runId, "paid_core", 2);
      const id = await grantFor(tool, { n: 1 });
      const r = await call(tool, { n: 1 }, { replayApproved: true, replayApprovalId: id });
      expect(r.paidRefused).toBe(true);
      expect(await consumed(id)).toBeNull();
    });
  });
});
