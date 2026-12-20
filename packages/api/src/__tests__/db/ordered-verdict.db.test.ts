/**
 * BRA-476 EK2-03 on a real database (and under the restricted runtime role when
 * TEST_RUNTIME_DATABASE_URL is set): the ordered-rules verdict is built from a
 * fresh issuer-bound restriction snapshot and the ONY-06 policy epoch in one
 * tenant transaction. Any change to the account's rule or an authority input
 * moves the revisions a client pinned, and no rule relaxes the issuer floor.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("EK2-03 ordered verdict", () => {
  it("binds the server epoch, follows rule and authority changes and never relaxes the floor", async () => {
    const { observeMcpTarget } = await import("../../modules/marketplace/tool-authority");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { readOrderedVerdict } = await import("../../modules/approval/ordered-verdict");
    const db = makeClient();
    const { tenantId, companyId } = await seedTenant(db, "ek203");
    const slug = randomUUID();
    const env = { ...process.env };
    try {
      await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
      const accountId = randomUUID();
      await db.user.create({ data: { id: accountId, tenantId, role: "ADMIN", email: accountId + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: accountId } });
      const toolName = "mcp_" + slug + "_read";
      const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [toolName] } });
      const connector = await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/",
      } });
      const install = await db.tenantConnector.create({ data: {
        tenantId, connectorId: connector.id, audience: "https://api.githubcopilot.com",
        encryptedCredentials: "synthetic-not-a-credential",
        scopes: ["read", "get_me"], cachedToolsManifest: [{ name: "read", description: "Read data" }],
      } });
      const target = { tenantId, accountId, companyId, agentId: agent.id, installationId: install.id, toolName };
      // The issuer's ledger entry and binding, written by the throwaway owner on
      // the observed source revision (the issuer path is covered by mcp-issuer.db).
      let serial = 0;
      let previous: string | null = null;
      const { tenantId: _t, accountId: _a, companyId: _c, ...rest } = target;
      const key = { tenantId, accountId, ...rest };
      const issue = (baseline: "deny" | "require-approval") => db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
        const sourceRevision = await observeMcpTarget(tx, target);
        const id = randomUUID();
        const expiresAt = new Date(Date.now() + 5 * 60_000);
        const grant = { operatorId: "operator.alpha", grantRef: "CHG-" + ++serial };
        const common = { sourceRevision, providerAccountRef: "f".repeat(64), baseline, restriction: "require-approval", expiresAt };
        const { recordedAt } = await tx.mcpBindingGrant.create({ data: {
          bindingId: id, previousId: previous, action: "issue", ...key, ...common, ...grant,
        }, select: { recordedAt: true } });
        const data = { id, ...common, grantedBy: grant.operatorId, grantRef: grant.grantRef, grantedAt: recordedAt };
        if (previous === null) await tx.mcpBinding.create({ data: { ...key, ...data } });
        else await tx.mcpBinding.updateMany({ where: { ...key, id: previous }, data });
        previous = id;
      });
      await issue("require-approval");

      const params = { companyId, agentId: agent.id, installationId: install.id, toolName };
      const read = () => runWithTenant(tenantId, () => readOrderedVerdict({ tenantId, userId: accountId }, params));

      // Flags OFF by default: nothing is read.
      delete process.env.ORDERED_RULES_READ;
      process.env.MCP_AUTHORITY_READ = "true";
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      process.env.ORDERED_RULES_READ = "true";
      delete process.env.MCP_AUTHORITY_READ;
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      process.env.MCP_AUTHORITY_READ = "true";

      const first = await read();
      expect(first).toEqual({ version: "ordered-verdict.v1", ...target,
        authorizationRevision: expect.stringMatching(/^[a-f0-9]{64}$/), policyRevision: expect.stringMatching(/^[1-9][0-9]*$/),
        effect: "require-approval" });
      expect(await read()).toEqual(first);

      // A rule cannot widen the floor: allow stays approval, and it moves both revisions.
      await db.mcpPreference.create({ data: { ...key, mode: "allow" } });
      const allowed = await read();
      expect(allowed.effect).toBe("require-approval");
      expect(allowed.authorizationRevision).not.toBe(first.authorizationRevision);
      expect(BigInt(allowed.policyRevision)).toBeGreaterThan(BigInt(first.policyRevision));

      // The stored deny rule wins, and its edit is a new policy version.
      await db.mcpPreference.updateMany({ where: key, data: { mode: "deny", revision: randomUUID() } });
      const denied = await read();
      expect(denied.effect).toBe("deny");
      expect(BigInt(denied.policyRevision)).toBeGreaterThan(BigInt(allowed.policyRevision));

      // The database refuses any other stored mode (the unit test covers the deny).
      await expect(db.mcpPreference.updateMany({ where: key, data: { mode: "bogus" } })).rejects.toThrow();
      await db.mcpPreference.deleteMany({ where: key });

      // An authority change (role) ends the binding: nothing is read until the
      // issuer binds again, and then both revisions have moved.
      const before = await read();
      await db.user.update({ where: { id: accountId }, data: { role: "OWNER" } });
      await expect(read()).rejects.toMatchObject({ statusCode: 404 });
      await issue("require-approval");
      const after = await read();
      expect(after.effect).toBe("require-approval");
      expect(after.authorizationRevision).not.toBe(before.authorizationRevision);
      expect(BigInt(after.policyRevision)).toBeGreaterThan(BigInt(before.policyRevision));

      // An issuer deny floor cannot be relaxed by an allow rule.
      await issue("deny");
      await db.mcpPreference.create({ data: { ...key, mode: "allow" } });
      expect((await read()).effect).toBe("deny");

      // Another tenant's actor sees nothing.
      const other = await seedTenant(db, "ek203b");
      try {
        await expect(runWithTenant(other.tenantId, () =>
          readOrderedVerdict({ tenantId: other.tenantId, userId: accountId }, params))).rejects.toMatchObject({ statusCode: 404 });
      } finally { await dropTenants(db, [other.tenantId]); }

      // Malformed query is refused before any read.
      await expect(runWithTenant(tenantId, () =>
        readOrderedVerdict({ tenantId, userId: accountId }, { ...params, toolName: "bad name" }))).rejects.toMatchObject({ statusCode: 404 });
    } finally {
      process.env = env;
      await db.connector.deleteMany({ where: { slug } });
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  }, 30000);
});
