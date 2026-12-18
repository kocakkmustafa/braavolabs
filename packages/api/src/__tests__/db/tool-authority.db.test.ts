import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("MCP restriction snapshot", () => {
  it("requires a current independently pinned account, exact assignment and live installation", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    const http = globalThis.fetch;
    const outbound = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", outbound);
    const { marketplaceRouter } = await import("../../modules/marketplace/marketplace.router");
    const { observeMcpTarget } = await import("../../modules/marketplace/tool-authority");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma, tenantTx } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const db = makeClient();
    const app = express();
    app.use("/marketplace", marketplaceRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const slug = randomUUID();
    try {
      await once(server, "listening");
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/marketplace/tool-authority?";
      const { tenantId, companyId } = await seedTenant(db, "authority");
      tenants.push(tenantId);
      const foreign = await seedTenant(db, "other");
      tenants.push(foreign.tenantId);
      const accountId = randomUUID();
      const peer = randomUUID();
      for (const userId of [accountId, peer]) {
        await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
        await db.companyMember.create({ data: { tenantId, companyId, userId } });
      }
      const toolName = "mcp_" + slug + "_read";
      const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [toolName] } });
      const connector = await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        authMethod: "API_KEY", mcpServerUrl: "https://demo.invalid/tools",
      } });
      const install = await db.tenantConnector.create({ data: {
        tenantId, connectorId: connector.id, encryptedCredentials: "opaque-test-only", audience: "https://demo.invalid",
        scopes: ["read"], cachedToolsManifest: [{ name: "read", description: "Read data" }],
      } });
      const params = { companyId, agentId: agent.id, installationId: install.id, toolName };
      const target = { tenantId, accountId, ...params };
      const get = (extra = {}, userId: string = accountId) => http(url + new URLSearchParams({ ...params, ...extra }), {
        headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "OWNER" }, key) },
      });
      vi.stubEnv("MCP_AUTHORITY_READ", "false");
      expect((await get()).status).toBe(404);
      vi.stubEnv("MCP_AUTHORITY_READ", "true");
      expect((await http(url)).status).toBe(401);
      expect((await get()).status).toBe(404);
      expect((await get({ accountId })).status).toBe(400);
      const observe = () => db.$transaction(tx => observeMcpTarget(tx, target), { isolationLevel: "RepeatableRead" });
      const data = {
        tenantId, accountId, agentId: agent.id, installationId: install.id, toolName,
        providerAccountRef: "a".repeat(64), sourceRevision: await observe(),
        baseline: "require-approval", restriction: "require-approval", expiresAt: new Date(Date.now() + 60000),
      };
      if (hasRuntimeRoleDb) {
        await expect(runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBinding.create({ data })))).rejects.toThrow();
      }
      const binding = await db.mcpBinding.create({ data });
      const where = { id: binding.id };
      const snapshot = async () => {
        const response = await get();
        expect(response.status).toBe(200);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        return await response.json() as { authorizationRevision: string; effective: string };
      };
      const first = await snapshot();
      expect(first).toEqual({
        version: "mcp-authority.v1", ...target, baseline: "require-approval", effective: "require-approval",
        authorizationRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
      });
      expect(await snapshot()).toEqual(first);
      expect((await get({}, peer)).status).toBe(404);
      for (const change of [{ companyId: foreign.companyId }, { agentId: peer }, { installationId: peer }, { toolName: toolName + "2" }]) {
        expect((await get(change)).status).toBe(404);
      }
      await db.mcpBinding.update({ where, data: { baseline: "deny" } });
      expect((await snapshot()).effective).toBe("deny");
      await db.mcpBinding.update({ where, data: { baseline: "require-approval", restriction: "deny" } });
      expect((await snapshot()).effective).toBe("deny");
      await db.mcpBinding.update({ where, data: { restriction: "require-approval", providerAccountRef: "b".repeat(64) } });
      expect((await snapshot()).authorizationRevision).not.toBe(first.authorizationRevision);
      await db.mcpBinding.update({ where, data: { expiresAt: new Date(0) } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { expiresAt: data.expiresAt } });
      const installation = { id: install.id };
      const update = (change: Parameters<typeof db.tenantConnector.update>[0]["data"]) =>
        db.tenantConnector.update({ where: installation, data: change });
      for (const [bad, good] of [
        [{ isEnabled: false }, { isEnabled: true }],
        [{ scopes: ["write"] }, { scopes: ["read"] }],
        [{ revokedAt: new Date() }, { revokedAt: null }],
        [{ audience: null }, { audience: "https://demo.invalid" }],
        [{ cachedToolsManifest: [{ name: "read" }, { name: "read" }] }, { cachedToolsManifest: [{ name: "read" }] }],
      ] satisfies Array<[Parameters<typeof update>[0], Parameters<typeof update>[0]]>) {
        await update(bad);
        await expect(observe()).rejects.toThrow("Tool authority unavailable");
        await update(good);
        expect((await get()).status).toBe(404);
        await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
        expect((await snapshot()).authorizationRevision).not.toBe(first.authorizationRevision);
      }
      await db.tenant.update({ where: { id: tenantId }, data: { plan: "TEAM" } });
      await db.tenant.update({ where: { id: tenantId }, data: { plan: "INDIVIDUAL" } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await snapshot();
      const event = await db.entitlementEvent.create({ data: {
        tenantId, streamId: randomUUID(), source: "stripe", sourceEventId: randomUUID(),
        sourceTimestamp: new Date(), type: "purchase", planTier: "INDIVIDUAL",
        expiresAt: new Date(Date.now() + 60000),
      } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await snapshot();
      await db.entitlementEvent.update({ where: { id: event.id }, data: { planTier: "TEAM" } });
      await db.entitlementEvent.update({ where: { id: event.id }, data: { planTier: "INDIVIDUAL" } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await snapshot();
      await update({ encryptedCredentials: "rotated" });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await db.connector.update({ where: { slug }, data: { mcpServerUrl: "https://demo.invalid/new" } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await db.agent.update({ where: { id: agent.id }, data: { role: "other" } });
      expect((await get()).status).toBe(404);
      await db.mcpBinding.update({ where, data: { sourceRevision: await observe() } });
      await db.companyMember.deleteMany({ where: { tenantId, companyId, userId: accountId } });
      expect((await get()).status).toBe(404);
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
