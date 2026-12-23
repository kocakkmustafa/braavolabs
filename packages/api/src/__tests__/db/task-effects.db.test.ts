import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("BRA-513 durable task dispatch", () => {
  it.each(["success", "throw", "unknown", "crash"])("suppresses duplicate actions after %s", async scenario => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    const db = makeClient();
    const seed = await seedTenant(db, "effect");
    const { tenantId, companyId } = seed;
    try {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { claimEffect, claimControlIn } = await import("../../lib/task-effects");
      const { tenantTx } = await import("../../lib/db");
      const runId = await seedRun(db, seed, "RUNNING");
      const step = (stepIndex: number) => db.runStep.create({
        data: { runId, name: "test", stepIndex, reasoning: "test", status: "RUNNING", startedAt: new Date() },
      });
      const first = await step(0);
      await runWithTenant(tenantId, async () => {
        const control = () => tenantTx(tx => claimControlIn(tx, tenantId, runId, { connectionId: "id", action: "TRIGGER", targetId: "target" }));
        // Given back only while it is open: a request the platform certainly did not take.
        const refused = await control();
        await expect(control()).rejects.toThrow(/already requested/);
        await refused.release();
        const sent = await control();
        await sent.acknowledge();
        await sent.release();
        await expect(control()).rejects.toThrow(/already requested/);
      });
      const handler = vi.fn(async () => {
        if (scenario === "throw") throw new Error("reply lost");
        return { status: scenario === "unknown" ? "UNKNOWN" : "OK" };
      });
      const extraTools = new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" as const }, handler }]]);
      const scope = { tenantId, companyId, runId, runStepId: first.id };
      const input = { x: 1, y: 2 };
      await runWithoutTenant("worker:pipeline-runs", async () => {
        const dispatch = (runStepId: string, args = input) => executeTool("probe", args, { ...scope, runStepId, extraTools });
        await expect(claimEffect({ ...scope, companyId: "wrong" }, "probe", input)).rejects.toThrow();
        if (scenario === "crash") {
          await claimEffect(scope, "probe", input);
        } else {
          const pair = await Promise.all([dispatch(first.id), dispatch(first.id)]);
          expect(pair.filter(r => r.status === "COMPLETED")).toHaveLength(scenario === "success" ? 1 : 0);
          expect(handler).toHaveBeenCalledTimes(1);
        }
        await db.runStep.delete({ where: { id: first.id } });
        const replacement = await step(0);
        const retry = await dispatch(replacement.id, { y: 2, x: 1 });
        expect(retry.error).toMatch(scenario === "success" ? /already completed/ : /outcome unknown/);
        expect(handler).toHaveBeenCalledTimes(scenario === "crash" ? 0 : 1);
        await dispatch(replacement.id, { x: 3, y: 2 });
        const next = await step(1);
        await dispatch(next.id);
        const worker = (runStepId: string) => claimEffect({ ...scope, runStepId, hierarchical: "worker" }, "probe", input);
        const ack = await worker(replacement.id);
        if (typeof ack !== "function") throw new Error("Expected initial worker claim");
        await ack();
        expect(await worker(next.id)).toBe("completed");
        expect(handler).toHaveBeenCalledTimes(scenario === "crash" ? 2 : 3);
      });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
