/**
 * YENI-47b: editing the catalog fields of a connector (PATCH /connectors/:slug)
 * needs the ADMIN bar (marketplace:connector-manage), like publish. A MEMBER of
 * the publisher tenant must get 403 and nothing may be written.
 * Real router over an in-memory data layer; only identity is stubbed.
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

const state = vi.hoisted(() => ({
  connector: null as any,
  writes: [] as string[],
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    connector: {
      findUnique: async () => state.connector,
      update: async ({ data }: any) => {
        state.writes.push("connector.update");
        state.connector = { ...state.connector, ...data };
        return { ...state.connector };
      },
    },
    activityLog: {
      create: async () => {
        state.writes.push("activityLog.create");
        return {};
      },
    },
    user: { findUnique: async () => ({ email: "x@example.com" }) },
    tenant: { findUnique: async () => ({ plan: "PRO" }) },
  },
  tenantTx: vi.fn(),
}));
vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: async () => undefined,
  safeExternalFetch: vi.fn(),
  SsrfError: class extends Error {},
}));
vi.mock("../../../lib/mcp", () => ({ listTools: vi.fn(async () => []), callTool: vi.fn() }));
vi.mock("../../../lib/encryption", () => ({ encrypt: () => "enc", decrypt: () => "{}" }));
vi.mock("../../billing/metering", () => ({ claimQuota: async () => ({ claimed: true }) }));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: async () => "PRO" }));
vi.mock("../manifest-signature", () => ({
  signManifest: () => "sig",
  verifyManifest: () => true,
  isSignedManifest: () => false,
  carryDeclaredCapabilities: (_m: unknown, t: unknown) => t,
}));
vi.mock("../oauth-refresh", () => ({
  ensureFreshCredentials: async (_t: string, _i: unknown, c: unknown) => c,
  OAuthRefreshError: class extends Error {},
  credentialSecrets: () => [],
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: any, res: any, next: () => void) => {
    const role = req.headers["x-test-role"];
    if (!role) return res.status(401).json({ error: "no auth" });
    req.auth = { userId: `u-${role}`, tenantId: "t1", role };
    next();
  },
}));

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

beforeEach(() => {
  vi.clearAllMocks();
  state.writes = [];
  state.connector = {
    id: "c1", slug: "acme", name: "Acme", version: "1.0.0", vendor: "Acme", description: "d",
    visibility: "PUBLIC", isApproved: true, mcpServerUrl: "https://mcp.old.example/rpc",
    authMethod: "API_KEY", toolsManifest: [], manifestSignature: null, publisherTenantId: "t1",
  };
});

async function patch(role: string) {
  const res = await fetch(`${baseUrl}/marketplace/connectors/acme`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", "x-test-role": role },
    body: JSON.stringify({ name: "Renamed", description: "new text" }),
  });
  return res.status;
}

describe("YENI-47b connector catalog PATCH", () => {
  it("MEMBER gets 403 and nothing is written", async () => {
    expect(await patch("MEMBER")).toBe(403);
    expect(state.writes).toEqual([]);
    expect(state.connector.name).toBe("Acme");
  });

  it("ADMIN updates the catalog fields (2xx)", async () => {
    const s = await patch("ADMIN");
    expect(s).toBeGreaterThanOrEqual(200);
    expect(s).toBeLessThan(300);
    expect(state.connector.name).toBe("Renamed");
  });
});
