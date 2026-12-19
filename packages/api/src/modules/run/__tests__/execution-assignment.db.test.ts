import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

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

describe.skipIf(!hasTestDb)("computer execution assignment", () => {
  it("requires a current authenticated executor and exact session attempt", async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    const { changeWorkSession, joinWorkSession } = await import("../../../lib/work-session");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { runRouter } = await import("../router");
    const { reserveComputer, reportComputer } = await import("../execution-assignment");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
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
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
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
      vi.stubEnv("RUN_RECEIPT_USAGE", "true");
      const runId = anchor.id;
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const { id: stepId } = await db.runStep.create({ data: {
        runId, stepIndex: 0, name: "fixture", reasoning: "test", status: "RUNNING", startedAt: attempt,
      } });
      const read = async () => {
        await route("/:id");
        return res.json.mock.calls.at(-1)![0];
      };
      const { revision } = (await read()).workSessionUsage;
      const a = { ...actor, sessionId, revision, runId, stepId, attempt };
      const channel = { ...actor, computerId: randomUUID(), connectionId: randomUUID() };
      expect(await reserveComputer({ ...a, sessionId: randomUUID() }, channel)).toBeNull();
      const id = (await reserveComputer(a, channel))!;
      expect(id).toBeTruthy();
      expect(await reserveComputer(a, { ...channel, computerId: randomUUID() })).toBeNull();
      for (const field of ["tenantId", "userId", "computerId", "connectionId"]) {
        expect(await reportComputer({ ...channel, [field]: randomUUID() }, id, 1, "running")).toBe(false);
      }
      expect((await read()).executionHost).toBe("unknown");
      expect(await reportComputer(channel, id, 1, "running")).toBe(true);
      expect(await reportComputer(channel, id, 1, "running")).toBe(false);
      expect(await reportComputer(channel, id, 3, "running")).toBe(false);
      expect(await read()).toMatchObject({ executionHost: "computer", executionAssignment: {
        runId, sessionId, revision, stepId, startedAt: attempt.toISOString(), computer: channel.computerId.slice(-12),
      } });
      await db.runStep.update({ where: { id: stepId }, data: { reasoning: "progress" } });
      expect((await read()).executionHost).toBe("unknown");
      expect(await reportComputer(channel, id, 2, "running")).toBe(true);
      expect((await read()).executionAssignment.revision).toBeGreaterThan(revision);
      await db.executionAssignment.updateMany({ where: { tenantId, id }, data: { expiresAt: new Date(0) } });
      expect(await reportComputer(channel, id, 3, "running")).toBe(false);
      expect((await read()).executionHost).toBe("unknown");
      const retry = new Date(attempt.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: retry } });
      expect(await reserveComputer(a, channel)).toBeNull();
      const next = (await reserveComputer({ ...a, revision: (await read()).workSessionUsage.revision, attempt: retry }, channel))!;
      expect(await reportComputer(channel, next, 1, "running")).toBe(true);
      await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect(await reportComputer(channel, next, 2, "running")).toBe(false);
      const last = new Date(retry.getTime() + 1);
      await db.runStep.update({ where: { id: stepId }, data: { startedAt: last } });
      const finalId = (await reserveComputer({ ...a, revision: (await read()).workSessionUsage.revision, attempt: last }, channel))!;
      expect(await reportComputer(channel, finalId, 1, "running")).toBe(true);
      await db.$transaction(tx => changeWorkSession(tx, actor, companyId, sessionId));
      expect(await reportComputer(channel, finalId, 2, "running")).toBe(false);
      expect((await read()).executionHost).toBe("unknown");
      expect(await reportComputer(channel, finalId, 3, "end")).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
