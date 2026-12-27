import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant, decider } from "./db-harness";

const provider = vi.hoisted(() => vi.fn(async () => "a".repeat(64)));
vi.mock("../../modules/marketplace/github-subject", async original => ({
  ...await original<typeof import("../../modules/marketplace/github-subject")>(), githubSubject: provider,
}));
const invoke = vi.hoisted(() => vi.fn(async () => ({ result: "synthetic" })));
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: invoke }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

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
    app.use("/marketplace", express.json(), marketplaceRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    const tenants: string[] = [];
    const slug = randomUUID();
    try {
      await once(server, "listening");
      const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/marketplace/tool-authority?";
      const { tenantId, companyId, pipelineId } = await seedTenant(db, "authority");
      tenants.push(tenantId);
      const foreign = await seedTenant(db, "other");
      tenants.push(foreign.tenantId);
      const accountId = randomUUID();
      const peer = randomUUID();
      for (const userId of [accountId, peer]) {
        await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
        // ENT-01: only the account is an OWNER member (organization authority).
        await db.companyMember.create({ data: { tenantId, companyId, userId, role: userId === accountId ? "OWNER" : "MEMBER" } });
      }
      const toolName = "mcp_" + slug + "_read";
      const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "test", tools: [toolName] } });
      const connector = await db.connector.create({ data: {
        slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
        // BRA-504: a guarded dispatch needs a server-owned egress rule. No request leaves (callTool is mocked).
        authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/",
      } });
      const { encrypt } = await import("../../lib/encryption");
      const install = await db.tenantConnector.create({ data: {
        tenantId, connectorId: connector.id, encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-only" }), tenantId + "|tenant_connector|" + connector.id), audience: "https://api.githubcopilot.com",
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
        grantedBy: "operator.alpha", grantRef: "CHG-100", grantedAt: new Date(),
      };
      if (hasRuntimeRoleDb) {
        await expect(runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBinding.create({ data })))).rejects.toThrow();
      }
      const binding = await db.mcpBinding.create({ data });
      const where = { id: binding.id };
      // Owner-side fixtures stand in for the isolated issuer: a designated
      // operator and the ledger entry recorded with the binding.
      const operators = ["operator.alpha", "operator.beta"].map(id => ({ tenantId, id, provisionedBy: "dba.one" }));
      await db.mcpIssuerOperator.createMany({ data: operators });
      const entry = {
        tenantId, bindingId: binding.id, action: "issue", accountId, agentId: agent.id, installationId: install.id, toolName,
        sourceRevision: data.sourceRevision, providerAccountRef: data.providerAccountRef, baseline: data.baseline,
        restriction: data.restriction, operatorId: data.grantedBy, grantRef: data.grantRef,
        recordedAt: data.grantedAt, expiresAt: data.expiresAt,
      };
      const ledger = await db.mcpBindingGrant.create({ data: entry });
      // Owner-side stand-in for a reissue: binding and its ledger entry change together.
      type Change = Parameters<typeof db.mcpBinding.update>[0]["data"];
      const mirrored = ["sourceRevision", "providerAccountRef", "baseline", "restriction"] as const;
      const rebind = async (change: Change) => {
        await db.mcpBinding.update({ where, data: change });
        const copy = Object.fromEntries(mirrored.filter(k => k in change).map(k => [k, change[k]]));
        if (Object.keys(copy).length) await db.mcpBindingGrant.updateMany({ where: { tenantId, bindingId: where.id }, data: copy });
      };
      if (hasRuntimeRoleDb) {
        await expect(runWithTenant(tenantId, () => tenantTx(tx => tx.mcpIssuerOperator.create({
          data: { tenantId, id: "operator.self", provisionedBy: "operator.self" } })))).rejects.toThrow();
        await expect(runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBindingGrant.create({
          data: { ...entry, bindingId: randomUUID(), grantRef: "CHG-SELF" } })))).rejects.toThrow();
        expect(await runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBindingGrant.updateMany({
          where: { id: ledger.id }, data: { operatorId: "operator.beta" } })))).toEqual({ count: 0 });
        expect(await runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBindingGrant.deleteMany({ where: { id: ledger.id } })))).toEqual({ count: 0 });
        expect(await runWithTenant(tenantId, () => tenantTx(tx => tx.mcpIssuerOperator.updateMany({
          where: { tenantId }, data: { revokedAt: new Date() } })))).toEqual({ count: 0 });
      }
      if (hasRuntimeRoleDb) {
        expect(await runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBinding.updateMany({
          where, data: { baseline: "deny" },
        })))).toEqual({ count: 0 });
        expect(await runWithTenant(tenantId, () => tenantTx(tx => tx.mcpBinding.deleteMany({ where })))).toEqual({ count: 0 });
      }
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
      const { bindRunTools, boundRunTool, recheckRunTool } = await import("../../modules/marketplace/tool-authority");
      const { executeMcpTool, listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
      const { executeTool } = await import("../../modules/agent/tool-executor");
      const { markManualMcpStart } = await import("../../modules/marketplace/run-actor");
      const manual = { tenantId, pipelineId, workspaceId: companyId, ownerUserId: accountId, status: "PENDING" as const };
      const run = await inScopeStart();
      async function inScopeStart() {
        return runWithTenant(tenantId, () => tenantTx(async tx => {
          await markManualMcpStart(tx, accountId);
          return tx.run.create({ data: manual });
        }));
      }
      const legacy = await db.run.create({ data: manual });
      await expect(db.$transaction(async tx => {
        await tx.run.update({ where: { id: legacy.id }, data: { ownerUserId: peer } });
        await tx.mcpRunActor.create({ data: { runId: legacy.id, tenantId, userId: peer } });
      })).rejects.toThrow();
      await expect(db.mcpRunActor.delete({ where: { runId: run.id } })).rejects.toThrow();
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
      const startedAt = new Date();
      const step = await db.runStep.create({ data: {
        startedAt, runId: run.id, agentId: agent.id, status: "RUNNING", name: "Read", stepIndex: 0, reasoning: "synthetic",
      } });
      const scope = { tenantId, companyId, claimMs: startedAt.getTime(), runId: run.id, runStepId: step.id };
      const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(tenantId, fn);
      const tools = await inTenant(() => listConnectorToolsForTenant(tenantId));
      const resolve = (actor: string = agent.id) => inTenant(() => bindRunTools(scope, actor, tools));
      vi.stubEnv("MCP_RUN_AUTHORITY", "false");
      expect(await resolve()).toEqual([]);
      vi.stubEnv("MCP_RUN_AUTHORITY", "true");
      expect(await resolve(peer)).toEqual([]);
      const [bound] = await resolve();
      const pin = boundRunTool(bound)!;
      expect(pin).toMatchObject({ ...scope, agentId: agent.id, installationId: install.id, authorizationRevision: first.authorizationRevision });
      expect(boundRunTool({ ...bound })).toBeUndefined();
      await expect(bound.handler({})).rejects.toThrow();
      await expect(inTenant(() => executeMcpTool(tenantId, slug, "read", {}))).rejects.toThrow();
      await expect(inTenant(() => executeMcpTool(tenantId, slug, "read", {}, { ...pin }))).rejects.toThrow();
      await expect(inTenant(() => recheckRunTool(pin))).resolves.toBeUndefined();
      const scopedCall = (tool: typeof bound) => inTenant(() => executeTool(toolName, {}, {
        ...scope, extraTools: new Map([[toolName, tool]]), sequential: true, replayApproved: true, replayApprovalId: "not-a-grant",
      }));
      expect(await scopedCall(tools[0])).toMatchObject({ status: "FAILED", replayRefused: true });
      await expect(db.mcpRunActor.update({ where: { runId: run.id }, data: { userId: peer } })).rejects.toThrow();
      await expect(inTenant(() => executeMcpTool(tenantId, slug, "read", {}, pin))).rejects.toThrow();
      await db.runStep.update({ where: { id: step.id }, data: { startedAt: new Date(scope.claimMs + 1000) } });
      await expect(inTenant(() => recheckRunTool(pin))).rejects.toThrow();
      expect(await resolve()).toEqual([]);
      await db.runStep.update({ where: { id: step.id }, data: { startedAt } });
      await db.run.update({ where: { id: run.id }, data: { ownerUserId: peer } });
      expect(await resolve()).toEqual([]);
      expect(await scopedCall(bound)).toMatchObject({ status: "FAILED", replayRefused: true });
      await db.run.update({ where: { id: run.id }, data: { ownerUserId: accountId } });
      await db.runStep.update({ where: { id: step.id }, data: { status: "COMPLETED" } });
      expect(await resolve()).toEqual([]);
      await db.runStep.update({ where: { id: step.id }, data: { status: "RUNNING" } });
      vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
      const governed = { ...scope, extraTools: new Map([[toolName, bound]]), sequential: true as const };
      const ask = await inTenant(() => executeTool(toolName, { q: "one" }, governed));
      expect(ask).toMatchObject({ status: "PENDING_APPROVAL" });
      expect(invoke).not.toHaveBeenCalled();
      await db.approval.update({ where: { id: ask.approvalId! }, data: { status: "APPROVED", decidedBy: await decider(db, { tenantId, companyId }), decidedAt: new Date() } });
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
      const replay = (q: string) => inTenant(() => executeTool(toolName, { q }, {
        ...governed, replayApproved: true, replayApprovalId: ask.approvalId,
      }));
      expect(await replay("changed")).toMatchObject({ status: "FAILED", replayRefused: true });
      const { verifyDispatchSubject } = await import("../../modules/marketplace/tool-authority");
      provider.mockResolvedValueOnce("b".repeat(64));
      await expect(inTenant(() => verifyDispatchSubject(pin, { ...install, connector }, {}))).rejects.toThrow();
      const attempts = await Promise.all([replay("one"), replay("one")]);
      expect(attempts.map(a => a.status).sort()).toEqual(["COMPLETED", "FAILED"]);
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(provider).toHaveBeenLastCalledWith(expect.objectContaining({ id: install.id }), { apiKey: "synthetic-only" });
      expect(invoke).toHaveBeenCalledWith(connector.mcpServerUrl, "API_KEY", expect.anything(), "read", { q: "one" }, true);

      // ENT-08: exercise the actual run permit, grant consumption and checkpoint reader.
      const { runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls");
      const { approvalPauseText } = await import("../../modules/agent/approval-pause");
      const { missingSession } = await import("../../lib/mcp-recovery");
      const { AppError } = await import("../../middleware/error");
      const next = await inTenant(() => executeTool(toolName, { q: "two" }, governed));
      expect(next.status).toBe("PENDING_APPROVAL");
      const approvalId = next.approvalId!;
      await db.approval.update({ where: { id: approvalId }, data: { status: "APPROVED", decidedBy: await decider(db, { tenantId, companyId }), decidedAt: new Date() } });
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
      invoke.mockRejectedValueOnce(new AppError(502, missingSession));
      const resume = () => inTenant(() => runApprovedPausedCalls({
        ...governed, claimStartedAt: startedAt, approvalIds: [approvalId], allowedToolNames: [toolName],
        messages: [{ role: "tool", toolCallId: "second", content: JSON.stringify({ error: approvalPauseText(approvalId) }) }],
      }));
      for (const result of [await resume(), await resume()]) {
        expect(result.outcomes[0]).toMatchObject({ state: "UNKNOWN", mayHaveRun: true, error: missingSession });
        expect(JSON.parse(String(result.messages[0].content))).toEqual({ error: missingSession });
      }
      expect(invoke).toHaveBeenCalledTimes(2); // first successful grant + one uncertain call
      expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId } })).consumedAt).not.toBeNull();

      const endpoint = url.split("/tool-authority")[0] + "/tool-preference";
      const preference = (body?: object, userId = accountId) => http(
        body ? endpoint : endpoint + "?" + new URLSearchParams(params), {
          method: body ? "PUT" : "GET",
          headers: { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "OWNER" }, key),
            "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      vi.stubEnv("MCP_TOOL_PREFERENCES", "false");
      expect((await preference()).status).toBe(404);
      vi.stubEnv("MCP_TOOL_PREFERENCES", "true");
      expect(await (await preference()).json()).toMatchObject({ mode: null, modes: ["deny", "ask"] });
      // ENT-01: organization authority is read from the database, never the token.
      // Each fixture change moves the source revision, so rebind first: the
      // snapshot stays readable and only the organization check can refuse.
      const probe = async () => ({ ...params, authorizationRevision: (await snapshot()).authorizationRevision, mode: "deny" });
      const membership = { companyId_userId: { companyId, userId: accountId } };
      await db.companyMember.update({ where: membership, data: { role: "MEMBER" } });
      await rebind({ sourceRevision: await observe() });
      const asMember = await probe();
      expect((await preference()).status).toBe(404);
      expect((await preference(asMember)).status).toBe(404);
      await db.companyMember.update({ where: membership, data: { role: "OWNER" } });
      await rebind({ sourceRevision: await observe() });
      // A revoked issuer operator removes the trusted grant: no change is possible.
      const operator = { tenantId_id: { tenantId, id: "operator.alpha" } };
      const beforeRevoke = await probe();
      await db.mcpIssuerOperator.update({ where: operator, data: { revokedAt: new Date() } });
      expect((await preference(beforeRevoke)).status).toBe(404);
      expect((await preference()).status).toBe(404);
      await db.mcpIssuerOperator.update({ where: operator, data: { revokedAt: null } });
      expect(await db.mcpPreference.count({ where: { tenantId } })).toBe(0);
      const request = { ...params, authorizationRevision: (await snapshot()).authorizationRevision, mode: "deny" };
      expect((await preference({ ...request, mode: "allow" })).status).toBe(400);
      expect((await preference({ ...request, accountId })).status).toBe(400);
      expect((await preference(request, peer)).status).toBe(404);
      await db.user.update({ where: { id: peer }, data: { role: "MEMBER" } });
      expect((await preference(request, peer)).status).toBe(403);
      expect((await preference({ ...request, companyId: foreign.companyId })).status).toBe(404);
      expect((await preference({ ...request, toolName: toolName + "2" })).status).toBe(404);
      expect(await db.mcpPreference.count({ where: { tenantId } })).toBe(0);

      // An approved action cannot be reused after replacement or even a role round trip.
      for (const change of ["preference", "subject", "role"]) {
        const [current] = await resolve();
        const context = { ...governed, extraTools: new Map([[toolName, current]]) };
        const pending = await inTenant(() => executeTool(toolName, { change }, context));
        expect(pending.status).toBe("PENDING_APPROVAL");
        await db.approval.update({ where: { id: pending.approvalId! }, data: { status: "APPROVED", decidedBy: await decider(db, { tenantId, companyId }), decidedAt: new Date() } });
        await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
        if (change === "preference") {
          const responses = await Promise.all([preference(request), preference(request)]);
          expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
          expect((await snapshot()).effective).toBe("deny");
          expect(await resolve()).toEqual([]);
          await expect(inTenant(() => recheckRunTool(pin))).rejects.toThrow();
          expect((await preference(request)).status).toBe(409);
          if (hasRuntimeRoleDb) {
            expect(await runWithTenant(foreign.tenantId, () => tenantTx(tx =>
              tx.mcpPreference.count({ where: { tenantId } })))).toBe(0);
          }
          const ask = await preference({ ...request, mode: "ask", authorizationRevision: (await snapshot()).authorizationRevision });
          expect(await ask.json()).toMatchObject({ mode: "ask", authority: { effective: "require-approval" } });
          expect(await db.activityLog.count({ where: { tenantId, actor: accountId, action: "marketplace.tool-preference" } })).toBe(2);
          const audit = await db.activityLog.findMany({ where: { tenantId, actor: accountId, action: "marketplace.tool-preference" } });
          expect(audit.map(entry => entry.details)).toEqual(expect.arrayContaining([expect.objectContaining({
            mode: "ask", companyId, grant: { operator: "operator.alpha", grantRef: "CHG-100", ledgerId: ledger.id } })]));
        } else if (change === "subject") {
          await rebind({ providerAccountRef: "c".repeat(64) });
        } else {
          for (const role of ["other", "research"]) await db.agent.update({ where: { id: agent.id }, data: { role } });
          expect((await get()).status).toBe(404);
          await rebind({ sourceRevision: await observe() });
        }
        const [replacement] = await resolve();
        for (const candidate of [current, replacement]) {
          expect(await inTenant(() => executeTool(toolName, { change }, {
            ...context, extraTools: new Map([[toolName, candidate]]),
            replayApproved: true, replayApprovalId: pending.approvalId,
          }))).toMatchObject({ status: "FAILED", replayRefused: true });
        }
        expect(invoke).toHaveBeenCalledTimes(2);
      }
      expect((await get({}, peer)).status).toBe(404);
      for (const change of [{ companyId: foreign.companyId }, { agentId: peer }, { installationId: peer }, { toolName: toolName + "2" }]) {
        expect((await get(change)).status).toBe(404);
      }
      await rebind({ baseline: "deny" });
      expect((await snapshot()).effective).toBe("deny");
      expect(await resolve()).toEqual([]);
      await expect(inTenant(() => recheckRunTool(pin))).rejects.toThrow();
      await rebind({ baseline: "require-approval", restriction: "deny" });
      expect((await snapshot()).effective).toBe("deny");
      await rebind({ restriction: "require-approval", providerAccountRef: "b".repeat(64) });
      expect((await snapshot()).authorizationRevision).not.toBe(first.authorizationRevision);
      await rebind({ expiresAt: new Date(0) });
      expect((await get()).status).toBe(404);
      await rebind({ expiresAt: data.expiresAt });
      // Provenance is part of the authority. A grant applies only with a current
      // designated operator and the latest ledger entry for the target, equal in
      // every field. Owner-side edits below stand in for a misused issuer login.
      const before = (await snapshot()).authorizationRevision;
      const operatorKey = { tenantId_id: { tenantId, id: "operator.alpha" } };
      await db.mcpIssuerOperator.update({ where: operatorKey, data: { revokedAt: new Date() } });
      expect((await get()).status).toBe(404);
      await db.mcpIssuerOperator.update({ where: operatorKey, data: { revokedAt: null } });
      // Re-enabling an operator never restores earlier pins.
      const reenabled = (await snapshot()).authorizationRevision;
      expect(reenabled).not.toBe(before);
      const current = await db.mcpBinding.findUniqueOrThrow({ where });
      const { id: _ledgerId, ...recorded } = await db.mcpBindingGrant.findUniqueOrThrow({ where: { id: ledger.id } });
      const later = new Date(current.expiresAt.getTime() + 1);
      for (const change of [
        { grantedBy: "operator.beta" }, { grantRef: "CHG-101" }, { grantedAt: new Date(current.grantedAt!.getTime() + 1) },
        { expiresAt: later }, { baseline: "deny" }, { providerAccountRef: "d".repeat(64) },
      ] as Change[]) {
        await db.mcpBinding.update({ where, data: change });
        expect((await get()).status).toBe(404);
        await db.mcpBinding.update({ where, data: {
          grantedBy: current.grantedBy, grantRef: current.grantRef, grantedAt: current.grantedAt, expiresAt: current.expiresAt,
          baseline: current.baseline, providerAccountRef: current.providerAccountRef,
        } });
      }
      const restored = (await snapshot()).authorizationRevision;
      // A later ledger entry for the same target supersedes the older one.
      const newer = await db.mcpBindingGrant.create({ data: {
        ...recorded, bindingId: randomUUID(), grantRef: "CHG-102", recordedAt: new Date(recorded.recordedAt.getTime() + 1000),
      } });
      expect((await get()).status).toBe(404);
      await db.mcpBindingGrant.delete({ where: { id: newer.id } });
      await db.mcpBindingGrant.delete({ where: { id: ledger.id } });
      expect((await get()).status).toBe(404);
      // A different ledger entry for the same grant is a different revision.
      await db.mcpBindingGrant.create({ data: recorded });
      expect([before, reenabled, restored]).not.toContain((await snapshot()).authorizationRevision);
      await expect(db.mcpBinding.update({ where, data: { grantedBy: null } })).rejects.toThrow();
      await expect(db.mcpBinding.update({ where, data: { grantRef: "chg-100" } })).rejects.toThrow();
      await expect(db.mcpBindingGrant.create({ data: { ...recorded, bindingId: randomUUID(), grantRef: "CHG-103",
        expiresAt: new Date(recorded.recordedAt.getTime() + 301000) } })).rejects.toThrow();
      expect((await get()).status).toBe(200);
      const installation = { id: install.id };
      const update = (change: Parameters<typeof db.tenantConnector.update>[0]["data"]) =>
        db.tenantConnector.update({ where: installation, data: change });
      for (const [bad, good] of [
        [{ isEnabled: false }, { isEnabled: true }],
        [{ scopes: ["write"] }, { scopes: ["read"] }],
        [{ revokedAt: new Date() }, { revokedAt: null }],
        [{ audience: null }, { audience: "https://api.githubcopilot.com" }],
        [{ cachedToolsManifest: [{ name: "read" }, { name: "read" }] }, { cachedToolsManifest: [{ name: "read" }] }],
      ] satisfies Array<[Parameters<typeof update>[0], Parameters<typeof update>[0]]>) {
        await update(bad);
        await expect(observe()).rejects.toThrow("Tool authority unavailable");
        await update(good);
        expect((await get()).status).toBe(404);
        await rebind({ sourceRevision: await observe() });
        expect((await snapshot()).authorizationRevision).not.toBe(first.authorizationRevision);
      }
      // Synthetic non-key binding only. Allow inherits even a mandatory denial.
      for (const baseline of ["deny", "require-approval"]) {
        await db.connector.update({ where: { id: connector.id }, data: { authMethod: "CUSTOM" } });
        await rebind({ baseline, sourceRevision: await observe() });
        const allow = await preference({ ...request, mode: "allow", authorizationRevision: (await snapshot()).authorizationRevision });
        expect(await allow.json()).toMatchObject({ mode: "allow", authority: { effective: baseline } });
        expect((await snapshot()).effective).toBe(baseline);
      }
      await db.connector.update({ where: { id: connector.id }, data: { authMethod: "API_KEY" } });
      await rebind({ sourceRevision: await observe() });
      expect(await (await preference()).json()).toMatchObject({
        mode: null, modes: ["deny", "ask"], authority: { effective: "require-approval" },
      });
      expect((await preference({ ...request, mode: "allow", authorizationRevision: (await snapshot()).authorizationRevision })).status).toBe(400);
      await db.tenant.update({ where: { id: tenantId }, data: { plan: "TEAM" } });
      await db.tenant.update({ where: { id: tenantId }, data: { plan: "INDIVIDUAL" } });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await snapshot();
      const event = await db.entitlementEvent.create({ data: {
        tenantId, streamId: randomUUID(), source: "stripe", sourceEventId: randomUUID(),
        sourceTimestamp: new Date(), type: "purchase", planTier: "INDIVIDUAL",
        expiresAt: new Date(Date.now() + 60000),
      } });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await snapshot();
      await db.entitlementEvent.update({ where: { id: event.id }, data: { planTier: "TEAM" } });
      await db.entitlementEvent.update({ where: { id: event.id }, data: { planTier: "INDIVIDUAL" } });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await snapshot();
      const [prior] = await resolve();
      const stale = boundRunTool(prior)!;
      await update({ cachedToolsManifest: [{ name: "read", riskHint: "money" }] });
      await rebind({ sourceRevision: await observe() });
      const [risk] = await resolve();
      expect(risk.meta).toMatchObject({ moneyTouching: true, riskLevel: "high" });
      await update({ encryptedCredentials: "rotated" });
      await expect(inTenant(() => executeMcpTool(tenantId, slug, "read", {}, stale))).rejects.toThrow();
      expect(await scopedCall(prior)).toMatchObject({ status: "FAILED", replayRefused: true });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await db.connector.update({ where: { slug }, data: { mcpServerUrl: "https://api.githubcopilot.com/mcp/new" } });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await db.agent.update({ where: { id: agent.id }, data: { role: "other" } });
      expect((await get()).status).toBe(404);
      await rebind({ sourceRevision: await observe() });
      await db.companyMember.deleteMany({ where: { tenantId, companyId, userId: accountId } });
      expect((await get()).status).toBe(404);
      await db.user.delete({ where: { id: accountId } });
      expect(await db.mcpRunActor.findUnique({ where: { runId: run.id } })).toMatchObject({ userId: null });
      expect(await resolve()).toEqual([]);
      await db.pipeline.delete({ where: { id: pipelineId } });
      expect(await db.mcpRunActor.count({ where: { runId: run.id } })).toBe(0);
      const otherOwner = randomUUID();
      await db.user.create({ data: {
        id: otherOwner, tenantId: foreign.tenantId, email: otherOwner + "@example.invalid",
      } });
      const foreignRun = await runWithTenant(foreign.tenantId, () => tenantTx(async tx => {
        await markManualMcpStart(tx, otherOwner);
        return tx.run.create({ data: {
          tenantId: foreign.tenantId, workspaceId: foreign.companyId, pipelineId: foreign.pipelineId,
          ownerUserId: otherOwner,
        } });
      }));
      expect(await db.mcpRunActor.count({ where: { runId: foreignRun.id } })).toBe(1);
      await db.tenant.delete({ where: { id: foreign.tenantId } });
      expect(await db.mcpRunActor.count({ where: { runId: foreignRun.id } })).toBe(0);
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
