/** OTO-02 (APPROVALS_WAIT): what a waiting run holds back, its schedule and its budget. Real routes and tick, real PostgreSQL; the queue is a spy. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

const woken = vi.hoisted(() => vi.fn());
vi.mock("../../lib/lock-wake", async (orig) => ({ ...await orig<object>(), wakeAfterClose: woken }));
bindEnvToTestDb();
const add = vi.hoisted(() => vi.fn(async () => ({ id: "job" })));
vi.mock("../../lib/queue", () => ({
  runQueue: { add, getJob: vi.fn(async () => null) }, createWorker: vi.fn(), closeWorkers: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
const keys = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/redis", () => ({ redis: { set: async (key: string) => (keys.has(key) ? null : (keys.add(key), "OK")) } }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined), notifyUser: vi.fn(async () => undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => undefined) }));

(hasTestDb ? describe : describe.skip)("what a waiting run holds back (real Postgres)", () => {
  let db: PrismaClient, seed: Seed, admin: string, server: Server, base: string, slot = 0;
  const tenants: string[] = [];
  const DAY = 24 * 60 * 60_000;

  const post = async (path: string, body: unknown) => {
    const r = await fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: admin, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const run = (data: Record<string, unknown> = {}) => db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId,
    workspaceId: seed.companyId, status: "WAITING_APPROVAL", trigger: "scheduled", ...data } as never });
  const card = (runId: string) => db.approval.create({ data: { tenantId: seed.tenantId, runId, type: "SPEND", status: "PENDING",
    description: "Send the note", openEnded: true } });
  const statusOf = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    db = makeClient();
    const { approvalRouter } = await import("../../modules/approval/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express().use(express.json()).use("/approvals", approvalRouter).use("/runs", runRouter).use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(async () => {
    keys.clear();
    add.mockClear();
    vi.stubEnv("APPROVALS_WAIT", "true");
    seed = await seedTenant(db, "waithold");
    tenants.push(seed.tenantId);
    admin = randomUUID();
    await db.user.create({ data: { id: admin, tenantId: seed.tenantId, email: `${admin}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: admin, role: "MEMBER" } });
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    server?.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  describe("the schedule", () => {
    beforeEach(async () => {
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 8 * * *", enabled: true } });
    });
    const tick = async (pipelineId = seed.pipelineId) => {
      const { processScheduledTick } = await import("../../modules/pipeline/runner");
      slot += 60_000;
      return runWithoutTenant("test:oto-02", () => processScheduledTick(
        { name: "scheduled-run", data: { pipelineId }, timestamp: 1_000_000 + slot, opts: { delay: 0 } } as never));
    };
    const runs = () => db.run.count({ where: { tenantId: seed.tenantId } });
    const skips = async () => (await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "pipeline.schedule.skip" } }))
      .map(row => (row.details as { reason: string; waitingRunId?: string }));

    it("passes a waiting run by once, then holds until it is decided", async () => {
      const waiting = await run({ createdAt: new Date(Date.now() - 9 * DAY) });
      await tick();
      expect(await runs()).toBe(2);
      const next = await db.run.findFirstOrThrow({ where: { tenantId: seed.tenantId, id: { not: waiting.id } } });
      await db.run.update({ where: { id: next.id }, data: { status: "COMPLETED", completedAt: new Date() } });
      await tick();
      expect(await runs()).toBe(2);
      expect(await skips()).toEqual([expect.objectContaining({ reason: "waiting_approval", waitingRunId: waiting.id })]);
      await db.run.update({ where: { id: waiting.id }, data: { status: "COMPLETED", completedAt: new Date() } });
      await tick();
      expect(await runs()).toBe(3);
    });

    it("two waiting runs hold it, a run still going too, a draft on a phone does not", async () => {
      const first = await run({ trigger: "manual" });
      const second = await run({ trigger: "manual" });
      await tick();
      expect(await runs()).toBe(2);
      await db.run.update({ where: { id: second.id }, data: { status: "RUNNING" } });
      await tick();
      expect((await skips()).map(s => s.reason).sort()).toEqual(["overlap", "waiting_approval"]);
      await db.run.updateMany({ where: { id: { in: [first.id, second.id] }, tenantId: seed.tenantId }, data: { status: "CANCELLED" } });
      await run({ id: "pdr_" + randomUUID(), trigger: "manual" });
      await run({ id: "pdr_" + randomUUID(), trigger: "manual" });
      await tick();
      expect(await db.run.count({ where: { tenantId: seed.tenantId, trigger: "scheduled" } })).toBe(1);
    });

    it("a digest decides it again under its lock: two slots in the same instant start one run", async () => {
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { config: { digest: true } } });
      await run({ trigger: "manual", createdAt: new Date(Date.now() - 9 * DAY) });
      await Promise.all([tick(), tick(), tick()]);
      expect(await runs()).toBe(2);
    });

    it("switch off: one waiting run holds every tick, as before", async () => {
      vi.stubEnv("APPROVALS_WAIT", "false");
      await run();
      await tick();
      expect(await runs()).toBe(1);
      expect((await skips()).map(s => s.reason)).toEqual(["waiting_approval"]);
    });
  });

  it("a new try ends the offer to go on elsewhere, so a later yes to it starts nothing; switch off, the offer stays", async () => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    for (const waits of [true, false]) {
      vi.stubEnv("APPROVALS_WAIT", String(waits));
      const failed = await run({ status: "FAILED", state: "FAILED" });
      const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId: failed.id, stepIndex: 0, checkpoint: { messages: [], turn: 0 }, reason: "PROVIDER_FAILOVER", status: "OPEN",
        fromProvider: "ANTHROPIC", fromModel: "m" } });
      const offer = await db.approval.create({ data: { tenantId: seed.tenantId, runId: failed.id, type: "HANDOFF", status: "PENDING", description: "Go on elsewhere",
        openEnded: waits, metadata: { handoffId: ledger.id, suggestedProvider: "OPENAI" } } });
      woken.mockClear();
      expect((await post(`/runs/${failed.id}/retry`, {})).status).toBe(200);
      expect((await db.approval.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe(waits ? "REJECTED" : "PENDING");
      expect(woken.mock.calls).toEqual(waits ? [[seed.tenantId]] : []);
      expect((await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).status).toBe(waits ? "CANCELLED" : "OPEN");
      if (!waits) continue;
      await db.run.update({ where: { id: failed.id }, data: { status: "FAILED", state: "FAILED" } });
      expect((await post(`/approvals/${offer.id}/decide`, { decision: "APPROVED" })).status).toBe(409);
      expect(await statusOf(failed.id)).toBe("FAILED");
    }
  });

  describe("the budget", () => {
    const LIMIT = 20;
    const limit = async (usd: number) => {
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { config: { monthlyBudgetUsd: usd } } });
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: admin, action: "pipeline.budget.update", resource: "pipeline",
        resourceId: seed.pipelineId, details: { monthlyBudgetUsd: usd } } });
    };
    beforeEach(async () => {
      vi.stubEnv("RUN_BUDGET_SOURCE", "true");
      await db.agent.create({ data: { companyId: seed.companyId, name: "test", role: "test", systemPrompt: "" } });
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole: "test", order: 0 }] } });
      await limit(LIMIT);
    });
    const admit = async () => {
      const { admitRunBudget } = await import("../../modules/spend-cap/run-budget");
      const { tenantTx } = await import("../../lib/db");
      return runWithTenant(seed.tenantId, () => tenantTx(tx => admitRunBudget(tx, { tenantId: seed.tenantId, companyId: seed.companyId,
        pipeline: { id: seed.pipelineId, pipelineType: "SEQUENTIAL", steps: [{ agentRole: "test" }] }, jobBudget: null })))
        .then(b => Number(b!.micros) / 1e6, (e: { code?: string }) => e.code);
    };
    const yes = (id: string) => post(`/approvals/${id}/decide`, { decision: "APPROVED" });

    it("a waiting run keeps only what it used; switch off, its whole budget", async () => {
      await run({ budgetUsd: 15, costUsd: 3 });
      expect(await admit()).toBe(17);
      await run({ budgetUsd: 2, status: "RUNNING" });
      expect(await admit()).toBe(15);
      vi.stubEnv("APPROVALS_WAIT", "false");
      expect(await admit()).toBe(3);
    });

    it("ten decisions in the same second: as many go on as have room, the other cards stay open", async () => {
      const cards = await Promise.all(Array.from({ length: 10 }, async () => card((await run({ budgetUsd: 4 })).id)));
      const answers = await Promise.all(cards.map(c => yes(c.id)));
      expect(answers.filter(a => a.status === 200)).toHaveLength(5); // 5 x 4 = exactly the limit
      const refused = answers.filter(a => a.status !== 200);
      expect(refused.map(a => [a.status, a.body.code])).toEqual(Array(5).fill([409, "RUN_BUDGET_NO_ROOM"]));
      const rows = await db.approval.findMany({ where: { id: { in: cards.map(c => c.id) } }, include: { run: { select: { status: true } } } });
      expect(rows.filter(r => r.status === "APPROVED" && r.run.status === "RUNNING")).toHaveLength(5);
      const open = rows.filter(r => r.status === "PENDING" && r.run.status === "WAITING_APPROVAL");
      expect(open).toHaveLength(5);
      expect(add).toHaveBeenCalledTimes(5);
      // There is room again: the same card is decided.
      await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "RUNNING" }, data: { status: "COMPLETED", completedAt: new Date() } });
      expect((await yes(open[0]!.id)).status).toBe(200);
      // And a refusal never needs room.
      await limit(0);
      expect((await post(`/approvals/${open[1]!.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
      expect(await statusOf(open[1]!.runId)).toBe("CANCELLED");
    });

    it("a run paused while it waited asks when it is resumed; one without a budget never asks", async () => {
      const paused = await run({ budgetUsd: 15, status: "PAUSED" });
      const other = await run({ budgetUsd: 10, status: "RUNNING" });
      expect(await post(`/runs/${paused.id}/resume`, {})).toMatchObject({ status: 409, body: { code: "RUN_BUDGET_NO_ROOM" } });
      expect(await statusOf(paused.id)).toBe("PAUSED");
      const free = await run({ status: "PAUSED" });
      expect((await post(`/runs/${free.id}/resume`, {})).status).toBe(200);
      await db.run.update({ where: { id: other.id }, data: { status: "COMPLETED", completedAt: new Date() } });
      expect((await post(`/runs/${paused.id}/resume`, {})).status).toBe(200);
    });

    it("a no that lets the run go on is never held back", async () => {
      const waiting = await run({ budgetUsd: 15 });
      await run({ budgetUsd: 10, status: "RUNNING" });
      const c = await db.approval.create({ data: { tenantId: seed.tenantId, runId: waiting.id, type: "SANDBOX_ESCAPE", status: "PENDING",
        description: "Leave the sandbox", openEnded: true } });
      expect((await post(`/approvals/${c.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
      expect((await db.approval.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("REJECTED");
      expect(await statusOf(waiting.id)).toBe("RUNNING");
    });

    it("what cannot be read lets nothing go on", async () => {
      const c = await card((await run({ budgetUsd: 4 })).id);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { config: { monthlyBudgetUsd: 500 } } }); // not what its audited setter wrote
      expect(await yes(c.id)).toMatchObject({ status: 409, body: { code: "RUN_BUDGET_UNREADABLE" } });
      expect((await db.approval.findUniqueOrThrow({ where: { id: c.id } })).status).toBe("PENDING");
    });

    it("either switch off: a decision asks for no room", async () => {
      const ids = await Promise.all([1, 2].map(async () => (await card((await run({ budgetUsd: 15 })).id)).id));
      vi.stubEnv("RUN_BUDGET_SOURCE", "false");
      expect((await yes(ids[0]!)).status).toBe(200);
      vi.stubEnv("RUN_BUDGET_SOURCE", "true");
      vi.stubEnv("APPROVALS_WAIT", "false");
      expect((await yes(ids[1]!)).status).toBe(200);
    });
  });
});
