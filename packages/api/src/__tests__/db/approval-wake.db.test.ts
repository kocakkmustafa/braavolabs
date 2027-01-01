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
});
