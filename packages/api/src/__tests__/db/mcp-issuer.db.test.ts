import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
bindEnvToTestDb();

describe.skipIf(!hasTestDb)("isolated MCP issuer", () => {
  it("requires a separate principal, compares provider identity, rechecks the snapshot and fences renewal", async () => {
    const { manageBinding } = await import("../../scripts/mcp-issuer");
    const { encrypt } = await import("../../lib/encryption");
    const { redis } = await import("../../lib/redis");
    const db = makeClient();
    const { tenantId, companyId } = await seedTenant(db, "issuer");
    const slug = randomUUID();
    try {
      // The throwaway DB owner installs the same NOLOGIN grants as an operator.
      const [role] = await db.$queryRaw`SELECT NOT rolcanlogin AND NOT rolsuper AND NOT rolbypassrls AS safe FROM pg_roles WHERE rolname = 'aicos_mcp_issuer'` as { safe: boolean }[];
      if (role && !role.safe) throw new Error("Unexpected existing issuer login");
      {
        const setup = readFileSync(new URL("../../../../db/scripts/mcp-issuer-role.sql", import.meta.url), "utf8");
        await db.$transaction(async tx => {
          for (const sql of setup.replace(/--.*$/gm, "").split(";").map(s => s.trim())) {
            if (role && sql.startsWith("CREATE ROLE")) continue;
            if (sql && !["BEGIN", "COMMIT"].includes(sql)) await tx.$executeRawUnsafe(sql);
          }
        });
      }
      const accountId = randomUUID();
      await db.user.create({ data: { id: accountId, tenantId, role: "ADMIN", email: accountId + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: accountId } });
      const toolName = "mcp_" + slug + "_read";
      const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [toolName] } });
      const connector = await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/",
      } });
      const aad = tenantId + "|tenant_connector|" + connector.id;
      const cipher = (apiKey: string) => encrypt(JSON.stringify({ apiKey }), aad);
      const install = await db.tenantConnector.create({ data: {
        tenantId, connectorId: connector.id, encryptedCredentials: cipher("synthetic_only"), audience: "https://api.githubcopilot.com",
        scopes: ["read", "get_me"], cachedToolsManifest: [{ name: "read", description: "Read data" }],
      } });
      const target = { tenantId, accountId, companyId, agentId: agent.id, installationId: install.id, toolName };
      const transaction = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => db.$transaction(async tx => {
        await tx.$executeRaw`SET LOCAL SESSION AUTHORIZATION aicos_mcp_issuer`;
        return fn(tx);
      }, { isolationLevel: "RepeatableRead" });
      const run = (input: unknown) => manageBinding(transaction, input);
      const inspect = { action: "inspect", target };
      await expect(manageBinding(fn => db.$transaction(fn), inspect)).rejects.toThrow("issuer refused");
      await expect(transaction(tx => tx.user.updateMany({ data: { role: "ADMIN" }, where: { id: accountId } }))).rejects.toThrow();
      let serial = 0;
      const issue = async () => {
        const { prior: _prior, ...seen } = await run(inspect);
        return { ...seen, action: "issue", target, githubId: 42, baseline: "require-approval",
          restriction: "require-approval", operator: "operator.alpha", grantRef: "CHG-" + ++serial };
      };
      expect((await run(inspect)).prior).toBeNull();
      const initial = await issue();
      for (const bad of [{ operator: "Op" }, { operator: undefined }, { grantRef: "x" }, { grantRef: undefined }, { grantRef: "a b c" }]) {
        await expect(run({ ...initial, ...bad })).rejects.toThrow();
      }
      await expect(run({ ...initial, role: "other" })).rejects.toThrow();
      expect(send).not.toHaveBeenCalled();
      let during = async () => {};
      send.mockImplementation(async (_, init) => {
        if (!init.body) return Response.json({ id: 42 });
        await during();
        return Response.json({ jsonrpc: "2.0", id: JSON.parse(init.body).id,
          result: { content: [{ type: "text", text: '{"id":42}' }] } });
      });
      await expect(run({ ...initial, githubId: 43 })).rejects.toThrow();
      const first = await run(initial);
      expect(await db.mcpBinding.findFirst({ where: { tenantId } })).toMatchObject({
        id: first.id, grantedBy: "operator.alpha", grantRef: "CHG-1", grantedAt: expect.any(Date),
      });
      expect((await run(inspect)).prior).toMatchObject({ grantedBy: "operator.alpha", grantRef: "CHG-1" });
      await expect(run(initial)).rejects.toThrow();
      const renewal = await issue();
      // A renewal cannot recycle the approval record of the grant it replaces.
      await expect(run({ ...renewal, grantRef: "CHG-1" })).rejects.toThrow();
      const second = await run(renewal);
      expect(second.id).not.toBe(first.id);
      const pending = await issue();
      during = async () => { await run({ action: "revoke", tenantId, bindingId: second.id }); };
      await expect(run(pending)).rejects.toThrow();
      expect(await db.mcpBinding.findFirst({ where: { tenantId } })).toMatchObject({ baseline: "deny", expiresAt: new Date(0) });
      during = async () => { await db.agent.update({ where: { id: agent.id }, data: { role: "other" } }); };
      await expect(run(await issue())).rejects.toThrow();
      during = async () => { await db.tenantConnector.update({ where: { id: install.id }, data: { encryptedCredentials: cipher("changed") } }); };
      await expect(run(await issue())).rejects.toThrow();
      expect(await db.mcpBinding.count({ where: { tenantId, expiresAt: { gt: new Date() } } })).toBe(0);
    } finally {
      redis.disconnect();
      await db.connector.deleteMany({ where: { slug } });
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 30000);
});
