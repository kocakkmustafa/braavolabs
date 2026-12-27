import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const model = vi.hoisted(() => vi.fn());
vi.mock("../../services/ai-client", async (original) => ({
  ...(await original<typeof import("../../services/ai-client")>()),
  chatCompletion: model,
}));
const send = vi.hoisted(() => vi.fn());
vi.mock("../../services/push", () => ({ notifyUser: send }));

describe.skipIf(!hasTestDb)("BRA-232 ordered tool completions", () => {
  it.each([false, true, "agent", "worker", "manager", "multiple"])(
    "serializes, rolls back and resumes (owner changed %s)",
    async (changed) => {
      vi.stubEnv("RUN_TOOL_LOOP", "true");
      send.mockReset();
      const { beginTool, finishTool } = await import("../../lib/run-loop-store");
      const { tenantTx } = await import("../../lib/db");
      const { resumeToRunning } = await import("../../modules/run/resume");
      const { deliverToolNotice } = await import("../../modules/governance/tool-notice");
      const db = makeClient();
      const seed = await seedTenant(db, "loop");
      const { tenantId, companyId } = seed;
      try {
        const runId = await seedRun(db, seed, "RUNNING");
        const agent = await db.agent.create({ data: { companyId, name: "a", role: "a", systemPrompt: "" } });
        const claimStartedAt = new Date();
        const step = await db.runStep.create({
          data: { runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "test", status: "RUNNING", startedAt: claimStartedAt },
        });
        const owner = async () => {
          const user = await db.user.create({ data: { tenantId, email: randomUUID() + "@example.test" } });
          await db.companyMember.create({ data: { tenantId, companyId, userId: user.id, role: "OWNER" } });
          return user.id;
        };
        const userId = await owner();
        let second = "";
        if (changed === "agent" || changed === "worker" || changed === "manager") {
          const { runProviderAgentLoop } = await import("../../modules/agent/claude");
          const handler = vi.fn(async () => ({ ok: true }));
          model.mockReset().mockResolvedValue({
            content: "",
            inputTokens: 3,
            outputTokens: 1,
            model: "deepseek-chat",
            provider: "DEEPSEEK",
            toolCalls: Array.from({ length: 7 }, (_, i) => ({ id: String(i), name: "probe", argumentsJson: "{}" })),
          });
          const loop = runWithoutTenant("worker:pipeline-runs", () =>
            runProviderAgentLoop(
              {
                systemPrompt: "test",
                userMessage: "test",
                toolNames: [],
                tenantId,
                maxTurns: 2,
                budgetUsd: 1,
                extraTools: new Map([["probe", { name: "probe", description: "probe", inputSchema: { type: "object" }, handler }]]),
                govContext: {
                  ...(changed === "agent" ? {} : { hierarchical: changed as "worker" | "manager" }),
                  tenantId,
                  companyId,
                  runId,
                  runStepId: step.id,
                  claimStartedAt,
                  toolGuard: { agentId: agent.id, paused: false },
                },
              },
              { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" },
            ),
          );
          await expect(loop).rejects.toMatchObject({ runStatus: "PAUSED" });
          expect(handler).toHaveBeenCalledTimes(5);
          expect(model).toHaveBeenCalledTimes(1);
          expect(send).toHaveBeenCalledTimes(1);
          expect(await db.runToolCompletion.count({ where: { tenantId, runId } })).toBe(5);
          return;
        }
        const event = () => ({
          tenantId,
          companyId,
          runId,
          agentId: agent.id,
          runStepId: step.id,
          claimStartedAt,
          tool: "search",
          eventId: randomUUID(),
        });
        const where = { tenantId, runId };
        await runWithTenant(tenantId, async () => {
          await expect(beginTool({ ...event(), companyId: randomUUID() })).rejects.toThrow();
          await expect(beginTool({ ...event(), agentId: randomUUID() })).rejects.toThrow();
          await expect(beginTool({ ...event(), claimStartedAt: new Date(0) })).rejects.toThrow();
          const calls = Array.from({ length: 5 }, event);
          for (const c of calls) expect(await beginTool(c)).toBe(true);
          const finish = (c: ReturnType<typeof event>) => finishTool(c, "success");
          expect((await Promise.all([finish(calls[0]), finish(calls[0])])).sort()).toEqual(["continue", "duplicate"]);
          await Promise.all(calls.slice(1, 4).map(finish));
          await expect(
            finishTool(calls[4], "success", (fn) =>
              tenantTx(async (tx) => {
                await fn(tx);
                throw new Error("rollback");
              }),
            ),
          ).rejects.toThrow("rollback");
          expect(await db.runToolCompletion.count({ where: { ...where, sequence: null } })).toBe(1);
          expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("RUNNING");
          if (changed === "multiple") second = await owner();
          expect(await finish(calls[4])).toBe("pause");
          expect(await finish(calls[4])).toBe("pause");
          await expect(finishTool(calls[4], "failure")).rejects.toThrow("Conflicting");
          expect(await beginTool(event())).toBe(false);
          if (changed === true) {
            await db.companyMember.deleteMany({ where: { tenantId, companyId, userId } });
            await owner();
          }
          await Promise.all([deliverToolNotice(tenantId, runId), deliverToolNotice(tenantId, runId)]);
          // Every owner of the company is told, each once; somebody who became an owner after the pause is not.
          const told = changed === true ? [] : [userId, ...(second ? [second] : [])];
          expect(send.mock.calls.map((c) => c[0]).sort()).toEqual(told.sort());
          const resume = (explicit = true) =>
            tenantTx((tx) => resumeToRunning(tx, runId, tenantId, { rejectIfAlreadyRunning: true, explicit }));
          await expect(resume()).rejects.toThrow("Wait for tool");
          await db.runStep.update({ where: { id: step.id }, data: { status: "PENDING" } });
          await expect(resume(false)).rejects.toThrow("Wait for tool");
          await resume();
          claimStartedAt.setTime(claimStartedAt.getTime() + 1000);
          await db.runStep.update({ where: { id: step.id }, data: { status: "RUNNING", startedAt: claimStartedAt } });
          const next = event();
          expect(await beginTool(next)).toBe(true);
          expect(await finish(next)).toBe("continue");
          expect(
            (await db.runToolCompletion.findMany({ where, orderBy: { sequence: "asc" } })).map((r) => [Number(r.sequence), Number(r.consecutive)]),
          ).toEqual([
            [1, 1],
            [2, 2],
            [3, 3],
            [4, 4],
            [5, 5],
            [6, 1],
          ]);
        });
      } finally {
        vi.unstubAllEnvs();
        await dropTenants(db, [tenantId]);
        await db.$disconnect();
      }
    },
  );
});
