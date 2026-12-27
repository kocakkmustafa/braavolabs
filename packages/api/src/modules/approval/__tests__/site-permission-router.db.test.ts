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
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, signedWith } from "../../../__tests__/db/db-harness";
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
      req.auth = { tenantId, userId, role: "ADMIN" };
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
      await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", name: "Test", email: userId + "@example.test" } });
      await db.user.create({ data: { id: other, tenantId, role: "ADMIN", name: "Other", email: other + "@example.test" } });
      await db.companyMember.create({ data: { ...actor, companyId } });
      await db.agent.create({ data: { id: agentId, companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const runId = await seedRun(db, seed, "RUNNING");
      const context = { companyId, agentId, runId, planVersion: 1 };

      // Principal from the route equals what claimPermission is checked against.
      const listed = await call("/list", { context });
      expect(listed.status).toBe(200);
      const { principal, policyRevision } = listed.body;
      expect(policyRevision).toMatch(/^[1-9][0-9]*$/);
      expect(principal).toEqual({ ...actor, ...context, role: "ADMIN", policyRevision,
        authorizationRevision: await runWithTenant(tenantId, () => tenantTx(tx => observePermissionRole(tx, { ...actor, ...context }))) });
      expect(listed.body.entries).toEqual([]);
      // Another user has no membership: no principal.
      expect((await call("/list", { context }, other)).body.principal).toBeNull();

      const { tenantId: _t, userId: _u, companyId: _c, agentId: _a, runId: _r, planVersion: _p, ...revisions } = principal;
      const authority = { ...context, ...revisions, toolName: "browser.read", origin: "https://example.org",
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
      const claimTask = async () => {
        const selection = { duration: "task", surface: "desktop", actionHash: "v1:" + randomUUID().replace(/-/g, "").padEnd(64, "0"),
          expiresAt: Date.now() + 60000 };
        const stamp = buildApprovalStamp(permissionAction({ ...actor, ...authority }, selection));
        const { id } = await db.approval.create({ data: { ...stamp, runId, type: "INPUT", status: "APPROVED",
          description: "Synthetic permission", decidedBy: userId, decidedAt: new Date(),
          ...await signedWith(db, actor, "desktop") } });
        expect(await runWithTenant(tenantId, () => tenantTx(tx => claimPermission(tx, { ...actor, ...authority }, selection, id)))).toBe(true);
        return { id, selection, actionHash: stamp.actionHash };
      };
      const first = await claimTask();
      const second = await claimTask();

      const after = await call("/list", {});
      const { companyId: _c2, agentId: _a2, toolName: _t2, origin: _o2, ...stored } = authority;
      expect(after.body.entries.find((e: { decisionId: string }) => e.decisionId === first.id)).toEqual({ decisionId: first.id,
        duration: "task", surface: "desktop", expiresAt: first.selection.expiresAt, verified: true, origin: "https://example.org",
        toolName: "browser.read", companyId, agentId, runId, check: { ...stored, runId, actionHash: first.actionHash } });
      expect(after.body.entries).toHaveLength(2);
      expect((await call("/list", {}, other)).body.entries).toEqual([]);

      // The listed check binding is exactly what /check needs.
      const entry = after.body.entries.find((e: { decisionId: string }) => e.decisionId === first.id);
      const { actionHash: _h, ...echo } = entry.check;
      const checked = { companyId, agentId, toolName: "browser.read", origin: "https://example.org", ...echo };
      expect((await call("/check", { decisionId: first.id, authority: checked })).body).toEqual({ allowed: true, policyRevision });
      // Identity comes from the token: the other user cannot use the grant.
      expect((await call("/check", { decisionId: first.id, authority: checked }, other)).body.allowed).toBe(false);
      expect((await call("/check", { decisionId: first.id, authority: { ...checked, policyRevision: "999999" } })).body.allowed).toBe(false);

      // Owner-only revoke, audited; the tenant epoch does not move, the user's own revoke counter does.
      expect((await call("/revoke", { decisionId: second.id }, other)).body.revoked).toBe(false);
      expect((await call("/check", { decisionId: second.id, authority: checked })).body.allowed).toBe(true);
      expect((await call("/revoke", { decisionId: second.id })).body).toEqual({ revoked: true, policyRevision });
      expect((await call("/revoke", { decisionId: second.id })).body.revoked).toBe(false);
      expect((await call("/check", { decisionId: second.id, authority: checked })).body.allowed).toBe(false);
      // The user's revoke ends the permissions saved before it as well: refused and no longer listed.
      expect((await call("/check", { decisionId: first.id, authority: checked })).body.allowed).toBe(false);
      expect((await call("/list", {})).body).toMatchObject({ entries: [], policyRevision });
      // A permission given after the revoke works.
      const { id } = await claimTask();
      expect((await call("/check", { decisionId: id, authority: checked })).body.allowed).toBe(true);
      expect((await call("/list", {})).body.entries.map((e: { decisionId: string }) => e.decisionId)).toEqual([id]);
      expect(await db.activityLog.count({ where: { tenantId, actor: userId, action: "site_permission.revoke", resourceId: second.id } })).toBe(1);

      // An epoch-only change (another member joins; this user's role snapshot is unchanged) moves the tenant
      // epoch. Grants are bound to the epoch they were decided under: re-listing does not revive them (fail closed).
      await db.companyMember.create({ data: { tenantId, userId: other, companyId } });
      const moved = await call("/list", { context });
      expect(moved.body.principal.authorizationRevision).toBe(principal.authorizationRevision);
      expect(BigInt(moved.body.policyRevision)).toBeGreaterThan(BigInt(policyRevision));
      expect((await call("/check", { decisionId: id, authority: checked })).body.allowed).toBe(false);
      expect((await call("/check", { decisionId: id, authority: { ...checked, policyRevision: moved.body.policyRevision } })).body.allowed).toBe(false);
      expect(await runWithTenant(tenantId, () => tenantTx(tx => currentPolicyRevision(tx, tenantId)))).toBe(moved.body.policyRevision);
    } finally {
      await new Promise<void>(r => server.close(() => r()));
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
