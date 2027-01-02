import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

const google = vi.hoisted(() => ({ payload: {} as Record<string, unknown> }));
vi.hoisted(() => { process.env.GOOGLE_CLIENT_ID ??= "test-client"; });
vi.mock("google-auth-library", () => ({ OAuth2Client: class {
  transporter = { interceptors: { request: { add: () => undefined } } };
  async getToken() { return { tokens: { id_token: "x" } }; }
  async verifyIdToken() { return { getPayload: () => google.payload }; }
} }));
vi.mock("../../../lib/redis", () => ({ redis: { set: async () => "OK", on: () => undefined } }));
vi.mock("../../../integrations/email-templates", () => ({
  sendWelcomeEmail: async () => undefined, sendPasswordResetEmail: async () => undefined, sendVerifyEmail: async () => undefined,
}));
bindEnvToTestDb();

const month = { periodStart: new Date("2026-09-01T00:00:00.000Z"), periodEnd: new Date("2026-10-01T00:00:00.000Z") };

describe.skipIf(!hasTestDb)("bonus runs belong to the UTC month, whatever the server's time zone (Postgres)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  const tenants: string[] = [];
  const zone = process.env.TZ;

  // [server time zone, a moment on the other side of the month there]
  const moments = [["America/New_York", "2026-09-01T02:00:00.000Z"], ["Asia/Tokyo", "2026-09-30T20:00:00.000Z"]] as const;

  async function owner(name: string) {
    const { tenantId } = await seedTenant(db, name);
    tenants.push(tenantId);
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, role: "OWNER", email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    return { tenantId, userId: id };
  }
  const call = async (who: { tenantId: string; userId: string }, method: string, path: string, body?: object) => {
    const bearer = jwt.sign({ ...who, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const meters = (tenantId: string) => db.usageMeter.findMany({ where: { tenantId, metric: "bonus_runs" },
    select: { value: true, periodStart: true, periodEnd: true } });
  function at(tz: string, moment: string) {
    process.env.TZ = tz;
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(moment) });
    // The case is real: here and now the local month is not the UTC month.
    expect(new Date().getMonth()).not.toBe(new Date().getUTCMonth());
  }

  beforeAll(async () => {
    db = makeClient();
    const { growthRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use(growthRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterEach(() => {
    vi.useRealTimers();
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });
  afterAll(async () => {
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it.each(moments)("redeeming a code and reading the total, server in %s", async (tz, moment) => {
    const [referrer, redeemer] = [await owner("bonus-a"), await owner("bonus-b")];
    const code = randomUUID();
    await db.referral.create({ data: { referrerTenantId: referrer.tenantId, referralCode: code } });
    // Earned earlier in the same UTC month, as sign-up with an address writes it.
    await db.usageMeter.create({ data: { tenantId: referrer.tenantId, metric: "bonus_runs", value: 5, ...month } });
    at(tz, moment);
    expect((await call(redeemer, "POST", "/referral/redeem", { code })).status).toBe(200);
    expect(await meters(referrer.tenantId)).toEqual([{ value: 10, ...month }]);
    expect(await meters(redeemer.tenantId)).toEqual([{ value: 5, ...month }]);
    expect((await call(referrer, "GET", "/stats")).body.bonusRuns).toBe(10);
  });

  it("the redeem answer says the code was accepted, and an older client's `reward` text promises nothing", async () => {
    const [referrer, redeemer] = [await owner("answer-a"), await owner("answer-b")];
    const code = randomUUID();
    await db.referral.create({ data: { referrerTenantId: referrer.tenantId, referralCode: code } });
    const answer = await call(redeemer, "POST", "/referral/redeem", { code });
    expect(answer).toEqual({ status: 200, body: { success: true, reward: "Referral code accepted" } });
  });

  it.each(moments)("signing up with Google and a code, server in %s", async (tz, moment) => {
    const referrer = await owner("bonus-g");
    const code = randomUUID();
    await db.referral.create({ data: { referrerTenantId: referrer.tenantId, referralCode: code } });
    const id = randomUUID();
    google.payload = { sub: id, email: id + "@example.invalid", email_verified: true, name: "Test" };
    const { googleCallback } = await import("../../auth/auth.service");
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    at(tz, moment);
    // As the sign-in route runs it: before login there is no tenant.
    const { tenant } = await runWithoutTenant("test: Google sign-up", () => googleCallback("x", code));
    tenants.push(tenant.id);
    expect(await meters(referrer.tenantId)).toEqual([{ value: 5, ...month }]);
    expect(await meters(tenant.id)).toEqual([{ value: 5, ...month }]);
  });
});
