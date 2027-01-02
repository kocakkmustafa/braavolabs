/** LOCK_STATUS_WAKE: an approval decided or closed on one device wakes the iPhones with nothing to see, over real HTTP and Postgres. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
if (redisUrl) process.env.REDIS_URL = redisUrl;

vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn().mockResolvedValue(undefined),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));

const PUSH = "https://exp.host/--/api/v2/push/send";

describe.skipIf(!hasTestDb || !redisUrl)("silent wake after an approval is decided or closed", () => {
  let db: PrismaClient;
  let seed: Seed;
  let base: string;
  let stop: () => void;
  const [me, off] = [randomUUID(), randomUUID()];
  const sent: unknown[] = [];
  const realFetch = globalThis.fetch;

  const post = (path: string, body: unknown = {}) => realFetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ userId: me, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!)}` },
    body: JSON.stringify(body),
  });
  const ok = async (response: Response) => expect(response.status, await response.clone().text()).toBe(200);
  const waiting = async (card = true) => {
    const runId = await seedRun(db, seed, "WAITING_APPROVAL");
    const approval = card ? await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "INPUT", description: "Synthetic", status: "PENDING" } }) : null;
    return { runId, approvalId: approval?.id ?? "" };
  };
  const wake = [{ to: `synthetic-${me}-ios`, priority: "normal", _contentAvailable: true }];
  const oneWake = () => vi.waitFor(() => expect(sent).toEqual([wake]), { timeout: 5000 });
  const quiet = () => new Promise(resolve => setTimeout(resolve, 600));

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "wake");
    const { tenantId, companyId } = seed;
    await db.user.createMany({ data: [me, off].map(id => ({ id, tenantId, email: `${id}@example.invalid`, role: "ADMIN" as const, emailVerifiedAt: new Date() })) });
    await db.companyMember.createMany({ data: [me, off].map(userId => ({ tenantId, companyId, userId })) });
    await db.notificationPref.create({ data: { userId: off, approvals: false } });
    const { createPushSession, registerPushDevice } = await import("../../lib/pushOwnership");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(tenantId, async () => {
      for (const [userId, platform] of [[me, "ios"], [me, "android"], [off, "ios"]] as const) {
        const pushSessionId = randomUUID();
        await createPushSession({ tenantId, userId }, pushSessionId, new Date(Date.now() + 3_600_000));
        await registerPushDevice({ tenantId, userId, pushSessionId }, { token: `synthetic-${userId}-${platform}`, revision: 1, platform, locale: "en" });
      }
    });
    const { approvalRouter } = await import("../../modules/approval/router");
    const { runRouter } = await import("../../modules/run/router");
    const { governanceRouter } = await import("../../modules/governance/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/approvals", approvalRouter);
    app.use("/runs", runRouter);
    app.use("/governance", governanceRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = () => { server.closeAllConnections(); server.close(); };
  });
  beforeEach(() => {
    sent.length = 0;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (url !== PUSH) return realFetch(url, init);
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ data: [] }));
    });
    vi.stubEnv("LOCK_STATUS_WAKE", "true");
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });
  afterAll(async () => {
    stop?.();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  it("sends nothing while the switch is off", async () => {
    vi.stubEnv("LOCK_STATUS_WAKE", "");
    await ok(await post(`/approvals/${(await waiting()).approvalId}/decide`, { decision: "APPROVED" }));
    await ok(await post(`/runs/${(await waiting()).runId}/stop`));
    await quiet();
    expect(sent).toEqual([]);
  });

  it.each(["APPROVED", "REJECTED"])("wakes only the iPhone, with nothing to see, after a decision %s", async (decision) => {
    await ok(await post(`/approvals/${(await waiting()).approvalId}/decide`, { decision }));
    await oneWake();
  });

  it("wakes after a stop closed a card", async () => {
    await ok(await post(`/runs/${(await waiting()).runId}/stop`));
    await oneWake();
  });

  it("wakes after a hard stop closed a card", async () => {
    await ok(await post(`/governance/hard-stop/${(await waiting()).runId}`, { reason: "Synthetic" }));
    await oneWake();
  });

  it("sends nothing when a stop closed no card", async () => {
    await ok(await post(`/runs/${(await waiting(false)).runId}/stop`));
    await quiet();
    expect(sent).toEqual([]);
  });

  it("sends nothing when the decision is refused", async () => {
    const { approvalId } = await waiting();
    await ok(await post(`/approvals/${approvalId}/decide`, { decision: "REJECTED" }));
    await oneWake();
    sent.length = 0;
    expect((await post(`/approvals/${approvalId}/decide`, { decision: "APPROVED" })).status).toBe(409);
    await quiet();
    expect(sent).toEqual([]);
  });

  // Closings that no person makes, each through the function that does it in production.
  describe("a card that closes by itself", () => {
    const inTenant = async <T>(fn: () => Promise<T>) => (await import("../../lib/tenant-context")).runWithTenant(seed.tenantId, fn);
    const statusOf = async (id: string) => (await db.approval.findUniqueOrThrow({ where: { id } })).status;
    const card = async (status: "RUNNING" | "WAITING_APPROVAL" | "COMPLETED", data: object = {}, open = true) => {
      const runId = await seedRun(db, seed, status);
      const approval = open ? await db.approval.create({
        data: { runId, tenantId: seed.tenantId, type: "INPUT", description: "Synthetic", status: "PENDING", ...data } }) : null;
      return { runId, approvalId: approval?.id ?? "" };
    };
    const expire = async () => {
      const due = await card("WAITING_APPROVAL", { expiresAt: new Date(Date.now() - 60_000) });
      await (await import("../../modules/approval/expiry-cron")).runApprovalExpiry([seed.tenantId]);
      expect(await statusOf(due.approvalId)).toBe("REJECTED");
    };
    const sweep = async (closed: number) => {
      vi.stubEnv("APPROVALS_WAIT", "true");
      const { sweepWaitingCards } = await import("../../modules/approval/gone-sweep");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      expect((await runWithoutTenant("test:sweep", () => sweepWaitingCards([seed.tenantId]))).closed).toBe(closed);
    };
    const manager = async (open: boolean) => {
      const { closeManagerDispatch } = await import("../../modules/pipeline/manager-close");
      const { runId, approvalId } = await card("RUNNING", {}, open);
      const startedAt = new Date();
      const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "m", role: "manager", model: "synthetic", systemPrompt: "Synthetic" } });
      const row = await db.runStep.create({ data: { runId, agentId: agent.id, stepIndex: 0, name: "manager:dispatch", status: "RUNNING", startedAt, reasoning: "r" } });
      await inTenant(() => closeManagerDispatch({ runId, tenantId: seed.tenantId, managerId: agent.id, id: row.id, startedAt, costUsd: 0,
        promptTokens: 1, completionTokens: 1, outcome: { kind: "failure", error: "Synthetic" } }));
      if (open) expect(await statusOf(approvalId)).toBe("REJECTED");
    };

    /** Every way a run ends by itself; `open`: whether it has a card to take with it. */
    const ends: Array<[string, (open: boolean) => Promise<unknown>]> = [
      ["a step or limit that fails it", async open => {
        const { writeLifecycle } = await import("../../modules/run/write-lifecycle");
        const { runId } = await card("RUNNING", {}, open);
        expect(await inTenant(() => writeLifecycle(runId, seed.tenantId, "FAILED", { completedAt: new Date() }))).toBe(true);
      }],
      ["a manager's failure", manager],
      ["a refused start", async open => {
        const { refuseWithCards } = await import("../../modules/run/ended-cards");
        const { runId } = await card("RUNNING", {}, open);
        await inTenant(() => refuseWithCards(seed.tenantId, runId, "Synthetic", { where: { id: runId, tenantId: seed.tenantId }, data: { status: "FAILED" } }));
      }],
      ["a crash with no retry left", async open => {
        vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
        const { recoverOrEnd } = await import("../../modules/run/ended-cards");
        const { runId } = await card("RUNNING", {}, open);
        await db.run.update({ where: { id: runId }, data: { state: "RUNNING" } });
        expect(await inTenant(() => recoverOrEnd(runId, { tenantId: seed.tenantId, maxRetries: 0 }))).toEqual({ action: "failed" });
      }],
      ["a run nobody owns", async open => {
        const { endOrphan } = await import("../../modules/run/run-owner");
        const { runId } = await card("RUNNING", {}, open);
        expect(await endOrphan(seed.tenantId, runId, 0, {}, "Synthetic")).not.toBeNull();
      }],
      ["an outside action whose result nobody knows", async open => {
        const { takeRun } = await import("../../modules/run/run-owner");
        const { runId } = await card("RUNNING", {}, open);
        await db.runStep.create({ data: { runId, stepIndex: 0, name: "work", status: "RUNNING", reasoning: "", startedAt: new Date(), outsideActionAt: new Date() } });
        expect(await takeRun(seed.tenantId, runId)).toMatchObject({ kind: "ended" });
      }],
    ];

    it.each(ends)("wakes once when %s closed a card", async (_name, end) => {
      await end(true);
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it.each(ends)("sends nothing when %s closed no card", async (_name, end) => {
      await end(false);
      await quiet();
      expect(sent).toEqual([]);
    });

    it("wakes once when a card expires without a notice", async () => {
      await expire();
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it("adds no silent wake to an expiry notice", async () => {
      vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "true");
      await expire();
      await vi.waitFor(() => expect(sent).not.toEqual([]), { timeout: 5000 });
      await quiet();
      expect(sent).not.toContainEqual(wake);
    });

    it("wakes once when the hourly look closes a card of a run that is over", async () => {
      const over = await card("COMPLETED");
      await sweep(1);
      expect(await statusOf(over.approvalId)).toBe("REJECTED");
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it("wakes once when a site question expires", async () => {
      const due = await card("WAITING_APPROVAL", { metadata: { scopedPermissionQuestion: {} }, expiresAt: new Date(Date.now() - 60_000) });
      await (await import("../../modules/approval/expiry-cron")).runApprovalExpiry([seed.tenantId]);
      expect(await statusOf(due.approvalId)).toBe("REJECTED");
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it("wakes once when nobody is left to answer", async () => {
      const left = await card("WAITING_APPROVAL", { metadata: { computerQuestion: { userId: randomUUID() } } });
      await sweep(1);
      expect(await statusOf(left.approvalId)).toBe("REJECTED");
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it("wakes once when nobody is left to answer, also with a second card ending with it", async () => {
      const left = await card("WAITING_APPROVAL", { metadata: { computerQuestion: { userId: randomUUID() } } });
      const other = await db.approval.create({
        data: { runId: left.runId, tenantId: seed.tenantId, type: "INPUT", description: "Synthetic", status: "PENDING" } });
      await sweep(1);
      expect(await statusOf(left.approvalId)).toBe("REJECTED");
      expect(await statusOf(other.id)).toBe("REJECTED");
      await oneWake();
      await quiet();
      expect(sent).toEqual([wake]);
    });

    it("sends nothing for any of them while the switch is off", async () => {
      vi.stubEnv("LOCK_STATUS_WAKE", "");
      for (const [, end] of ends) await end(true);
      await expire();
      await card("COMPLETED");
      await sweep(1);
      await quiet();
      expect(sent).toEqual([]);
    });
  });
});
