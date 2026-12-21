/**
 * BRA-474 ONY-06 c. The site-permission route against a real database (owner
 * and the restricted runtime role in CI): a claimed task permission is listed
 * with the server epoch and the caller's principal, checked per read with the
 * listed revisions, refused after an authority change (epoch moved) and
 * revoked by its owner only. Only authentication and the two flags are mocked.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";
import { buildApprovalStamp } from "../exact-action";
import { claimPermission, currentPolicyRevision, observePermissionRole, permissionAction } from "../scoped-policy";

vi.mock("../../../middleware/auth", async () => {
  const { runWithTenant: bind } = await import("../../../lib/tenant-context");
  return {
    authMiddleware: (req: any, res: any, next: any) => {
      const h = req.headers.authorization;
      if (!h) return res.status(401).json({ error: "unauthorized" });
      const [tenantId, userId] = String(h).replace("Bearer ", "").split(" ");
      req.auth = { tenantId, userId, role: "MEMBER" };
      return bind(tenantId!, async () => next());
    },
  };
});
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../run/executor-dispatch", () => ({ executorContractEnabled: () => true }));
vi.mock("../exact-action", async (orig) => ({ ...await orig<object>(), isExactActionApprovalEnabled: () => true }));

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("site permission route (db)", () => {
  it("lists, checks and revokes with the server epoch and principal", async () => {
    const db = makeClient();
    const { tenantTx } = await import("../../../lib/db");
    const express = (await import("express")).default;
    const { sitePermissionRouter } = await import("../site-permission-router");
    const app = express();
    app.use(express.json());
    app.use("/sp", sitePermissionRouter());
    app.use((err: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: err.message }));
    const server: Server = app.listen(0);
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/sp`;
    const seed = await seedTenant(db, "site-permission-route");
    const { tenantId, companyId } = seed;
    const userId = randomUUID();
    const other = randomUUID();
    const agentId = randomUUID();
    const actor = { tenantId, userId };
    const call = (path: string, body: unknown, who = userId) => fetch(base + path, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${tenantId} ${who}` }, body: JSON.stringify(body) })
      .then(async res => ({ status: res.status, body: await res.json() }));
    try {
      await db.user.create({ data: { id: userId, tenantId, name: "Test", email: userId + "@example.test" } });
      await db.user.create({ data: { id: other, tenantId, name: "Other", email: other + "@example.test" } });
      await db.companyMember.create({ data: { ...actor, companyId } });
      await db.agent.create({ data: { id: agentId, companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const runId = await seedRun(db, seed, "RUNNING");
      const context = { companyId, agentId, runId, planVersion: 1 };

      // Principal from the route equals what claimPermission is checked against.
      const listed = await call("/list", { context });
      expect(listed.status).toBe(200);
      const { principal, policyRevision } = listed.body;
      expect(policyRevision).toMatch(/^[1-9][0-9]*$/);
      expect(principal).toEqual({ ...actor, ...context, role: "MEMBER", policyRevision,
        authorizationRevision: await runWithTenant(tenantId, () => tenantTx(tx => observePermissionRole(tx, { ...actor, ...context }))) });
      expect(listed.body.entries).toEqual([]);
      // Another user has no membership: no principal.
      expect((await call("/list", { context }, other)).body.principal).toBeNull();

      const { tenantId: _t, userId: _u, companyId: _c, agentId: _a, runId: _r, planVersion: _p, ...revisions } = principal;
      const authority = { ...context, ...revisions, toolName: "browser.read", origin: "https://example.org",
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
      const selection = { duration: "task", surface: "desktop", actionHash: "v1:" + "1".repeat(64), expiresAt: Date.now() + 60000 };
      const stamp = buildApprovalStamp(permissionAction({ ...actor, ...authority }, selection));
      const { id } = await db.approval.create({ data: { ...stamp, runId, type: "INPUT", status: "APPROVED",
        description: "Synthetic permission", decidedBy: userId, decidedAt: new Date(),
        decidedChannel: "desktop", decidedClientId: "client-1" } });
      expect(await runWithTenant(tenantId, () => tenantTx(tx => claimPermission(tx, { ...actor, ...authority }, selection, id)))).toBe(true);

      const after = await call("/list", {});
      expect(after.body.entries).toEqual([{ decisionId: id, duration: "task", surface: "desktop",
        expiresAt: selection.expiresAt, verified: true, origin: "https://example.org", toolName: "browser.read",
        companyId, agentId, runId }]);
      expect((await call("/list", {}, other)).body.entries).toEqual([]);

      expect((await call("/check", { decisionId: id, authority })).body).toEqual({ allowed: true, policyRevision });
      // Identity comes from the token: the other user cannot use the grant.
      expect((await call("/check", { decisionId: id, authority }, other)).body.allowed).toBe(false);
      expect((await call("/check", { decisionId: id, authority: { ...authority, policyRevision: "999999" } })).body.allowed).toBe(false);

      // An authority change moves the tenant epoch: the old revisions no longer check.
      await db.agent.update({ where: { id: agentId }, data: { autonomy: "SUPERVISED" } });
      const moved = await call("/check", { decisionId: id, authority });
      expect(moved.body.allowed).toBe(false);
      expect(BigInt(moved.body.policyRevision)).toBeGreaterThan(BigInt(policyRevision));
      expect(await runWithTenant(tenantId, () => tenantTx(tx => currentPolicyRevision(tx, tenantId)))).toBe(moved.body.policyRevision);

      // Owner-only revoke, audited; a revoked row is gone from the list.
      expect((await call("/revoke", { decisionId: id }, other)).body.revoked).toBe(false);
      expect((await call("/revoke", { decisionId: id })).body).toEqual({ revoked: true, policyRevision: moved.body.policyRevision });
      expect((await call("/revoke", { decisionId: id })).body.revoked).toBe(false);
      expect((await call("/list", {})).body.entries).toEqual([]);
      expect(await db.activityLog.count({ where: { tenantId, actor: userId, action: "site_permission.revoke", resourceId: id } })).toBe(1);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
