/**
 * ENT-10 d (BRA-492) — Make, Zapier and generic controls spend their approval only on a live run, on a REAL Postgres, also
 * as the restricted runtime role (aicos_app) when TEST_RUNTIME_DATABASE_URL is set (db-harness.ts).
 *
 * The real request, decide handler and dispatch; only the outbound fetch, queue, push and run events are stubbed, so no
 * provider is reached. Proves: a paused, failed, stopped or finished run sends nothing and leaves the approval
 * unconsumed, in both JOB_STATE_DUAL_WRITE modes, also when the stop lands between the decision and the send; the
 * default resume behaviour of the decision itself is unchanged; a credential that cannot be read is "not run".
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const m = vi.hoisted(() => ({ enqueue: vi.fn(), fetch: vi.fn(), beforeClaim: null as null | (() => Promise<void>), afterWrite: null as null | (() => Promise<void>), reads: 0 }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: m.enqueue, registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/ssrf", async original => ({
  ...(await original<typeof import("../../lib/ssrf")>()),
  assertPublicUrl: async (u: string) => new URL(u), assertSafeExternalUrl: async (u: string) => new URL(u), safeExternalFetch: m.fetch,
}));
// First clock read of the spend: before it locks the run. Last: after the consuming write, still in the transaction.
// The spend takes this lock first: the hook lands a change between the decision and the claim.
vi.mock("../../modules/run/lock", async importOriginal => {
  const real = await importOriginal<typeof import("../../modules/run/lock")>();
  return { ...real, lockApproval: async (...args: Parameters<typeof real.lockApproval>) => {
    const hook = m.beforeClaim;
    m.beforeClaim = null;
    await hook?.();
    m.reads = 0;
    return real.lockApproval(...args);
  } };
});
vi.mock("../../modules/approval/grant-clock", async original => {
  const real = await original<typeof import("../../modules/approval/grant-clock")>();
  return { ...real, grantClockIn: async (tx: never) => {
    // Second read of the spend: after the consuming write, still in the transaction.
    const hook = ++m.reads === 2 ? m.afterWrite : null;
    if (hook) m.afterWrite = null;
    await hook?.();
    return real.grantClockIn(tx);
  } };
});

const d = hasTestDb ? describe : describe.skip;
type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
type RunStatus = NonNullable<Prisma.RunUncheckedUpdateInput["status"]>;
const PLATFORMS = ["MAKE", "ZAPIER", "GENERIC"] as const;
const INACTIVE = "External control TRIGGER was not run: The run was not active when this was approved. This approval sent nothing to the platform.";
const GONE = "External control TRIGGER was not run: Control no longer available. This approval sent nothing to the platform.";

d("Make, Zapier and generic controls need a live run (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let decide: Handler;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let enc: typeof import("../../lib/encryption").encrypt;
  let aad: typeof import("../../modules/external/poller").credentialsAad;
  let hook: typeof import("../../modules/external/webhook");

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ent10d");
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "OWNER" } });
    ({ encrypt: enc } = await import("../../lib/encryption"));
    ({ credentialsAad: aad } = await import("../../modules/external/poller"));
    hook = await import("../../modules/external/webhook");
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = (approvalRouter as unknown as Router & { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
      .stack.find(l => l.route?.path === "/:id/decide" && l.route.methods.post)!.route!.stack.at(-1)!.handle;
  });
  beforeEach(() => {
    m.enqueue.mockReset().mockResolvedValue(undefined);
    m.fetch.mockReset().mockImplementation(async () => new Response("{}", { status: 200 }));
    m.beforeClaim = null;
    m.afterWrite = null;
    for (const flag of ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "RUN_TASK_EFFECTS"]) vi.stubEnv(flag, "");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function connect(platform: (typeof PLATFORMS)[number], readable = true) {
    const id = randomUUID();
    const { tenantId, companyId } = seed;
    const key = readable ? enc("synthetic-key", aad(tenantId, id)) : "not-a-ciphertext";
    const base = { id, tenantId, companyId, platform, enabled: true };
    const encryptedCredentials = platform === "MAKE" ? key
      : hook.bindWebhook(key, readable ? enc(`https://hooks.example.invalid/${id}`, hook.webhookAad({ ...base, encryptedCredentials: key })) : "not-a-ciphertext");
    const conn = await db.externalConnection.create({ data: { ...base, label: "synthetic", encryptedCredentials,
      baseUrl: platform === "MAKE" ? "https://eu1.make.com/scenarios/42/logs" : "https://feed.example.invalid" } });
    return { id, targetId: platform === "MAKE" ? "42" : hook.webhookId(conn)! };
  }
  async function request(runId: string, conn: { id: string; targetId: string }) {
    const r = await runWithTenant(seed.tenantId, () => executeTool("external_control", { connectionId: conn.id, action: "TRIGGER", targetId: conn.targetId },
      { tenantId: seed.tenantId, companyId: seed.companyId, runId } as never));
    expect(r.status).toBe("PENDING_APPROVAL");
    return r.approvalId!;
  }
  async function approve(id: string, note?: string) {
    const res = { json() { return this; }, status() { return this; } };
    let err: { statusCode?: number; message?: string } | undefined;
    await runWithTenant(seed.tenantId, async () => {
      await decide({ params: { id }, body: { decision: "APPROVED", ...(note ? { note } : {}) }, query: {}, auth: { tenantId: seed.tenantId, userId, role: "ADMIN" } },
        res, (e?: unknown) => { err = e as typeof err; });
    });
    return err;
  }
  const approval = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
  const run = (id: string) => db.run.findUniqueOrThrow({ where: { id } });
  const setRun = (id: string, status: RunStatus) => db.run.update({ where: { id }, data: { status, state: null } });
  const said = async (runId: string) => (await db.steeringMessage.findMany({ where: { runId }, orderBy: { createdAt: "asc" } })).map(s => s.content);

  it.each(PLATFORMS)("%s: sends once on a waiting run and spends the approval, also with an operator note", async platform => {
    const runId = await seedRun(db, seed, "RUNNING");
    const id = await request(runId, await connect(platform));
    expect(await approve(id, "ok to go")).toBeUndefined();
    expect(m.fetch).toHaveBeenCalledTimes(1);
    expect((await approval(id)).consumedAt).not.toBeNull();
    expect(await said(runId)).toEqual([expect.stringMatching(/^External control TRIGGER executed/)]);
    expect(await approve(id)).toMatchObject({ statusCode: 409 });
    expect(m.fetch).toHaveBeenCalledTimes(1);
  });

  describe.each(["", "true"])("JOB_STATE_DUAL_WRITE=%j", dual => {
    beforeEach(() => { vi.stubEnv("JOB_STATE_DUAL_WRITE", dual); });

    it.each(PLATFORMS.flatMap(p => (["PENDING", "PAUSED", "FAILED", "CANCELLED", "COMPLETED"] as const).map(s => [p, s] as const)))(
      "%s: a %s run sends nothing and leaves the approval unconsumed", async (platform, status) => {
        const runId = await seedRun(db, seed, "RUNNING");
        const id = await request(runId, await connect(platform));
        await setRun(runId, status);
        expect(await approve(id)).toBeUndefined();
        expect(m.fetch).not.toHaveBeenCalled();
        expect(await approval(id)).toMatchObject({ status: "APPROVED", consumedAt: null });
        expect(await said(runId)).toEqual([INACTIVE]);
        // The decision itself keeps its earlier effect on the run: legacy restarts everything that has not ended.
        const restarted = !dual && !["CANCELLED", "COMPLETED"].includes(status);
        expect((await run(runId)).status).toBe(restarted ? "RUNNING" : status);
        expect(m.enqueue).toHaveBeenCalledTimes(restarted ? 1 : 0);
      });

    it.each(PLATFORMS.flatMap(p => (["PAUSED", "FAILED", "CANCELLED", "COMPLETED"] as const).map(s => [p, s] as const)))(
      "%s: a run turned %s between the decision and the send before the spend is refused; one that comes during the spend waits for it", async (platform, status) => {
        const runId = await seedRun(db, seed, "RUNNING");
        const id = await request(runId, await connect(platform));
        m.beforeClaim = async () => { await setRun(runId, status); };
        expect(await approve(id)).toBeUndefined();
        expect(m.beforeClaim).toBeNull();
        expect(m.fetch).not.toHaveBeenCalled();
        expect((await approval(id)).consumedAt).toBeNull();
        expect(await said(runId)).toEqual([GONE]);
        // The spend holds the run row: the change is committed after it, so the control was asked for on a live run.
        const late = await seedRun(db, seed, "RUNNING");
        const sent = await request(late, await connect(platform));
        let change: Promise<unknown> | undefined;
        m.beforeClaim = async () => {};
        m.afterWrite = async () => {
          change = setRun(late, status).then(() => "changed");
          expect(await Promise.race([change, new Promise(r => setTimeout(() => r("waits"), 150))])).toBe("waits");
        };
        expect(await approve(sent)).toBeUndefined();
        await change;
        expect(m.fetch).toHaveBeenCalledTimes(1);
        expect((await approval(sent)).consumedAt).not.toBeNull();
      });

    it.each(["PAUSED", "FAILED"] as const)("a %s run with two open controls sends neither; a fresh request after the restart is sent", async status => {
      const runId = await seedRun(db, seed, "RUNNING");
      const conn = await connect("MAKE");
      const ids = [await request(runId, conn), await request(runId, await connect("ZAPIER"))];
      await setRun(runId, status);
      for (const id of ids) expect(await approve(id)).toBeUndefined();
      expect(m.fetch).not.toHaveBeenCalled();
      for (const id of ids) expect((await approval(id)).consumedAt).toBeNull();
      expect((await said(runId))[1]).toMatch(dual ? /was not run: The run was not active|was not run: Control no longer/ : /was not run: The run was stopped or paused after this was requested\./);
      await setRun(runId, "RUNNING");
      expect(await approve(await request(runId, conn))).toBeUndefined();
      expect(m.fetch).toHaveBeenCalledTimes(1);
    });

    it("a takeover that restarts a failed run does not send the control requested before the failure", async () => {
      const runId = await seedRun(db, seed, "RUNNING");
      const id = await request(runId, await connect("MAKE"));
      await setRun(runId, "FAILED");
      const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, reason: "MANUAL", stepIndex: 0, fromProvider: "OPENAI", fromModel: "synthetic", checkpoint: { messages: [], stepBoundary: true } } });
      const takeover = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "HANDOFF", status: "PENDING", description: "takeover",
        metadata: { handoffId: ledger.id, suggestedProvider: "ANTHROPIC", suggestedModel: "synthetic" } } });
      expect(await approve(takeover.id)).toBeUndefined();
      expect((await run(runId)).status).toBe("RUNNING");
      expect(await approve(id)).toBeUndefined();
      expect(m.fetch).not.toHaveBeenCalled();
      expect((await approval(id)).consumedAt).toBeNull();
      expect(await said(runId)).toEqual([expect.stringMatching(/was not run: The run was stopped or paused after this was requested\./)]);
    });

    it("two parallel approvals are each sent once", async () => {
      const runId = await seedRun(db, seed, "RUNNING");
      const ids = [await request(runId, await connect("MAKE")), await request(runId, await connect("ZAPIER"))];
      for (const id of ids) expect(await approve(id)).toBeUndefined();
      expect(m.fetch).toHaveBeenCalledTimes(2);
      for (const id of ids) expect((await approval(id)).consumedAt).not.toBeNull();
    });
  });

  it.each(PLATFORMS)("%s: a connection disabled during the spend is not used", async platform => {
    const runId = await seedRun(db, seed, "RUNNING");
    const conn = await connect(platform);
    const id = await request(runId, conn);
    m.beforeClaim = async () => { await db.externalConnection.update({ where: { id: conn.id }, data: { enabled: false } }); };
    expect(await approve(id)).toBeUndefined();
    expect(m.beforeClaim).toBeNull();
    expect(m.fetch).not.toHaveBeenCalled();
    // Refused, so the decision is not used up (ENT-10).
    expect((await approval(id)).consumedAt).toBeNull();
    expect(await said(runId)).toEqual([expect.stringMatching(/was not run: control target changed\./)]);
  });

  it.each(PLATFORMS)("%s: an unreadable credential is 'not run', and keeps no effect key", async platform => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    const runId = await seedRun(db, seed, "RUNNING");
    const id = await request(runId, await connect(platform, false));
    expect(await approve(id)).toBeUndefined();
    expect(m.fetch).not.toHaveBeenCalled();
    expect(await said(runId)).toEqual([expect.stringMatching(/^External control TRIGGER was not run: (Credential decryption failed|Webhook unavailable)\. This approval sent nothing/)]);
    expect(await db.taskEffect.count({ where: { runId } })).toBe(0);
    expect((await approval(id)).consumedAt).toBeNull();
  });

  it("a lost answer is reported as unknown, never as failed, and keeps its effect key: no second send", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    m.fetch.mockRejectedValue(new Error("socket closed"));
    const runId = await seedRun(db, seed, "RUNNING");
    const conn = await connect("MAKE");
    expect(await approve(await request(runId, conn))).toBeUndefined();
    expect(await approve(await request(runId, conn))).toBeUndefined();
    expect(m.fetch).toHaveBeenCalledTimes(1);
    expect(await said(runId)).toEqual([
      expect.stringMatching(/^External control TRIGGER: outcome unknown\. .*may have run.* It is not sent again by itself, and the same action is refused for the rest of this run\.$/),
      expect.stringMatching(/^External control TRIGGER was not run: Control already requested/)]);
    expect(await db.taskEffect.findMany({ where: { runId } })).toMatchObject([{ completed: false }]);
  });

  it("a clear refusal by the platform is 'failed' and gives the action back to a fresh approval", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    m.fetch.mockResolvedValueOnce(new Response("{}", { status: 429 }));
    const runId = await seedRun(db, seed, "RUNNING");
    const conn = await connect("MAKE");
    const refused = await request(runId, conn);
    expect(await approve(refused)).toBeUndefined();
    expect((await approval(refused)).consumedAt).not.toBeNull(); // one decision, one request: the old approval stays used
    expect(await db.taskEffect.count({ where: { runId } })).toBe(0);
    expect(await approve(await request(runId, conn))).toBeUndefined();
    expect(m.fetch).toHaveBeenCalledTimes(2);
    expect(await said(runId)).toEqual([
      expect.stringMatching(/^External control TRIGGER failed: .*429/), expect.stringMatching(/^External control TRIGGER executed/)]);
    expect(await db.taskEffect.findMany({ where: { runId } })).toMatchObject([{ completed: true }]);
  });

  it.each(["", "true"])("the run is queued although the result message cannot be saved (JOB_STATE_DUAL_WRITE=%j)", async dual => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    const { prisma } = await import("../../lib/db");
    const runId = await seedRun(db, seed, "RUNNING");
    const id = await request(runId, await connect("MAKE"));
    const write = vi.spyOn(prisma.steeringMessage, "create").mockRejectedValue(new Error("db down") as never);
    try {
      expect(await approve(id)).toBeUndefined();
      expect(write).toHaveBeenCalledTimes(2);
    } finally { write.mockRestore(); }
    expect(m.fetch).toHaveBeenCalledTimes(1);
    expect(m.enqueue).toHaveBeenCalledTimes(1);
    expect((await run(runId)).status).toBe("RUNNING");
  });

  it("the restart mark does not depend on this host's clock", async () => {
    // The mark is written by a host whose clock is an hour behind the one that wrote the request, and the other way round.
    for (const [offset, before] of [[-3_600_000, true], [3_600_000, false]] as const) {
      const runId = await seedRun(db, seed, "RUNNING");
      const conn = await connect("MAKE");
      const old = before ? await request(runId, conn) : null;
      const spend = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", status: "PENDING", description: "gate" } });
      await setRun(runId, "PAUSED");
      expect(await approve(spend.id)).toBeUndefined();
      const mark = await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, resourceId: spend.id, details: { path: ["restartedInactiveRun"], equals: true } } });
      await db.activityLog.update({ where: { id: mark.id }, data: { createdAt: new Date(Date.now() + offset) } });
      m.fetch.mockClear();
      const id = old ?? await request(runId, conn);
      expect(await approve(id)).toBeUndefined();
      expect(m.fetch).toHaveBeenCalledTimes(before ? 0 : 1);
      expect((await approval(id)).consumedAt === null).toBe(before);
    }
  });
});
