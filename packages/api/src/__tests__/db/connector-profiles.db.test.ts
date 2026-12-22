import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const invoke = vi.hoisted(() => vi.fn(async () => ({ result: "synthetic" })));
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: invoke, listTools: async () => [{ name: "read", description: "Read" }] }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

bindEnvToTestDb();

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("Connector profiles", () => {
  it("keeps legacy and named credentials separate through revoke, removal and name reuse", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    const http = globalThis.fetch;
    const outbound = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", outbound);
    const { marketplaceRouter } = await import("../../modules/marketplace/marketplace.router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const db = makeClient();
    const app = express();
    app.use("/marketplace", express.json(), marketplaceRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const slug = randomUUID();
    try {
      await once(server, "listening");
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/marketplace";
      const { tenantId } = await seedTenant(db, "profiles");
      tenants.push(tenantId);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
      await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        authMethod: "API_KEY", mcpServerUrl: "https://demo.invalid/tools",
      } });
      const request = (action: string, body?: object) => http(url + (body ? (Object.hasOwn(body, "profile") ? "/profiles/" : "/connectors/") + slug + "/" + action : "/installed"), {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "ADMIN" }, key) },
      });
      const named = { profile: "work", credentials: { apiKey: "work-only" }, scopes: ["read"] };
      const legacy = await request("install", { credentials: { apiKey: "legacy-only" } });
      expect(legacy.status).toBe(200);
      const other = await request("install", named);
      expect(other.status).toBe(200);
      const selection = { profile: "work", accountRevision: "legacy", installationId: (await other.json()).id };
      expect((await request("install", named)).status).toBe(409);
      const list = await (await request("installed")).json();
      expect(list).toHaveLength(2);
      expect(list.map((row: { spendUsd: unknown }) => row.spendUsd)).toEqual(["0", "0"]);
      expect(JSON.stringify(list)).not.toMatch(/Credentials|work-only|legacy-only/);
      const previous = { profile: "default", installationId: (await legacy.json()).id, accountRevision: "legacy" };
      expect((await request("install", { credentials: { apiKey: "replacement" } })).status).toBe(200);
      expect((await request("revoke", previous)).status).toBe(404);
      await request("uninstall", previous);
      const { listConnectorToolsForTenant, parseConnectorToolName, executeMcpTool } = await import("../../modules/marketplace/dynamic-tools");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(tenantId, async () => {
      const tools = await listConnectorToolsForTenant(tenantId);
      const work = tools.find(t => t.name.startsWith("mcp_p_"))!;
      expect(parseConnectorToolName(work.name)?.installationId).toBe(selection.installationId);
      await work.handler({}, {} as never);
      expect(invoke.mock.calls.at(-1)).toContainEqual(named.credentials);
      expect((await request("revoke", { ...selection, installationId: previous.installationId })).status).toBe(404);
      expect((await request("refresh", selection)).status).toBe(200);
      expect((await request("revoke", selection)).status).toBe(200);
      await work.handler({}, {} as never);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect((await request("uninstall", selection)).status).toBe(200);
      expect((await request("install", named)).status).toBe(200);
      await work.handler({}, {} as never);
      expect(invoke).toHaveBeenCalledTimes(1);
      await executeMcpTool(tenantId, slug, "read", {});
      expect(invoke.mock.calls.at(-1)).toContainEqual({ apiKey: "replacement" });
      });
      expect(outbound).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await new Promise<void>(resolve => server.close(() => resolve()));
      redis.disconnect();
      await db.connector.deleteMany({ where: { slug } });
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
    }
  }, 30000);
});
