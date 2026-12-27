import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, forgetSpend, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

const stream = vi.hoisted(() => ({ current: null as EventEmitter | null }));
vi.mock("../../../lib/redis", () => ({ redis: { duplicate: () => {
  stream.current = new EventEmitter();
  return Object.assign(stream.current, {
  subscribe: async () => 1, unsubscribe: async () => 1, quit: async () => "OK",
}); } } }));
vi.mock("../../../lib/runEvents", () => ({ runEventChannel: () => "fixture", getBufferedRunEvents: async () => [] }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => vi.fn() }));
bindEnvToTestDb();

describe.skipIf(!hasTestDb)("run receipt snapshots", () => {
  it("keeps earlier claims, counts a late settlement once and never assumes a missing receipt is free", async () => {
    const { readReceiptUsage } = await import("../receipt-usage");
    const db = makeClient();
    const seed = await seedTenant(db, "snapshot");
    const { tenantId, companyId, pipelineId } = seed;
    try {
      const runId = await seedRun(db, seed, "RUNNING");
      const read = () => readReceiptUsage(tenantId, runId);
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimAt = new Date();
      const step = await db.runStep.create({ data: {
        runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
      } });
      const open = (at: Date) => db.spendHold.create({ data: {
        tenantId, callId: randomUUID(), binding: randomUUID(), companyId, projectId: pipelineId, runId,
        stepId: step.id, agentId: agent.id, model: "synthetic", claimAt: at, maximum: 100n,
        payer: "tenant", keySource: "tenant", state: "open",
      } });
      const close = (callId: string, actual: bigint | null) => db.spendHold.updateMany({
        where: { tenantId, callId, state: "open" },
        data: { state: actual === null ? "cancelled" : "settled", actual, closedAt: new Date() },
      });
      const post = (callId: string, actualMicros: string) => db.activityLog.create({ data: {
        tenantId, actor: "system", resource: "run", resourceId: runId, action: "model.spend",
        details: { callId, runStepId: step.id, actualMicros },
      } });
      const first = await open(claimAt);
      expect(await read()).toMatchObject({ revision: 1, pending: 1, settled: null });
      await close(first.callId, 0n);
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
      const zero = await post(first.callId, "0");
      expect(await read()).toMatchObject({ revision: 2, settled: { calls: 1, totalMicroUsd: "0" } });
      const retry = new Date(claimAt.getTime() + 1);
      await db.runStep.update({ where: { id: step.id }, data: { startedAt: retry } });
      const second = await open(retry);
      const cut = await open(retry);
      await close(cut.callId, null);
      await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      expect(await read()).toMatchObject({ revision: 5, pending: 1, cancelled: 1, settled: { calls: 1 } });
      const results = await Promise.all([close(second.callId, 73n), close(second.callId, 73n)]);
      expect(results.map(r => r.count).sort()).toEqual([0, 1]);
      const paid = await post(second.callId, "73");
      expect(await read()).toMatchObject({ revision: 6, status: "partial", session: null, pending: 0,
        settled: { calls: 2, totalMicroUsd: "73", agents: [{ agentId: agent.id, microUsd: "73" }] } });
      expect(await readReceiptUsage(randomUUID(), runId)).toMatchObject({ status: "unknown", settled: null });
      vi.stubEnv("RUN_RECEIPT_USAGE", "true");
      const { runRouter } = await import("../router");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const route = (path: string) => (runRouter as any).stack.find((l: any) => l.route?.path === path).route.stack[0].handle;
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId } });
      const req = Object.assign(new EventEmitter(), { auth: { tenantId, userId }, params: { id: runId }, query: {}, headers: {} });
      const res = Object.assign(new EventEmitter(), {
        set: vi.fn(), json: vi.fn(), writeHead: vi.fn(), write: vi.fn().mockReturnValue(true), end: vi.fn(),
      });
      await runWithTenant(tenantId, () => route("/:id")(req, res, (err: Error) => { throw err; }));
      const detail = res.json.mock.calls[0][0].receiptUsage;
      expect(detail).toMatchObject({ revision: 6, settled: { totalMicroUsd: "73", tokens: null } });
      expect(JSON.stringify(detail)).not.toContain(first.callId);
      await runWithTenant(tenantId, () => route("/:id/stream")(req, res));
      await vi.waitFor(() => expect(res.end).toHaveBeenCalledOnce());
      expect(res.write.mock.calls).toEqual([
        [`event: run-receipts\ndata: ${JSON.stringify(detail)}\n\n`], ["event: done\ndata: {}\n\n"],
      ]);
      // Same ledger sum, different allocation. Neither call is trustworthy.
      const reprice = async (row: typeof zero, callId: string, actualMicros: string) => {
        await forgetSpend(db, "activity_log", "id", row.id);
        await db.activityLog.create({ data: { ...row, details: { callId, runStepId: step.id, actualMicros } } });
      };
      await reprice(zero, first.callId, "1");
      await reprice(paid, second.callId, "72");
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
      await reprice(zero, first.callId, "0");
      await reprice(paid, second.callId, "73");
      expect(await read()).toMatchObject({ revision: 6 });
      // MAL-03 coverage: a stopped run whose step still runs is not settled yet.
      expect((await read()).coverage).toMatchObject({ outsideMicroUsd: null, covered: false });
      await db.runStep.update({ where: { id: step.id }, data: { status: "FAILED" } });
      // Settled receipts cover the recorded cost; anything else is shown as outside.
      expect((await read()).coverage).toEqual({ version: "run-receipt-coverage.v1", heldCalls: 3, pending: 0,
        unpricedCalls: 0, unpricedTokens: { inputTokens: 0, outputTokens: 0 }, toolCharges: 0,
        outsideMicroUsd: "0", covered: true });
      await db.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
        action: "model.cost.unknown", details: { runStepId: step.id, provider: "OPENAI", model: "unpriced", inputTokens: 11, outputTokens: 4 } } });
      await db.run.update({ where: { id: runId }, data: { costUsd: "0.000173" } });
      expect(await read()).toMatchObject({ revision: 6, settled: { totalMicroUsd: "73" }, coverage: {
        unpricedCalls: 1, unpricedTokens: { inputTokens: 11, outputTokens: 4 }, outsideMicroUsd: "100", covered: false } });
      // A retry left open: its estimate may sit in the run cost, so the gap is unknown, not counted.
      const again = new Date(retry.getTime() + 1);
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      await db.runStep.update({ where: { id: step.id }, data: { startedAt: again, status: "RUNNING" } });
      const third = await open(again);
      expect(await read()).toMatchObject({ revision: 7, pending: 1, settled: { totalMicroUsd: "73" },
        coverage: { pending: 1, outsideMicroUsd: null, covered: false } });
      await close(third.callId, null);
      // Another tenant's ledger never leaks into coverage.
      const other = await seedTenant(db, "snapshot-other");
      try {
        await db.activityLog.create({ data: { tenantId: other.tenantId, actor: "system", resource: "run", resourceId: runId,
          action: "model.cost.unknown", details: { inputTokens: 1, outputTokens: 1 } } });
        expect((await read()).coverage).toMatchObject({ unpricedCalls: 1 });
        // Only the system writes these ledger rows; anything else is not counted.
        await db.activityLog.create({ data: { tenantId, actor: "user", resource: "run", resourceId: runId,
          action: "model.cost.unknown", details: { inputTokens: 1, outputTokens: 1 } } });
        expect((await read()).coverage).toMatchObject({ unpricedCalls: 1 });
      } finally {
        await dropTenants(db, [other.tenantId]);
      }
      await db.run.update({ where: { id: runId }, data: { workspaceId: randomUUID() } });
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 20_000);
});

