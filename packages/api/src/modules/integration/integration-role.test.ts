/**
 * YENI-48: saving or deleting a company integration credential needs the ADMIN
 * bar (PRIVILEGED_ACTIONS["integration:credentials-manage"]). Real router and
 * real role gate in an express app; only identity and the data layer are stubbed.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../config/env", () => ({
  env: { JWT_SECRET: "x".repeat(40), AUTH_COOKIE_MODE: false, NODE_ENV: "test" },
}));

const upsert = vi.hoisted(() => vi.fn(async () => ({ id: "i1", provider: "slack", status: "PENDING", label: "l", createdAt: new Date() })));
const deleteMany = vi.hoisted(() => vi.fn(async () => ({ count: 1 })));
vi.mock("../../lib/db", () => ({
  prisma: {
    company: { findFirst: async () => ({ id: "c1" }) },
    integration: { upsert, deleteMany, findMany: async () => [] },
    activityLog: { create: async () => ({}) },
  },
}));
vi.mock("../../lib/encryption", () => ({ encryptForTenant: () => "enc", decryptForTenant: () => "{}" }));
vi.mock("../../lib/ssrf", () => ({ assertSafeExternalUrl: async () => undefined }));
vi.mock("../../middleware/auth", () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const role = req.headers["x-test-role"];
    if (!role) return res.status(401).json({ error: "no auth" });
    req.auth = { userId: `u-${role}`, tenantId: "t1", role };
    next();
  },
}));

import { PRIVILEGED_ACTIONS, ROLE_RANK } from "../../lib/rbac";
import { PROVIDER_INFO } from "./checker";

let server: http.Server;
let baseUrl: string;
const provider = Object.keys(PROVIDER_INFO)[0]!;

beforeAll(async () => {
  const { integrationRouter } = await import("./router");
  const app = express();
  app.use(express.json());
  app.use("/integrations", integrationRouter);
  app.use((err: any, _q: any, res: any, _n: any) =>
    res.status(err?.statusCode ?? err?.status ?? 500).json({ error: err?.message ?? "error" }));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server?.listening ? server.close(() => r()) : r())));
beforeEach(() => vi.clearAllMocks());

async function call(method: string, path: string, role: string, body?: unknown) {
  const res = await fetch(`${baseUrl}/integrations${path}`, {
    method,
    headers: { "Content-Type": "application/json", "x-test-role": role },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return res.status;
}
const save = (role: string) => call("POST", "/c1", role, { provider, credentials: { token: "t" } });
const del = (role: string) => call("DELETE", `/c1/${provider}`, role);
const effects = () => upsert.mock.calls.length + deleteMany.mock.calls.length;

describe("YENI-48 integration credential writes need the ADMIN bar", () => {
  it("the matrix declares the action at ADMIN or higher", () => {
    const bar = (PRIVILEGED_ACTIONS as Record<string, keyof typeof ROLE_RANK>)["integration:credentials-manage"];
    expect(bar).toBeDefined();
    expect(ROLE_RANK[bar]).toBeGreaterThanOrEqual(ROLE_RANK.ADMIN);
  });
  it("save: MEMBER gets 403 and nothing is written", async () => {
    expect(await save("MEMBER")).toBe(403);
    expect(effects()).toBe(0);
  });
  it("delete: MEMBER gets 403 and nothing is deleted", async () => {
    expect(await del("MEMBER")).toBe(403);
    expect(effects()).toBe(0);
  });
  it("save: ADMIN gets 2xx", async () => {
    const s = await save("ADMIN");
    expect(s).toBeGreaterThanOrEqual(200);
    expect(s).toBeLessThan(300);
    expect(upsert).toHaveBeenCalledTimes(1);
  });
  it("delete: ADMIN gets 2xx", async () => {
    const s = await del("ADMIN");
    expect(s).toBeGreaterThanOrEqual(200);
    expect(s).toBeLessThan(300);
    expect(deleteMany).toHaveBeenCalledTimes(1);
  });
});
