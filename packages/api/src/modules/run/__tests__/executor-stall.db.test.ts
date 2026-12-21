/**
 * BRA-456 BIL-01 p: the owner's computer stalls read from real PostgreSQL
 * (owner run and the restricted aicos_app run: readStalls connects through
 * DATABASE_URL, which bindEnvToTestDb points at the runtime role when set).
 * Rows are seeded directly by the owner client to reach each state.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

vi.mock("../../../lib/redis", () => ({ redis: {} }));
bindEnvToTestDb();

const flags = ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "COMPUTER_STALL_EVENTS"];

describe.skipIf(!hasTestDb)("executor stall events", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  afterAll(async () => {
    if (!hasTestDb) return;
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("reports takeover, return, overdue and silent stalls for the owner only, and nothing else", async () => {
    for (const k of flags) vi.stubEnv(k, "true");
    const { readStalls } = await import("../executor-stall");
    const seed = await seedTenant(db, "stall");
    const other = await seedTenant(db, "stall-other");
    tenants.push(seed.tenantId, other.tenantId);
    const { tenantId } = seed;
    const userId = randomUUID(), strangerId = randomUUID(), foreignId = randomUUID();
    await db.user.createMany({ data: [
      { id: userId, tenantId, email: userId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() },
      { id: strangerId, tenantId, email: strangerId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() },
      { id: foreignId, tenantId: other.tenantId, email: foreignId + "@example.test", role: "OWNER", emailVerifiedAt: new Date() },
    ] });
    const actor = { tenantId, userId };

    const credential = async (t: string, u: string, revokedAt: Date | null = null) => {
      const computerId = randomUUID();
      await db.executorCredential.create({ data: { computerId, tenantId: t, userId: u, keyId: "k-" + computerId.slice(0, 8),
        publicKey: "04" + randomBytes(64).toString("hex"), revokedAt } });
      return computerId;
    };
    const live = await credential(tenantId, userId);
    const revoked = await credential(tenantId, userId, new Date(Date.now() - 2_000));
    const strangers = await credential(tenantId, strangerId);
    const foreign = await credential(other.tenantId, foreignId);

    const run = async (t: typeof seed, owner: string, status: "RUNNING" | "COMPLETED" = "RUNNING") =>
      (await db.run.create({ data: { tenantId: t.tenantId, workspaceId: t.companyId, pipelineId: t.pipelineId, ownerUserId: owner,
        trigger: "manual", status } })).id;
    const mine = await run(seed, userId);
    const finished = await run(seed, userId, "COMPLETED");
    const theirs = await run(seed, strangerId);
    const abroad = await run(other, foreignId);
    let index = 0;
    const step = async (runId: string, startedAt: Date, status: "RUNNING" | "FAILED" = "RUNNING") =>
      (await db.runStep.create({ data: { runId, stepIndex: index++, name: "s" + index, reasoning: "test", status, startedAt } })).id;

    const ago = (ms: number) => new Date(Date.now() - ms);
    type Spec = { t?: string; u?: string; runId?: string; computerId: string; ended?: boolean; leaseMs: number; sequence?: number;
      attempt?: Date; stepStart?: Date; stepStatus?: "RUNNING" | "FAILED";
      effect?: { dispatchedAgoMs: number; settled?: "succeeded" | "abandoned" } };
    const assign = async (s: Spec) => {
      const attempt = s.attempt ?? ago(300_000);
      const stepId = await step(s.runId ?? mine, s.stepStart ?? attempt, s.stepStatus);
      const a = await db.executionAssignment.create({ data: { tenantId: s.t ?? tenantId, userId: s.u ?? userId,
        runId: s.runId ?? mine, stepId, attempt, sessionId: randomUUID(), revision: 1n, computerId: s.computerId,
        connectionId: randomUUID(), sequence: BigInt(s.sequence ?? 3), expiresAt: new Date(Date.now() + s.leaseMs),
        ended: s.ended ?? false } });
      let effectId: string | null = null;
      if (s.effect) {
        const settledAt = s.effect.settled ? new Date() : null;
        effectId = (await db.executionEffect.create({ data: { tenantId: s.t ?? tenantId, assignmentId: a.id,
          effectHash: randomBytes(32).toString("hex"), dispatchedAt: ago(s.effect.dispatchedAgoMs), settledAt,
          outcome: s.effect.settled ? (s.effect.settled === "abandoned" ? "failed" : "succeeded") : null,
          resultHash: s.effect.settled ? randomBytes(32).toString("hex") : null } })).id;
      }
      return { assignmentId: a.id, effectId };
    };

    const overdue = await assign({ computerId: live, leaseMs: 10_000, effect: { dispatchedAgoMs: 120_000 } });
    await assign({ computerId: live, leaseMs: 10_000, effect: { dispatchedAgoMs: 1_000 } }); // fresh: not a stall
    const returned = await assign({ computerId: live, ended: true, leaseMs: -60_000, effect: { dispatchedAgoMs: 30_000 } });
    const silentMid = await assign({ computerId: live, leaseMs: -1_000, effect: { dispatchedAgoMs: 20_000 } });
    const silentWait = await assign({ computerId: live, leaseMs: -5_000 });
    // Not stalls: superseded attempt, failed step, finished run, unacknowledged claim, live lease, settled and abandoned.
    await assign({ computerId: live, leaseMs: -5_000, stepStart: ago(10_000) });
    await assign({ computerId: live, leaseMs: -5_000, stepStatus: "FAILED" });
    await assign({ computerId: live, leaseMs: -5_000, runId: finished });
    await assign({ computerId: live, leaseMs: -5_000, sequence: 0 });
    await assign({ computerId: live, leaseMs: 10_000 });
    await assign({ computerId: live, ended: true, leaseMs: -1_000, effect: { dispatchedAgoMs: 90_000, settled: "succeeded" } });
    await assign({ computerId: live, ended: true, leaseMs: -1_000, effect: { dispatchedAgoMs: 90_000, settled: "abandoned" } });
    const takeover = await assign({ computerId: revoked, ended: true, leaseMs: -3_000, effect: { dispatchedAgoMs: 5_000 } });
    // Another owner in the same tenant and another tenant: never visible.
    await assign({ u: strangerId, runId: theirs, computerId: strangers, ended: true, leaseMs: -1_000, effect: { dispatchedAgoMs: 5_000 } });
    await assign({ t: other.tenantId, u: foreignId, runId: abroad, computerId: foreign, ended: true, leaseMs: -1_000,
      effect: { dispatchedAgoMs: 5_000 } });

    const out = (await readStalls(actor))!;
    expect(out.pollMs).toBe(5000);
    expect(Math.abs(Date.parse(out.observedAt) - Date.now())).toBeLessThan(10_000);
    const byAssignment = new Map(out.stalls.map(s => [s.assignmentId, s]));
    expect(out.stalls).toHaveLength(5);
    expect(byAssignment.get(overdue.assignmentId)).toMatchObject({ kind: "turn_overdue", desktopKind: "agent",
      effectId: overdue.effectId, computerId: live, runId: mine });
    expect(byAssignment.get(returned.assignmentId)).toMatchObject({ kind: "return_unsettled", desktopKind: "return",
      effectId: returned.effectId });
    expect(byAssignment.get(silentMid.assignmentId)).toMatchObject({ kind: "computer_silent", desktopKind: "driver",
      effectId: silentMid.effectId });
    expect(byAssignment.get(silentWait.assignmentId)).toMatchObject({ kind: "computer_silent", effectId: null, effectHash: null });
    expect(byAssignment.get(takeover.assignmentId)).toMatchObject({ kind: "takeover_unsettled", desktopKind: "take",
      computerId: revoked });
    for (const s of out.stalls) expect(s.id).toMatch(/^[0-9a-f]{32}$/);

    // Stable ids across polls; a filter by computer narrows to that computer.
    const again = (await readStalls(actor))!;
    expect(again.stalls.map(s => s.id).sort()).toEqual(out.stalls.map(s => s.id).sort());
    const onlyRevoked = (await readStalls(actor, revoked))!;
    expect(onlyRevoked.stalls.map(s => s.assignmentId)).toEqual([takeover.assignmentId]);
    expect((await readStalls(actor, strangers))!.stalls).toEqual([]);

    // The owner abandons the returned effect: that stall clears, the rest stay.
    await db.executionEffect.update({ where: { id: returned.effectId! }, data: { settledAt: new Date(), outcome: "failed",
      resultHash: randomBytes(32).toString("hex") } });
    const after = (await readStalls(actor))!;
    expect(after.stalls.map(s => s.assignmentId)).not.toContain(returned.assignmentId);
    expect(after.stalls).toHaveLength(4);

    // Other owners see only their own; a foreign tenant actor sees nothing of this tenant.
    const theirsOut = (await readStalls({ tenantId, userId: strangerId }))!;
    expect(theirsOut.stalls.map(s => s.kind)).toEqual(["return_unsettled"]);
    expect((await readStalls({ tenantId: other.tenantId, userId })).stalls).toEqual([]);

    // Off: no read at all.
    vi.stubEnv("COMPUTER_STALL_EVENTS", "false");
    expect(await readStalls(actor)).toBeNull();
    vi.unstubAllEnvs();
  });
});
