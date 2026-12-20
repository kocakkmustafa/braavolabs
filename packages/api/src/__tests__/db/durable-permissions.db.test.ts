/**
 * BRA-474 ONY-06 durable permissions on a real database (and under the
 * restricted runtime role when TEST_RUNTIME_DATABASE_URL is set):
 *   1. the per-tenant policy epoch is server-derived, only increases, moves on
 *      every authority input and cannot be written by the runtime role
 *   2. POST /approvals/:id/decide stamps channel and client only from a proof
 *      signed by an enrolled, unrevoked executor key of the deciding user
 *   3. an "always" permission stays listed and verified after its run (and
 *      decision) is deleted, and a policy change ends it
 */
import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn().mockResolvedValue(undefined),
  registerSchedule: vi.fn().mockResolvedValue(undefined),
  removeSchedule: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find(l => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

async function keyPair() {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
  const sign = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    pair.privateKey, new TextEncoder().encode(text))).toString("base64url");
  return { publicKey, sign };
}

describe.skipIf(!hasTestDb)("ONY-06 durable permissions", () => {
  let db: PrismaClient;
  let seed: Seed;
  let userId: string;
  let agentId: string;
  let decide: Handler;
  const transact = async <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { tenantTx } = await import("../../lib/db");
    return runWithTenant(seed.tenantId, () => tenantTx(fn));
  };
  const epoch = async () => {
    const { currentPolicyRevision } = await import("../../modules/approval/scoped-policy");
    return transact(tx => currentPolicyRevision(tx));
  };

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "ony06");
    userId = randomUUID();
    agentId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "ADMIN",
      emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId, role: "MEMBER" } });
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Reader", role: "reader", systemPrompt: "Read" } });
    const { approvalRouter } = await import("../../modules/approval/router");
    decide = getHandler(approvalRouter as Router, "post", "/:id/decide");
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  it("derives the policy epoch on the server and bumps it on every authority input", async () => {
    const first = await epoch();
    expect(first).toMatch(/^[1-9][0-9]*$/);
    expect(await epoch()).toBe(first);
    let last = BigInt(first!);
    const moves = async (change: () => Promise<unknown>, expected: boolean) => {
      await change();
      const now = BigInt((await epoch())!);
      expect(now > last).toBe(expected);
      expect(now >= last).toBe(true);
      last = now;
    };
    await moves(() => db.agent.update({ where: { id: agentId }, data: { autonomy: "SUPERVISED" } }), true);
    await moves(() => db.agent.update({ where: { id: agentId }, data: { name: "Renamed" } }), false);
    await moves(() => db.user.update({ where: { id: userId }, data: { role: "OWNER" } }), true);
    await moves(() => db.user.update({ where: { id: userId }, data: { name: "Name only" } }), false);
    await moves(() => db.companyMember.updateMany({ where: { tenantId: seed.tenantId, userId }, data: { role: "OWNER" } }), true);
    await moves(() => db.company.update({ where: { id: seed.companyId }, data: { status: "PAUSED" } }), true);
    await moves(() => db.company.update({ where: { id: seed.companyId }, data: { status: "ACTIVE" } }), true);
    await moves(() => db.companyMember.updateMany({ where: { tenantId: seed.tenantId, userId }, data: { role: "MEMBER" } }), true);
    // Restoring identical content still produces a new epoch.
    await moves(() => db.user.update({ where: { id: userId }, data: { role: "ADMIN" } }), true);

    // Writes only through the definers: the runtime role cannot set or reset it.
    await expect(transact(tx => tx.permissionPolicyEpoch.updateMany({ where: { tenantId: seed.tenantId }, data: { epoch: 1n } })))
      .resolves.toMatchObject({ count: process.env.TEST_RUNTIME_DATABASE_URL ? 0 : 1 });
    if (!process.env.TEST_RUNTIME_DATABASE_URL) {
      await db.permissionPolicyEpoch.update({ where: { tenantId: seed.tenantId }, data: { epoch: last } });
    }
  });

  it("stamps the decision channel only from a verified enrolled client proof", async () => {
    const { decisionClientStatement } = await import("../../modules/approval/decision-client");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const key = await keyPair();
    const computerId = randomUUID();
    await db.executorCredential.create({ data: { computerId, tenantId: seed.tenantId, userId, keyId: "k1", publicKey: key.publicKey } });
    const auth = { tenantId: seed.tenantId, userId, role: "ADMIN" };
    const pending = async () => {
      const runId = await seedRun(db, seed, "WAITING_APPROVAL");
      return db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "INPUT", description: "Synthetic", status: "PENDING" } });
    };
    const proof = async (approval: { id: string; actionHash: string | null }, patch: Record<string, unknown> = {}) => {
      const body = { channel: "cli" as const, computerId, keyId: "k1", issuedAtMs: Date.now(), ...patch };
      return { ...body, signature: await key.sign(decisionClientStatement(auth, approval, "APPROVED", body as never)) };
    };
    const call = async (id: string, client: unknown) => {
      const res = { statusCode: 200, body: undefined as unknown, status(c: number) { this.statusCode = c; return this; },
        json(p: unknown) { this.body = p; return this; } };
      let error: { statusCode?: number } | undefined;
      await runWithTenant(seed.tenantId, async () => {
        await decide({ params: { id }, body: { decision: "APPROVED", client }, query: {}, auth, headers: {} }, res,
          (e?: unknown) => { error = e as typeof error; });
      });
      return error?.statusCode ?? res.statusCode;
    };
    const read = (id: string) => db.approval.findUniqueOrThrow({ where: { id },
      select: { status: true, decidedChannel: true, decidedClientId: true } });

    // While the executor contract is off nothing can stamp.
    const a = await pending();
    const b = await pending();
    expect(await call(a.id, await proof(a))).toBe(409);
    const flags = ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"];
    for (const flag of flags) process.env[flag] = "true";
    // Proof for another approval, a stale proof, a foreign key and a forged channel all fail closed.
    expect(await call(a.id, await proof(b))).toBe(409);
    expect(await call(a.id, await proof(a, { issuedAtMs: Date.now() - 120_000 }))).toBe(409);
    const signed = await proof(a);
    expect(await call(a.id, { ...signed, channel: "desktop" })).toBe(409);
    expect(await call(a.id, { ...signed, computerId: randomUUID() })).toBe(409);
    expect(await read(a.id)).toEqual({ status: "PENDING", decidedChannel: null, decidedClientId: null });

    expect(await call(a.id, await proof(a))).toBe(200);
    expect(await read(a.id)).toEqual({ status: "APPROVED", decidedChannel: "cli", decidedClientId: computerId });

    // No proof: decided, never stamped.
    const c = await pending();
    expect(await call(c.id, undefined)).toBe(200);
    expect(await read(c.id)).toEqual({ status: "APPROVED", decidedChannel: null, decidedClientId: null });

    // A demoted owner's computer and a revoked computer can no longer stamp.
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    const e = await pending();
    expect(await call(e.id, await proof(e))).toBe(409);
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    await db.executorCredential.update({ where: { computerId }, data: { revokedAt: new Date() } });
    const d = await pending();
    expect(await call(d.id, await proof(d))).toBe(409);
    expect(await read(d.id)).toMatchObject({ status: "PENDING", decidedChannel: null });
    for (const flag of flags) delete process.env[flag];
  });

  it("keeps an always permission listed after its run is deleted and ends it on a policy change", async () => {
    const { buildApprovalStamp } = await import("../../modules/approval/exact-action");
    const { checkPermission, claimPermission, observePermissionRole, permissionAction } =
      await import("../../modules/approval/scoped-policy");
    const { listSitePermissions } = await import("../../modules/approval/site-inventory");
    const actor = { tenantId: seed.tenantId, userId };
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    const scopeFor = async (runId: string) => {
      const target = { ...actor, companyId: seed.companyId, agentId, runId, planVersion: 1 };
      return { ...target, authorizationRevision: await transact(tx => observePermissionRole(tx, target)),
        policyRevision: (await epoch())!, role: "MEMBER", toolName: "browser.read", origin: "https://example.org",
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
    };
    const runId = await seedRun(db, seed, "RUNNING");
    const other = await seedRun(db, seed, "RUNNING");
    const scope = await scopeFor(runId);
    const selection = { duration: "always", surface: "desktop", actionHash: "v1:" + "3".repeat(64), expiresAt: Date.now() + 60_000 };
    const { id } = await db.approval.create({ data: { ...buildApprovalStamp(permissionAction(scope, selection)), runId,
      type: "INPUT", status: "APPROVED", description: "Synthetic", decidedBy: userId, decidedAt: new Date(),
      decidedChannel: "desktop", decidedClientId: "computer-1" } });
    expect(await transact(tx => claimPermission(tx, scope, selection, id))).toBe(true);
    expect(await db.scopedPermission.findUniqueOrThrow({ where: { decisionId: id } })).toMatchObject({
      companyId: seed.companyId, agentId, toolName: "browser.read", origin: "https://example.org",
      policyEpoch: BigInt(scope.policyRevision), decidedChannel: "desktop", clientId: "computer-1",
    });

    // The decision cascades away with its run; the permission is still restored and usable elsewhere.
    await db.run.delete({ where: { id: runId } });
    expect(await db.approval.findUnique({ where: { id } })).toBeNull();
    const entry = (await transact(tx => listSitePermissions(tx, actor))).entries.find(e => e.decisionId === id);
    expect(entry).toEqual({ decisionId: id, duration: "always", surface: "desktop", expiresAt: new Date(selection.expiresAt),
      verified: true, origin: "https://example.org", toolName: "browser.read", companyId: seed.companyId, agentId, runId: null });
    const elsewhere = await scopeFor(other);
    expect(await transact(tx => checkPermission(tx, elsewhere, id))).toBe(true);

    // The epoch alone ends it: another user's membership leaves this user's
    // role revision unchanged but moves the tenant epoch.
    const otherUser = randomUUID();
    await db.user.create({ data: { id: otherUser, tenantId: seed.tenantId, email: otherUser + "@example.invalid" } });
    expect(await transact(tx => checkPermission(tx, elsewhere, id))).toBe(true);
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: otherUser } });
    expect((await scopeFor(other)).authorizationRevision).toBe(elsewhere.authorizationRevision);
    expect(await transact(tx => checkPermission(tx, elsewhere, id))).toBe(false);
    // And any change to the user's own authority as well.
    await db.agent.update({ where: { id: agentId }, data: { tools: ["changed"] } });
    expect(await transact(tx => checkPermission(tx, elsewhere, id))).toBe(false);
    const refreshed = await scopeFor(other);
    expect(await transact(tx => checkPermission(tx, refreshed, id))).toBe(false);
  });
});
