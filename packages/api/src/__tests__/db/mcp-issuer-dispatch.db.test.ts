/**
 * ONY-14: the real issuer (scripts/mcp-issuer.ts, as its own database principal) chained into the authority read and a
 * dispatch, on real PostgreSQL with MCP_AUTHORITY_READ and MCP_RUN_AUTHORITY on. No binding, ledger entry or provider
 * check is a fixture; only the provider itself is synthetic, at the outbound transport.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, decider } from "./db-harness";
import { installIssuerRole, issuerTransaction } from "./mcp-issuer-role";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: send }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

bindEnvToTestDb();

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("MCP issuer to dispatch", () => {
  it("dispatches once under an issued grant, and nothing after the issuer revokes it", async () => {
    const key = randomUUID();
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    for (const flag of ["MCP_AUTHORITY_READ", "MCP_RUN_AUTHORITY", "EXACT_ACTION_APPROVAL"]) vi.stubEnv(flag, "true");
    const http = globalThis.fetch;
    const outbound = vi.fn(async () => { throw new Error("No provider traffic"); });
    vi.stubGlobal("fetch", outbound);

    // The synthetic provider: who the key belongs to, and the calls that reached the tool.
    const provider = { account: 42, calls: [] as unknown[] };
    send.mockImplementation(async (_url: string, init: { body?: string }) => {
      if (!init.body) return Response.json({ id: provider.account });
      const { id, params } = JSON.parse(init.body);
      if (params.name !== "get_me") provider.calls.push(params);
      return Response.json({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: JSON.stringify({ id: provider.account }) }] } });
    });

    const { manageBinding } = await import("../../scripts/mcp-issuer");
    const { marketplaceRouter } = await import("../../modules/marketplace/marketplace.router");
    const { bindRunTools, boundRunTool, recheckRunTool } = await import("../../modules/marketplace/tool-authority");
    const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
    const { markManualMcpStart } = await import("../../modules/marketplace/run-actor");
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { errorHandler } = await import("../../middleware/error");
    const { encrypt } = await import("../../lib/encryption");
    const { redis } = await import("../../lib/redis");
    const { prisma, tenantTx } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const db = makeClient();
    const server = express().use("/marketplace", express.json(), marketplaceRouter, errorHandler).listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const slug = randomUUID();
    try {
      await once(server, "listening");
      await installIssuerRole(db);
      const { tenantId, companyId, pipelineId } = await seedTenant(db, "issuer-chain");
      tenants.push(tenantId);
      await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
      const accountId = randomUUID();
      await db.user.create({ data: { id: accountId, tenantId, role: "ADMIN", email: accountId + "@example.invalid" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: accountId, role: "OWNER" } });
      const toolName = "mcp_" + slug + "_read";
      const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [toolName] } });
      const connector = await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/",
      } });
      const install = await db.tenantConnector.create({ data: {
        tenantId, connectorId: connector.id, audience: "https://api.githubcopilot.com", scopes: ["read", "get_me"],
        encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic_only" }), tenantId + "|tenant_connector|" + connector.id),
        cachedToolsManifest: [{ name: "read", description: "Read data" }],
      } });

      const params = { companyId, agentId: agent.id, installationId: install.id, toolName };
      const target = { tenantId, accountId, ...params };
      const issuer = (input: unknown) => manageBinding(issuerTransaction(db), input);
      const issue = async (grantRef: string) => {
        const { prior: _prior, ...seen } = await issuer({ action: "inspect", target }) as Record<string, unknown>;
        return await issuer({ ...seen, action: "issue", target, githubId: 42, baseline: "require-approval",
          restriction: "require-approval", operator: "operator.alpha", grantRef }) as { id: string };
      };
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/marketplace/tool-authority?" + new URLSearchParams(params);
      const read = () => http(url, { headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId: accountId, role: "OWNER" }, key) } });

      const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(tenantId, fn);
      const run = await inTenant(() => tenantTx(async tx => {
        await markManualMcpStart(tx, accountId);
        return tx.run.create({ data: { tenantId, pipelineId, workspaceId: companyId, ownerUserId: accountId, status: "PENDING" } });
      }));
      const running = () => db.run.update({ where: { id: run.id, tenantId }, data: { status: "RUNNING" } });
      await running();
      const startedAt = new Date();
      const step = await db.runStep.create({ data: {
        startedAt, runId: run.id, agentId: agent.id, status: "RUNNING", name: "Read", stepIndex: 0, reasoning: "synthetic",
      } });
      const scope = { tenantId, companyId, claimMs: startedAt.getTime(), runId: run.id, runStepId: step.id };
      const listed = await inTenant(() => listConnectorToolsForTenant(tenantId));
      const bind = () => inTenant(() => bindRunTools(scope, agent.id, listed));
      type Tool = (typeof listed)[number];
      const call = (tool: Tool, q: string, approvalId?: string) => inTenant(() => executeTool(toolName, { q }, {
        ...scope, extraTools: new Map([[toolName, tool]]), sequential: true,
        ...(approvalId ? { replayApproved: true, replayApprovalId: approvalId } : {}),
      }));
      /** Asks for the call and approves it; the tool has not run yet. */
      const approved = async (tool: Tool, q: string) => {
        const before = provider.calls.length;
        const ask = await call(tool, q);
        expect(ask).toMatchObject({ status: "PENDING_APPROVAL" });
        expect(provider.calls).toHaveLength(before);
        await db.approval.update({ where: { id: ask.approvalId!, run: { tenantId } }, data: { status: "APPROVED", decidedBy: await decider(db, { tenantId, companyId }), decidedAt: new Date() } });
        await running();
        return ask.approvalId!;
      };
      const refused = { status: "FAILED", replayRefused: true };

      // No grant: nothing to read, no tool in the run, and the listed tool itself does not dispatch.
      expect(listed.map(tool => tool.name)).toEqual([toolName]);
      expect((await read()).status).toBe(404);
      expect(await bind()).toEqual([]);

      const grant = await issue("CHG-1");
      const response = await read();
      expect(response.status).toBe(200);
      const authority = await response.json() as { authorizationRevision: string };
      expect(authority).toMatchObject({ ...target, baseline: "require-approval", effective: "require-approval" });
      const [tool] = await bind();
      const pin = boundRunTool(tool)!;
      expect(pin).toMatchObject({ authorizationRevision: authority.authorizationRevision, grant: { operator: "operator.alpha", grantRef: "CHG-1" } });

      const first = await approved(tool, "one");
      const attempts = await Promise.all([call(tool, "one", first), call(tool, "one", first)]);
      expect(attempts.map(attempt => attempt.status).sort()).toEqual(["COMPLETED", "FAILED"]);
      expect(await call(tool, "one", first)).toMatchObject({ status: "FAILED" });
      expect(provider.calls).toEqual([{ name: "read", arguments: { q: "one" } }]);

      // The key now answers for another account than the one the issuer proved.
      const swapped = await approved(tool, "swapped");
      provider.account = 43;
      expect((await call(tool, "swapped", swapped)).status).toBe("FAILED");
      provider.account = 42;
      expect(provider.calls).toHaveLength(1);

      // Approved but not spent when the issuer revokes: the approval is worth nothing any more.
      const unspent = await approved(tool, "two");
      await issuer({ action: "revoke", tenantId, bindingId: grant.id, operator: "operator.alpha", grantRef: "REV-1" });
      expect((await read()).status).toBe(404);
      expect(await bind()).toEqual([]);
      await expect(inTenant(() => recheckRunTool(pin))).rejects.toThrow();
      expect(await call(tool, "two", unspent)).toMatchObject(refused);
      expect(provider.calls).toHaveLength(1);

      // A new grant opens new work only: neither the old tool nor the old approval comes back with it.
      await issue("CHG-2");
      expect((await read()).status).toBe(200);
      const [renewed] = await bind();
      expect(await call(tool, "two", unspent)).toMatchObject(refused);
      expect(await call(renewed, "two", unspent)).toMatchObject(refused);
      expect(provider.calls).toHaveLength(1);
      expect((await call(renewed, "three", await approved(renewed, "three"))).status).toBe("COMPLETED");
      expect(provider.calls).toEqual([{ name: "read", arguments: { q: "one" } }, { name: "read", arguments: { q: "three" } }]);

      expect((await db.mcpBindingGrant.findMany({ where: { tenantId }, orderBy: { recordedAt: "asc" } })).map(row => [row.action, row.grantRef]))
        .toEqual([["issue", "CHG-1"], ["revoke", "REV-1"], ["issue", "CHG-2"]]);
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
  }, 120000);
});
