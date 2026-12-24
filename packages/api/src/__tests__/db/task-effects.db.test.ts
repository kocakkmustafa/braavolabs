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
        if (typeof ack === "string") throw new Error("Expected initial worker claim");
        await ack.acknowledge();
        expect(await worker(next.id)).toBe("completed");
        expect(handler).toHaveBeenCalledTimes(scenario === "crash" ? 2 : 3);
      });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });

  it("SW-5: a call refused before sending gives its mark back; not when an earlier request of it had left", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    const db = makeClient();
    const seed = await seedTenant(db, "effect-unsent");
    const { tenantId, companyId } = seed;
    try {
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { EgressDeniedError, guardFetch, bindSdkRequest } = await import("../../lib/egress-guard");
      const wire = vi.fn(async () => new Response("{}"));
      const guarded = guardFetch(wire as unknown as typeof fetch);
      const runId = await seedRun(db, seed, "RUNNING");
      const step = await db.runStep.create({
        data: { runId, name: "test", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt: new Date() },
      });
      let act: () => Promise<unknown> = async () => { throw new EgressDeniedError(); };
      const handler = vi.fn(() => act());
      const extraTools = new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" as const }, handler }]]);
      await runWithoutTenant("worker:pipeline-runs", async () => {
        const dispatch = (args: Record<string, unknown>) => executeTool("probe", args, { tenantId, companyId, runId, runStepId: step.id, extraTools });
        const marks = () => db.taskEffect.count({ where: { tenantId, runId } });
        // Twice: the second try reaches the handler again instead of "outcome unknown".
        for (let i = 1; i <= 2; i++) {
          const refused = await dispatch({ a: 1 });
          expect(refused).toMatchObject({ status: "FAILED", error: expect.stringMatching(/egress rules/) });
          expect(refused).not.toHaveProperty("outcomeUnknown");
          expect(handler).toHaveBeenCalledTimes(i);
          expect(await marks()).toBe(0);
        }
        act = async () => ({ status: "OK" });
        expect(await dispatch({ a: 1 })).toMatchObject({ status: "COMPLETED" });
        expect(await marks()).toBe(1);
        // One request went out through the guard, by fetch or by an SDK; the refusal of the next one proves nothing.
        const first: Array<() => unknown> = [
          () => guarded("https://api.anthropic.com/v1/messages", { method: "POST" }),
          () => bindSdkRequest("https://api.anthropic.com/v1/messages", { method: "POST" }),
        ];
        for (const [i, send] of first.entries()) {
          act = async () => { await send(); throw new EgressDeniedError(); };
          expect(await dispatch({ b: i })).toMatchObject({ status: "FAILED", outcomeUnknown: true });
          expect((await dispatch({ b: i })).error).toMatch(/outcome unknown/);
          expect(await marks()).toBe(2 + i);
        }
        expect(wire).toHaveBeenCalledTimes(1);
        // A token refresh only prepares the action.
        const { asPreparation } = await import("../../lib/tool-call-context");
        act = async () => {
          await asPreparation(() => guarded("https://api.anthropic.com/v1/messages", { method: "POST" }));
          throw new EgressDeniedError();
        };
        expect(await dispatch({ c: 1 })).toMatchObject({ status: "FAILED", notSent: true });
        expect(await marks()).toBe(3);
      });
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
