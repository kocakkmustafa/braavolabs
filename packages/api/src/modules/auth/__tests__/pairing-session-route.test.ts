import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { env } from "../../../config/env";
import { authRouter } from "../auth.router";
import { configurePairingSessions } from "../pairing-sessions";
import { hashPassword, shutdownPasswordPool } from "../password-hash";

const mocks = vi.hoisted(() => ({
  membership: vi.fn(), incr: vi.fn(), expire: vi.fn(), attempts: vi.fn(), warn: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({ prisma: { user: { findFirst: mocks.membership } } }));
vi.mock("../../../lib/redis", () => ({ redis: { incr: mocks.incr, expire: mocks.expire, eval: mocks.attempts } }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: mocks.warn } }));
vi.mock("../../../config/env", async () => ({
  env: { JWT_SECRET: (await import("node:crypto")).randomBytes(32).toString("hex") },
}));
vi.mock("../auth.service", () => ({}));

const password = ` ${randomBytes(18).toString("hex")} `;
const account = { userId: "user1", tenantId: "tenant1" };
const tx = {
  $queryRaw: vi.fn(),
  user: { findFirst: vi.fn() },
  pairingSession: { create: vi.fn() },
  activityLog: { create: vi.fn() },
};
let server: Server;
let url: string;
let hash: string;
function bearer(extra = {}) {
  return `Bearer ${jwt.sign({ ...account, role: "OWNER", exp: Math.floor(Date.now() / 1000) + 60, ...extra }, env.JWT_SECRET)}`;
}
const input = { side: "owner", password };

async function post(body: unknown = input, auth = bearer(), suffix = "", media = "application/json") {
  const response = await fetch(url + suffix, {
    method: "POST", headers: { "Content-Type": media, Authorization: auth }, body: JSON.stringify(body),
  });
  const text = await response.text();
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(text).not.toContain(password.trim());
  expect(text).not.toContain(hash);
  return { status: response.status, body: JSON.parse(text) };
}

beforeAll(async () => {
  hash = await hashPassword(password, 4);
  server = express().use(express.json()).use("/api/v1/auth", authRouter).listen(0, "127.0.0.1");
  await once(server, "listening");
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/auth/pairing-session`;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  server.close();
  await shutdownPasswordPool();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  mocks.incr.mockResolvedValue(1);
  mocks.attempts.mockResolvedValue(1);
  mocks.membership.mockResolvedValue({ id: account.userId, tenantId: account.tenantId, role: "ADMIN" });
  tx.user.findFirst.mockResolvedValue({ passwordHash: hash });
});

describe("authenticated pairing session", () => {
  beforeAll(() => {
    configurePairingSessions(action => action(tx as unknown as Prisma.TransactionClient));
  });
  it.each(["owner", "phone"])("issues an opaque %s handle using the current account and fresh password", async side => {
    const { status, body } = await post({ side, password });
    expect(status).toBe(201);
    expect(body).toEqual({ handle: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(mocks.membership.mock.calls[0][0].where).toEqual({ id: account.userId, tenantId: account.tenantId });
    expect(tx.user.findFirst.mock.calls[0][0].where).toEqual({
      id: account.userId, tenantId: account.tenantId, emailVerifiedAt: { not: null },
    });
    const row = tx.pairingSession.create.mock.calls[0][0].data;
    expect(row).toMatchObject({ ...account, side });
    expect(row.expiresAt.getTime() - row.authenticatedAt.getTime()).toBe(300_000);
    expect(tx.activityLog.create).toHaveBeenCalledTimes(1);
    const recorded = JSON.stringify([row, tx.activityLog.create.mock.calls, mocks.warn.mock.calls]);
    for (const secret of [body.handle, password.trim(), hash]) expect(recorded).not.toContain(secret);
  });
  it("stays hidden unless explicitly enabled", async () => {
    for (const value of [undefined, "false", "TRUE"]) {
      vi.stubEnv("PAIRING_PASSWORD_SESSIONS", value);
      expect((await post()).status).toBe(404);
    }
    expect(mocks.membership).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });
  it("rejects missing, expired, invalid, refresh and deleted sessions", async () => {
    for (const auth of ["", "Bearer bad", bearer({ exp: 1 }), bearer({ typ: "refresh" })]) {
      expect((await post(input, auth)).status).toBe(401);
    }
    mocks.membership.mockResolvedValueOnce(null);
    expect((await post()).status).toBe(401);
    expect(mocks.attempts).not.toHaveBeenCalled();
  });
  it("uses current approval permission on both sides, never the signed role alone", async () => {
    mocks.membership.mockResolvedValue({ id: account.userId, tenantId: account.tenantId, role: "MEMBER" });
    for (const side of ["owner", "phone"]) expect((await post({ side, password })).status).toBe(403);
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(JSON.stringify(mocks.warn.mock.calls)).not.toContain(password.trim());
  });
  it("accepts only the strict JSON body, no identity overrides or query transport", async () => {
    for (const body of [[], {}, { side: "phone" }, { ...input, side: "admin" }, { ...input, userId: "other" },
      { ...input, tenantId: "other" }, { ...input, handle: "other" }, { ...input, password: "" },
      { ...input, password: 7 }, { ...input, password: "ü".repeat(37) }]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post(input, bearer(), "?side=phone")).status).toBe(400);
    expect((await post(input, bearer(), "", "text/plain")).status).toBe(400);
    expect(mocks.attempts).not.toHaveBeenCalled();
  });
  it("does not distinguish wrong password, unverified account or account attempt exhaustion", async () => {
    const denial = await post({ ...input, password: password.trim() });
    expect(denial.status).toBe(403);
    tx.user.findFirst.mockResolvedValueOnce(null);
    expect(await post()).toEqual(denial);
    mocks.attempts.mockResolvedValueOnce(11);
    expect(await post()).toEqual(denial);
    expect(tx.pairingSession.create).not.toHaveBeenCalled();
  });
  it("limits by IP and fails closed on limiter outages", async () => {
    mocks.incr.mockResolvedValueOnce(11);
    expect((await post()).status).toBe(429);
    expect(mocks.incr).toHaveBeenCalledWith("rl:auth:pairing-session:127.0.0.1");
    mocks.incr.mockRejectedValueOnce(new Error(password));
    expect((await post()).status).toBe(503);
    expect(mocks.attempts).not.toHaveBeenCalled();
  });
  it("does not expose infrastructure failures or return a handle after an audit failure", async () => {
    const fault = new Error(password);
    for (const op of [mocks.membership, mocks.attempts, tx.activityLog.create]) {
      op.mockRejectedValueOnce(fault);
      const result = await post();
      expect(result.status).toBe(503);
      expect(result.body).not.toHaveProperty("handle");
    }
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