describe.skipIf(!hasTestDb)("authorized work-session usage", () => {
  it("reconciles bounded sends with live replacements and detail after loss, replay and no charge", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    const { reservedProviderCall, reconcileProviderCall } = await import("../../../lib/provider-reservation");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { runRouter } = await import("../router");
    const db = makeClient();
    const seed = await seedTenant(db, "bounded");
    const { tenantId, companyId, pipelineId } = seed;
    const userId = randomUUID();
    const runId = await seedRun(db, seed, "RUNNING");
    const req = Object.assign(new EventEmitter(), { auth: { tenantId, userId }, params: { id: runId }, query: {}, headers: {} });
    const res = Object.assign(new EventEmitter(), {
      set: vi.fn(), json: vi.fn(), writeHead: vi.fn(), write: vi.fn().mockReturnValue(true), end: vi.fn(),
    });
    const route = (path: string) => runWithTenant(tenantId, () =>
      (runRouter as any).stack.find((l: any) => l.route?.path === path).route.stack[0].handle(
        req, res, (err: Error) => { throw err; }));
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId } });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimAt = new Date();
      const step = await db.runStep.create({ data: {
        runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
      } });
      const balance = { limit: null, spent: 0n, open: 0n };
      const periodStartMs = Date.UTC(claimAt.getUTCFullYear(), claimAt.getUTCMonth(), 1);
      const monthly = <K extends "agent" | "project" | "company">(scope: K, scopeId: string) =>
        ({ ...balance, tenantId, periodStartMs, scope, scopeId });
      const outside = { tenant: balance, job: balance, run: balance, agent: monthly("agent", agent.id),
        project: monthly("project", pipelineId), company: monthly("company", companyId) };
      const send = vi.fn(async () => { throw new Error("lost response"); });
      const invoke = (turn: number) => runWithTenant(tenantId, () => reservedProviderCall({
        tenantId, companyId, runId, runStepId: step.id, claimStartedAt: claimAt,
        providerAuthority: {
          approved: async (_, attempt) => ({ ...attempt, claimAt, agentId: agent.id, projectId: pipelineId,
            maximum: 6000n, outside, keySource: "tenant", payer: "tenant", approved: true, expiresAt: Date.now() + 60000 }),
          sendBounded: send, receipt: async () => null,
        },
      }, { provider: "DEEPSEEK", source: "byok-default", model: "synthetic", turn, remaining: 1, payload: [] }));
      const frames = () => res.write.mock.calls.map(([frame]) => frame as string)
        .filter(f => f.startsWith("event: run-receipts")).map(f => JSON.parse(f.split("data: ")[1]));
      const check = async (seq: number, expected: object) => {
        if (seq) stream.current!.emit("message", "", JSON.stringify({
          runId, type: "COST_UPDATE", seq, ts: new Date().toISOString(),
        }));
        await route("/:id");
        const detail = res.json.mock.calls.at(-1)![0].receiptUsage;
        expect(detail).toMatchObject(expected);
        await vi.waitFor(() => expect(frames().at(-1)).toEqual(detail));
        const posts = await db.activityLog.findMany({ where: { tenantId, resourceId: runId, action: "model.spend" } });
        expect(detail.settled?.calls ?? 0).toBe(posts.length);
        const total = posts.reduce((sum, p) => sum + BigInt((p.details as { actualMicros: string }).actualMicros), 0n);
        expect(detail.settled?.totalMicroUsd ?? null).toBe(posts.length ? String(total) : null);
      };
      await route("/:id/stream");
      await check(0, { status: "unknown", settled: null });
      await expect(invoke(0)).rejects.toThrow("lost response");
      await expect(invoke(0)).rejects.toThrow();
      const open = () => db.spendHold.findFirstOrThrow({ where: { tenantId, runId, state: "open" } });
      const first = await open();
      await expect(runWithTenant(tenantId, () => reconcileProviderCall(first, { receipt: async () => null })))
        .rejects.toThrow("pending receipt");
      await check(1, { pending: 1, revision: 1, settled: null });
      const reconcile = () => runWithTenant(tenantId, () => reconcileProviderCall(first, {
        receipt: async call => ({ ...call, kind: "final", actual: 37n, inputTokens: 8, outputTokens: 5, outside }),
      }));
      expect((await reconcile()).state).toBe("settled");
      expect((await reconcile()).state).toBe("duplicate");
      const settled = { totalMicroUsd: "37", calls: 1, tokens: { inputTokens: 8, outputTokens: 5 },
        agents: [{ agentId: agent.id, microUsd: "37", models: [{ model: "synthetic", microUsd: "37" }] }] };
      await check(2, { revision: 2, pending: 0, settled });
      await expect(invoke(1)).rejects.toThrow("lost response");
      await check(3, { revision: 3, pending: 1, settled });
      const second = await open();
      await runWithTenant(tenantId, () => reconcileProviderCall(second, {
        receipt: async call => ({ ...call, kind: "proven-no-charge", outside }),
      }));
      await check(4, { status: "partial", revision: 4, pending: 0, cancelled: 1, settled });
      expect(frames()).toHaveLength(5);
      expect(send).toHaveBeenCalledTimes(2);
      req.emit("close");
      await db.activityLog.create({ data: {
        tenantId, resource: "run", resourceId: runId, actor: "system", action: "model.receipt.tokens",
        details: { callId: first.callId, runStepId: step.id, inputTokens: 8, outputTokens: 5 },
      } });
      await route("/:id");
      expect(res.json.mock.calls.at(-1)![0].receiptUsage.settled).toMatchObject({ ...settled, tokens: null });
    } finally {
      req.emit("close");
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });

  it("refreshes for another job, keeps missing totals unknown and clears an open stream on revocation", async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { runRouter } = await import("../router");
    const { readWorkSessionUsage } = await import("../work-session-usage");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "session");
    const userId = randomUUID();
    const actor = { tenantId, userId };
    const req = Object.assign(new EventEmitter(), { auth: actor, params: { id: "" }, query: {}, headers: {} });
    const res = Object.assign(new EventEmitter(), {
      set: vi.fn(), json: vi.fn(), writeHead: vi.fn(), write: vi.fn().mockReturnValue(true), end: vi.fn(),
    });
    const route = (path: string) => runWithTenant(tenantId, () =>
      (runRouter as any).stack.find((l: any) => l.route?.path === path).route.stack[0].handle(
        req, res, (err: Error) => { throw err; }));
    try {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.test" } });
      const member = await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
      const create = () => db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId,
          pipelineId, trigger: "manual", status: "PENDING" } });
      });
      const anchor = await create();
      req.params.id = anchor.id;
      await route("/:id");
      expect(res.json.mock.calls[0][0]).not.toHaveProperty("workSessionUsage");
      await route("/:id/stream");
      req.emit("close");
      expect(res.write).not.toHaveBeenCalled();
      vi.stubEnv("RUN_RECEIPT_USAGE", "true");
      await route("/:id");
      const initial = res.json.mock.calls.at(-1)![0].workSessionUsage;
      expect(initial).toMatchObject({ sessionId, complete: false, totalMicroUsd: null, jobs: [{ runId: anchor.id, settled: null }] });
      expect(await readWorkSessionUsage({ tenantId, userId: randomUUID() }, anchor.id)).toBeNull();
      expect(await readWorkSessionUsage({ tenantId: randomUUID(), userId }, anchor.id)).toBeNull();
      await route("/:id/stream");
      const frames = () => res.write.mock.calls.map(([frame]) => frame as string)
        .filter(f => f.startsWith("event: work-session-usage")).map(f => JSON.parse(f.split("data: ")[1]));
      await vi.waitFor(() => expect(frames()).toEqual([initial]));
      const other = await create();
      await db.run.update({ where: { id: other.id }, data: { status: "RUNNING" } });
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimAt = new Date();
      const step = await db.runStep.create({ data: {
        runId: other.id, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
      } });
      const callId = randomUUID();
      await db.spendHold.create({ data: {
        tenantId, callId, binding: randomUUID(), companyId, projectId: pipelineId, runId: other.id,
        stepId: step.id, agentId: agent.id, model: "synthetic", claimAt, maximum: 100n,
        payer: "tenant", keySource: "tenant", state: "open",
      } });
      const tick = (seq: number) => stream.current!.emit("message", "", JSON.stringify({
        runId: anchor.id, type: "COST_UPDATE", seq, ts: new Date().toISOString(),
      }));
      tick(1);
      await vi.waitFor(() => expect(frames()).toHaveLength(2));
      expect(frames()[1].revision).toBeGreaterThan(initial.revision);
      expect(frames()[1].jobs).toContainEqual(expect.objectContaining({ runId: other.id, pending: 1, settled: null }));
      await db.$transaction(tx => changeWorkSession(tx, actor, companyId, sessionId));
      tick(2);
      await vi.waitFor(() => expect(frames()[2]).toMatchObject({ closed: true, totalMicroUsd: null }));
      await db.spendHold.update({ where: { tenantId_callId: { tenantId, callId } },
        data: { state: "settled", actual: 37n, closedAt: new Date() } });
      tick(3);
      await vi.waitFor(() => expect(frames()).toHaveLength(4));
      expect(frames()[3].revision).toBeGreaterThan(frames()[2].revision);
      expect(frames()[3].jobs.find((j: { runId: string }) => j.runId === other.id).settled.totalMicroUsd).toBe("37");
      expect(frames()[3].totalMicroUsd).toBeNull();
      // Live member runs: the gap stays null and nothing claims coverage.
      expect(frames()[3].coverage).toEqual({ version: "work-session-coverage.v1", listedRuns: 2, listedSettledMicroUsd: "37",
        heldCalls: 1, pending: 0, unpricedCalls: 0, toolCharges: 0, outsideMicroUsd: null, listedRunsCovered: false });
      // Same membership revision, new coverage: the stream replaces the session frame.
      await db.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: other.id,
        action: "model.cost.unknown", details: { runStepId: step.id, inputTokens: null, outputTokens: null } } });
      tick(4);
      await vi.waitFor(() => expect(frames()).toHaveLength(5));
      expect(frames()[4]).toMatchObject({ revision: frames()[3].revision, coverage: { unpricedCalls: 1, listedRunsCovered: false } });
      res.write.mockReturnValueOnce(false);
      tick(5);
      // Live events first await a membership query. Revoke only after the
      // socket has actually accepted the blocked write and armed drain.
      await vi.waitFor(() => expect(res.listenerCount("drain")).toBe(1));
      await db.companyMember.delete({ where: { id: member.id } });
      tick(6);
      res.emit("drain");
      await vi.waitFor(() => expect(frames()[5]).toBeNull());
      expect(res.end).toHaveBeenCalledOnce();
      await route("/:id");
      expect(res.json.mock.calls.at(-1)![0].workSessionUsage).toBeNull();
    } finally {
      req.emit("close");
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
