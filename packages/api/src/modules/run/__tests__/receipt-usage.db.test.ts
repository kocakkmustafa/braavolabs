import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

vi.mock("../../../lib/redis", () => ({ redis: { duplicate: () => Object.assign(new EventEmitter(), {
  subscribe: async () => 1, unsubscribe: async () => 1, quit: async () => "OK",
}) } }));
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
      const first = await open(claimAt);
      expect(await read()).toMatchObject({ revision: 1, pending: 1, settled: null });
      await close(first.callId, 0n);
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
      expect(await read()).toMatchObject({ revision: 6, status: "partial", session: null, pending: 0,
        settled: { calls: 2, totalMicroUsd: "73", agents: [{ agentId: agent.id, microUsd: "73" }] } });
      expect(await readReceiptUsage(randomUUID(), runId)).toMatchObject({ status: "unknown", settled: null });
      vi.stubEnv("RUN_RECEIPT_USAGE", "true");
      const { runRouter } = await import("../router");
      const { runWithTenant } = await import("../../../lib/tenant-context");
      const route = (path: string) => (runRouter as any).stack.find((l: any) => l.route?.path === path).route.stack[0].handle;
      const req = Object.assign(new EventEmitter(), { auth: { tenantId }, params: { id: runId }, query: {}, headers: {} });
      const res = Object.assign(new EventEmitter(), {
        set: vi.fn(), json: vi.fn(), writeHead: vi.fn(), write: vi.fn().mockReturnValue(true), end: vi.fn(),
      });
      await runWithTenant(tenantId, () => route("/:id")(req, res, (err: Error) => { throw err; }));
      const detail = res.json.mock.calls[0][0].receiptUsage;
      expect(detail).toMatchObject({ revision: 6, settled: { totalMicroUsd: "73" } });
      expect(JSON.stringify(detail)).not.toContain(first.callId);
      await runWithTenant(tenantId, () => route("/:id/stream")(req, res));
      await vi.waitFor(() => expect(res.end).toHaveBeenCalledOnce());
      expect(res.write.mock.calls).toEqual([
        [`event: run-receipts\ndata: ${JSON.stringify(detail)}\n\n`], ["event: done\ndata: {}\n\n"],
      ]);
      await db.run.update({ where: { id: runId }, data: { workspaceId: randomUUID() } });
      expect(await read()).toMatchObject({ status: "unknown", settled: null });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
