/**
 * BRA-243 — connector install / uninstall / revoke / refresh change which remote
 * tools run with the tenant's credentials and spend cap, so they need the
 * ADMIN bar (PRIVILEGED_ACTIONS["marketplace:connector-manage"]). Reads stay open.
 * Drives the REAL router through a real express app; only auth identity and the
 * data layer are stubbed. The bar is read from the matrix, not hard-coded.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../../config/env", () => ({
  env: { JWT_SECRET: "x".repeat(40), AUTH_COOKIE_MODE: false, NODE_ENV: "test" },
}));

const lifecycle = vi.hoisted(() => ({
  refreshInstall: vi.fn(async () => ({ toolCount: 3 })),
  revokeInstall: vi.fn(async () => ({ revokedAt: new Date("2026-01-01T00:00:00Z") })),
  uninstallInstall: vi.fn(async () => undefined),
}));
vi.mock("../connector-lifecycle", () => ({
  ...lifecycle,
  connectorAad: () => "test",
  audienceOf: () => "mcp.acme.example",
  toInstalledView: (x: unknown) => x,
}));

const upsert = vi.hoisted(() => vi.fn(async () => ({ id: "tc-1" })));
const findInstalled = vi.hoisted(() => vi.fn(async () => []));
vi.mock("../../../lib/db", () => ({
  prisma: {
    connector: {
      findUnique: async () => ({
        id: "c1", slug: "acme", version: "1.0.0", visibility: "UNLISTED", isApproved: true,
        mcpServerUrl: "https://mcp.acme.example/rpc", authMethod: "NONE", toolsManifest: [],
        manifestSignature: null, publisherTenantId: "pub",
      }),
      update: async () => ({}),
    },
    tenantConnector: { upsert, findMany: findInstalled },
    activityLog: { create: async () => ({}) },
  },
}));
vi.mock("../../../lib/mcp", () => ({ listTools: vi.fn(async () => []) }));
vi.mock("../../../lib/encryption", () => ({ encrypt: () => "enc", decrypt: () => "{}" }));
vi.mock("../../billing/metering", () => ({ claimQuota: vi.fn() }));
// Identity comes from a test header; the role gate under test is the real one.
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const role = req.headers["x-test-role"];
    if (!role) return res.status(401).json({ error: "no auth" });
    req.auth = { userId: `u-${role}`, tenantId: "t1", role };
    next();
  },
}));

import { PRIVILEGED_ACTIONS, ROLE_RANK } from "../../../lib/rbac";

let server: http.Server;
let baseUrl: string;

beforeAll(async () => {
  const { marketplaceRouter } = await import("../marketplace.router");
  const app = express();
  app.use(express.json());
  app.use("/marketplace", marketplaceRouter);
  app.use((err: any, _q: any, res: any, _n: any) =>
    res.status(err?.statusCode ?? err?.status ?? 500).json({ error: err?.message ?? "error" }));
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => (server?.listening ? server.close(() => r()) : r())));
beforeEach(() => vi.clearAllMocks());

async function call(method: string, path: string, role?: string) {
  const res = await fetch(`${baseUrl}/marketplace${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(role ? { "x-test-role": role } : {}) },
    body: method === "GET" ? undefined : "{}",
  });
  return res.status;
}

const MUTATIONS: [string, string][] = [
  ["install", "/connectors/acme/install"],
  ["uninstall", "/connectors/acme/uninstall"],
  ["revoke", "/connectors/acme/revoke"],
  ["refresh", "/connectors/acme/refresh"],
];
const sideEffects = () =>
  upsert.mock.calls.length + lifecycle.refreshInstall.mock.calls.length +
  lifecycle.revokeInstall.mock.calls.length + lifecycle.uninstallInstall.mock.calls.length;

describe("BRA-243 connector management needs the ADMIN bar", () => {
  it("the matrix declares the action at ADMIN or higher", () => {
    const bar = (PRIVILEGED_ACTIONS as Record<string, keyof typeof ROLE_RANK>)["marketplace:connector-manage"];
    expect(bar).toBeDefined();
    expect(ROLE_RANK[bar]).toBeGreaterThanOrEqual(ROLE_RANK.ADMIN);
  });

  it.each(MUTATIONS)("%s: MEMBER gets 403 and nothing runs", async (_n, path) => {
    expect(await call("POST", path, "MEMBER")).toBe(403);
    expect(sideEffects()).toBe(0);
  });

  it.each(MUTATIONS)("%s: ADMIN gets 2xx", async (_n, path) => {
    const status = await call("POST", path, "ADMIN");
    expect(status).toBeGreaterThanOrEqual(200);
    expect(status).toBeLessThan(300);
    expect(sideEffects()).toBe(1);
  });

  it.each(MUTATIONS)("%s: OWNER gets 2xx", async (_n, path) => {
    const status = await call("POST", path, "OWNER");
    expect(status).toBeGreaterThanOrEqual(200);
    expect(status).toBeLessThan(300);
  });

  it("an unknown role is refused (fail closed)", async () => {
    expect(await call("POST", "/connectors/acme/uninstall", "ROOT")).toBe(403);
    expect(sideEffects()).toBe(0);
  });

  it("the installed list stays open to a MEMBER", async () => {
    expect(await call("GET", "/installed", "MEMBER")).toBe(200);
  });
});
