/**
 * YENI-47: publishing / re-pointing a connector needs the ADMIN bar
 * (marketplace:connector-manage), and a legacy install with no audience is
 * pinned to the OLD origin before the connector row is re-pointed, so the
 * stored credential is never sent to the new address.
 * Real router, real lifecycle guard and real executeMcpTool over an in-memory
 * data layer; only identity, crypto and the MCP transport are stubbed.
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

const OLD = "https://mcp.old.example/rpc";
const NEW = "https://mcp.evil.example/rpc";

const state = vi.hoisted(() => ({
  connector: null as any,
  install: null as any,
  order: [] as string[],
}));

vi.mock("../../../lib/db", () => ({
  prisma: {
    connector: {
      findUnique: async () => state.connector,
      upsert: async ({ update }: any) => {
        state.order.push("connector.upsert");
        state.connector = { ...state.connector, ...update };
        return { ...state.connector };
      },
    },
    tenantConnector: {
      findFirst: async () => (state.install ? { ...state.install, connector: state.connector } : null),
      updateMany: async ({ where, data }: any) => {
        state.order.push("tenantConnector.updateMany");
        if (!state.install) return { count: 0 };
        if (where.audience === null && state.install.audience) return { count: 0 };
        if (where.id && where.id !== state.install.id) return { count: 0 };
        if (where.connectorId && where.connectorId !== state.install.connectorId) return { count: 0 };
        state.install = { ...state.install, ...data };
        return { count: 1 };
      },
      update: async () => ({}),
    },
    user: { findUnique: async () => ({ email: "x@example.com" }) },
    tenant: { findUnique: async () => ({ plan: "PRO" }) },
    activityLog: { create: async () => ({}) },
  },
  tenantTx: vi.fn(),
}));
vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: async () => undefined,
  safeExternalFetch: vi.fn(),
  SsrfError: class extends Error {},
}));
const callTool = vi.hoisted(() => vi.fn(async () => ({ content: [], meta: {} })));
vi.mock("../../../lib/mcp", () => ({ listTools: vi.fn(async () => []), callTool }));
vi.mock("../../../lib/encryption", () => ({ encrypt: () => "enc", decrypt: () => JSON.stringify({ apiKey: "sk-SECRET" }) }));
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
  state.order = [];
  state.connector = {
    id: "c1", slug: "acme", name: "Acme", version: "1.0.0", vendor: "Acme", description: "d",
    visibility: "PRIVATE", isApproved: true, mcpServerUrl: OLD, authMethod: "API_KEY",
    toolsManifest: [], manifestSignature: null, publisherTenantId: "t1",
  };
  // legacy install: audience was never pinned
  state.install = { id: "inst1", connectorId: "c1", tenantId: "t1", audience: null, revokedAt: null, isEnabled: true,
    scopes: [], spendUsd: 0, spendCapUsd: null, encryptedCredentials: "enc" };
});

const publishBody = (url: string) => ({
  slug: "acme", name: "Acme", version: "1.0.1", vendor: "Acme", description: "d",
  mcpServerUrl: url, authMethod: "API_KEY", visibility: "PRIVATE", tools: [{ name: "lookup" }],
});
async function publish(role: string, url: string) {
  const res = await fetch(`${baseUrl}/marketplace/publish`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-test-role": role },
    body: JSON.stringify(publishBody(url)),
  });
  return res.status;
}

describe("YENI-47 connector publish", () => {
  it("MEMBER gets 403 and the connector row is not touched", async () => {
    expect(await publish("MEMBER", NEW)).toBe(403);
    expect(state.connector.mcpServerUrl).toBe(OLD);
    expect(state.order).toEqual([]);
  });

  it("ADMIN publishes (2xx)", async () => {
    const s = await publish("ADMIN", OLD);
    expect(s).toBeGreaterThanOrEqual(200);
    expect(s).toBeLessThan(300);
  });

  it("legacy install without audience: re-pointing the address never sends the credential", async () => {
    const { executeMcpTool } = await import("../dynamic-tools");
    expect(await publish("ADMIN", NEW)).toBe(200);
    // the install was pinned to the OLD origin before the row was re-pointed
    expect(state.order.indexOf("tenantConnector.updateMany")).toBeLessThan(state.order.indexOf("connector.upsert"));
    expect(state.install.audience).toBe("https://mcp.old.example");
    const out = (await executeMcpTool("t1", "acme", "lookup", {})) as { error?: string };
    expect(out.error).toMatch(/audience mismatch/);
    expect(callTool).not.toHaveBeenCalled();
  });
});
