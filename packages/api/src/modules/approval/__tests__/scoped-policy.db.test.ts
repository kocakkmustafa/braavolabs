import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, signedWith } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";
import { buildApprovalStamp } from "../exact-action";
import {
  checkPermission, claimPermission, currentPolicyRevision, observePermissionRole, permissionAction, revokePermission,
} from "../scoped-policy";
import { listSitePermissions } from "../site-inventory";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("scoped approvals", () => {
  it("spends only the signed choice and rechecks scope, expiry, roles and revocation", async () => {
    const db = makeClient();
    const { tenantTx } = await import("../../../lib/db");
    const seed = await seedTenant(db, "permission");
    const { tenantId, companyId } = seed;
    const userId = randomUUID();
    const agentId = randomUUID();
    const actor = { tenantId, userId };
    const transact = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => runWithTenant(tenantId, () => tenantTx(fn));
    try {
      await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", name: "Test", email: userId + "@example.test" } });
      await db.companyMember.create({ data: { ...actor, companyId } });
      await db.agent.create({ data: { id: agentId, companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
      const runId = await seedRun(db, seed, "RUNNING");
      const second = await seedRun(db, seed, "RUNNING");
      const target = { ...actor, companyId, agentId, runId, planVersion: 1 };
      for (const scenario of ["once", "task", "membership", "user"]) {
        const duration = scenario === "membership" || scenario === "user" ? "always" : scenario;
        const authorizationRevision = await transact(tx => observePermissionRole(tx, target));
        const policyRevision = await transact(tx => currentPolicyRevision(tx));
        expect(policyRevision).toMatch(/^[1-9][0-9]*$/);
        const scope = { ...target, authorizationRevision, role: "ADMIN", policyRevision,
          toolName: "browser.read", origin: "https://example.org", mode: "auto", baseline: "inherit",
          restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
        const selection = { duration, surface: duration === "always" ? "desktop" : "phone",
          actionHash: "v1:" + "1".repeat(64), expiresAt: Date.now() + 60000 };
        const stamp = buildApprovalStamp(permissionAction(scope, selection));
        const { id } = await db.approval.create({ data: { ...stamp, runId, type: "INPUT", status: "APPROVED",
          description: "Synthetic permission", decidedBy: userId, decidedAt: new Date(), metadata: { keep: scenario } } });
        const claim = (patch = {}) => transact(tx => claimPermission(tx, scope, { ...selection, ...patch }, id));
        const check = (patch = {}) => transact(tx => checkPermission(tx, { ...scope, ...patch }, id));
        // Unstamped (no verified client) and wrong-channel decisions never claim.
        expect(await claim()).toBe(false);
        await db.approval.update({ where: { id }, data: { decidedChannel: duration === "always" ? "phone" : "desktop", decidedClientId: "client-1" } });
        expect(await claim()).toBe(false);
        await db.approval.update({ where: { id }, data: await signedWith(db, actor, selection.surface as "phone" | "desktop") });
        // The policy revision must be the server epoch, not any caller value.
        expect(await transact(tx => claimPermission(tx, { ...scope, policyRevision: "p1" }, selection, id))).toBe(false);
        expect(await claim({ actionHash: "v1:" + "2".repeat(64) })).toBe(false);
        expect(await claim({ duration: duration === "once" ? "task" : "once" })).toBe(false);
        expect((await Promise.all([claim(), claim()])).sort()).toEqual([false, true]);
        expect(await check()).toBe(duration !== "once");
        expect(await check({ runId: second })).toBe(duration === "always");
        const list = async (who = actor) => (await transact(tx => listSitePermissions(tx, who))).entries;
        if (duration === "once") {
          expect((await list()).some(entry => entry.decisionId === id)).toBe(false);
          continue;
        }
        expect((await list()).find(entry => entry.decisionId === id)).toEqual({
          decisionId: id, duration, surface: selection.surface, expiresAt: new Date(selection.expiresAt),
          verified: true, origin: "https://example.org", toolName: "browser.read", companyId, agentId,
          runId: duration === "always" ? null : runId,
        });
        expect(await list({ tenantId, userId: randomUUID() })).toEqual([]);
        expect(await transact(tx => listSitePermissions(tx, actor, { after: id }))).toMatchObject({ truncated: false, next: null });
        expect((await transact(tx => listSitePermissions(tx, actor, { after: id }))).entries.some(entry => entry.decisionId === id)).toBe(false);
        // The claim keeps existing decision keys beside the record.
        expect((await db.approval.findUniqueOrThrow({ where: { id }, select: { metadata: true } })).metadata)
          .toMatchObject({ keep: scenario, scopedPermission: { authority: { origin: "https://example.org" } } });
        for (const patch of [{ origin: "https://sub.example.org" }, { userId: randomUUID() },
          { agentId: randomUUID() }, { tenantId: randomUUID() }, { companyId: randomUUID() },
          { policyRevision: "p2" }, { authorizationRevision: "old" }, { baseline: "deny" },
          { restriction: "require-approval" }, { mode: "ask" }, { costMicros: 1 }]) {
          expect(await check(patch)).toBe(false);
        }
        if (duration === "task") {
          await transact(async tx => {
            expect(await checkPermission(tx, scope, id)).toBe(true);
            // Independent writer must not pause a run during authorized use.
            await expect(db.$transaction(async writer => {
              await writer.$executeRaw`SET LOCAL lock_timeout = '100ms'`;
              await writer.run.updateMany({ where: { tenantId, id: runId }, data: { status: "PAUSED" } });
            })).rejects.toThrow(/lock timeout/i);
          });
          expect(await transact(tx => revokePermission(tx, { tenantId, userId: randomUUID() }, id))).toBe(false);
          expect(await check()).toBe(true);
          expect(await transact(tx => revokePermission(tx, actor, id))).toBe(true);
          expect((await list()).some(entry => entry.decisionId === id)).toBe(false);
          expect(await check()).toBe(false);
          expect(await claim()).toBe(false);
        } else {
          await db.scopedPermission.updateMany({ where: { tenantId, decisionId: id }, data: { expiresAt: new Date(0) } });
          expect(await check()).toBe(false);
          expect((await list()).some(entry => entry.decisionId === id)).toBe(false);
          await db.scopedPermission.updateMany({ where: { tenantId, decisionId: id }, data: { expiresAt: new Date(selection.expiresAt) } });
          expect(await check()).toBe(true);
          // A rewritten record no longer matches the decision hash: listed, unverified, still revocable.
          const stored = await db.approval.findUniqueOrThrow({ where: { id }, select: { metadata: true } });
          const meta = stored.metadata as { scopedPermission: { authority: Record<string, unknown> } };
          await db.approval.update({ where: { id }, data: { metadata: { ...meta, scopedPermission: {
            ...meta.scopedPermission, authority: { ...meta.scopedPermission.authority, origin: "https://other.example" } } } } });
          expect((await list()).find(entry => entry.decisionId === id)).toMatchObject({ verified: false });
          expect(await check()).toBe(true);
          await db.approval.update({ where: { id }, data: { metadata: stored.metadata ?? {} } });
          expect((await list()).find(entry => entry.decisionId === id)).toMatchObject({ verified: true });
          const revised = await seedRun(db, seed, "RUNNING");
          await db.run.updateMany({ where: { tenantId, id: revised }, data: { planVersion: 2 } });
          expect(await check({ runId: revised, planVersion: 2 })).toBe(false);
          if (scenario === "membership") {
            for (const role of ["OWNER", "MEMBER"] as const) {
              await db.companyMember.updateMany({ where: { tenantId, companyId, userId }, data: { role } });
              expect(await check()).toBe(false);
            }
          } else {
            for (const role of ["OWNER", "ADMIN"] as const) {
              await db.user.updateMany({ where: { tenantId, id: userId }, data: { role } });
              expect(await check()).toBe(false);
            }
          }
        }
      }
    } finally {
      await dropTenants(db, [tenantId]);
      await db.$disconnect();
    }
  });
});
