import { randomUUID } from "node:crypto";
import type { Router } from "express";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

// Redis as the API process and a separate worker process share it.
const store = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../lib/redis", () => ({
  redis: {
    status: "ready",
    set: async (k: string, v: string) => store.set(k, v),
    del: async (k: string) => store.delete(k),
    mget: async (ks: string[]) => ks.map((k) => store.get(k) ?? null),
  },
}));
vi.mock("../../../lib/runEvents", () => ({ runEventChannel: () => "fixture", getBufferedRunEvents: async () => [] }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => vi.fn() }));
bindEnvToTestDb();

type Row = { id: string; executionHost?: string };

// MOB-04: the list, the dashboard list and the detail say the same about one run, whoever works on it.
describe.skipIf(!hasTestDb)("place of work of a run", () => {
  it("is server, computer or unknown for exactly the running attempt", { timeout: 60_000 }, async () => {
    for (const name of ["WORK_SESSIONS", "RUN_RECEIPT_USAGE", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS"]) vi.stubEnv(name, "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { runRouter } = await import("../router");
    const { dashboardRouter } = await import("../../dashboard/router");
    const { assignedRuns, reserveComputer, reportComputer } = await import("../execution-assignment");
    const db = makeClient();
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "rows");
    const foreign = await seedTenant(db, "rows-foreign");
    const actor = { tenantId, userId: randomUUID() };
    const mate = { tenantId, userId: randomUUID() };
    const stranger = { tenantId: foreign.tenantId, userId: randomUUID() };

    const get = async (router: Router, path: string, auth: typeof actor, id = "") => {
      type Layer = { route?: { path: string; stack: { handle: (...a: unknown[]) => unknown }[] } };
      const layer = (router as unknown as { stack: Layer[] }).stack.find((l) => l.route?.path === path)!;
      const res = { set: vi.fn(), json: vi.fn() };
      await runWithTenant(auth.tenantId, async () =>
        layer.route!.stack.at(-1)!.handle({ auth, params: { id }, query: {}, headers: {} }, res, (err: Error) => {
          throw err;
        }),
      );
      return res.json.mock.calls[0]![0];
    };
    const worker = async (claim: { runId: string; runStepId: string; claimStartedAt: Date; tenantId: string }) => {
      vi.resetModules();
      const loop = (await import("../execution-host")).observeServerLoop(claim)!;
      const before = store.size;
      loop.turn();
      await vi.waitFor(() => expect(store.size).toBe(before + 1));
      return loop;
    };

    try {
      for (const [who, company] of [
        [actor, companyId],
        [mate, companyId],
        [stranger, foreign.companyId],
      ] as const) {
        await db.user.create({ data: { id: who.userId, tenantId: who.tenantId, email: who.userId + "@example.test" } });
        await db.companyMember.create({ data: { ...who, companyId: company, role: "OWNER" } });
      }
      const { sessionId } = await db.$transaction((tx) => changeWorkSession(tx, actor, companyId));
      const { id: runId } = await db.$transaction(async (tx) => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({
          data: { tenantId, workspaceId: companyId, ownerUserId: actor.userId, pipelineId, trigger: "manual", status: "PENDING" },
        });
      });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({
        data: { runId, stepIndex: 0, name: "fixture", reasoning: "test", status: "RUNNING", startedAt: attempt },
      });
      const { id: doneId } = await db.run.create({ data: { tenantId, workspaceId: companyId, pipelineId, status: "COMPLETED" } });

      /** One word, the same on all three routes. */
      const word = async (who: typeof actor) => {
        const lists = [await get(runRouter, "/", who), await get(dashboardRouter, "/runs", who)] as { runs: Row[] }[];
        const words = lists.map(({ runs }) => {
          expect(runs.map((r) => r.id).sort()).toEqual([runId, doneId].sort());
          expect(runs.find((r) => r.id === doneId)).not.toHaveProperty("executionHost");
          expect(JSON.stringify(runs)).not.toContain("executionAssignment");
          return runs.find((r) => r.id === runId)!.executionHost;
        });
        const detail = await get(runRouter, "/:id", who, runId);
        expect(words).toEqual([detail.executionHost, detail.executionHost]);
        return detail.executionHost as string;
      };

      // A step that waits for a computer: nobody works on it.
      expect(await word(actor)).toBe("unknown");

      // The marker of another tenant, for the very same run and step, proves nothing.
      const claim = { tenantId, runId, runStepId: stepId, claimStartedAt: attempt };
      await worker({ ...claim, tenantId: foreign.tenantId });
      expect(await word(actor)).toBe("unknown");

      const loop = await worker(claim);
      expect(await word(actor)).toBe("server");
      expect(await word(mate)).toBe("server");
      expect((await get(runRouter, "/", stranger)).runs).toEqual([]);

      // From the reservation on, this attempt never reads server again.
      const { revision } = (await get(runRouter, "/:id", actor, runId)).workSessionUsage;
      const channel = { ...actor, computerId: randomUUID(), connectionId: randomUUID() };
      const id = (await reserveComputer({ ...actor, sessionId, revision, runId, stepId, attempt }, channel))!;
      expect(id).toBeTruthy();
      expect(await word(actor)).toBe("unknown");
      const asked = [{ runId, stepId, attempt }];
      expect(await assignedRuns(tenantId, asked)).toEqual(new Map([[runId, true]]));
      expect(await assignedRuns(foreign.tenantId, asked)).toEqual(new Map());
      expect(await assignedRuns(tenantId, [{ runId, stepId, attempt: new Date(attempt.getTime() + 1) }])).toEqual(new Map());

      // Acknowledged: the owner reads computer, a colleague does not.
      expect(await reportComputer(channel, id, 1, "running")).toBe(true);
      expect(await word(actor)).toBe("computer");
      expect(await word(mate)).toBe("unknown");
      expect(await reportComputer(channel, id, 2, "end")).toBe(true);
      expect(await word(actor)).toBe("unknown");
      expect(await assignedRuns(tenantId, asked)).toEqual(new Map([[runId, false]]));

      // A retry is a new attempt: the old marker and the old assignment say nothing about it.
      const retry = new Date(attempt.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      expect(await word(actor)).toBe("unknown");
      loop.close();
      const second = await worker({ ...claim, claimStartedAt: retry });
      expect(await word(actor)).toBe("server");
      second.close();
      await vi.waitFor(() => expect(store.size).toBe(1)); // only the foreign one is left
      expect(await word(actor)).toBe("unknown");

      vi.stubEnv("RUN_EXECUTION_HOST", "false");
      expect(await word(actor)).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId, foreign.tenantId]);
      await db.$disconnect();
    }
  });
});
