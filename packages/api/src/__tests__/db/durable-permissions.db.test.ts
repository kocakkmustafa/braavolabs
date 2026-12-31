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
import { randomBytes, randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, holdSchema, makeClient, seedRun, seedTenant, type Seed, signedWith } from "./db-harness";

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
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    const signed = await signedWith(db, actor, "desktop");
    const scopeFor = async (runId: string) => {
      const target = { ...actor, companyId: seed.companyId, agentId, runId, planVersion: 1 };
      return { ...target, authorizationRevision: await transact(tx => observePermissionRole(tx, target)),
        policyRevision: (await epoch())!, role: "ADMIN", toolName: "browser.read", origin: "https://example.org",
        mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
    };
    const runId = await seedRun(db, seed, "RUNNING");
    const other = await seedRun(db, seed, "RUNNING");
    const scope = await scopeFor(runId);
    const selection = { duration: "always", surface: "desktop", actionHash: "v1:" + "3".repeat(64), expiresAt: Date.now() + 60_000 };
    const { id } = await db.approval.create({ data: { ...buildApprovalStamp(permissionAction(scope, selection)), runId,
      type: "INPUT", status: "APPROVED", description: "Synthetic", decidedBy: userId, decidedAt: new Date(), ...signed } });
    expect(await transact(tx => claimPermission(tx, scope, selection, id))).toBe(true);
    expect(await db.scopedPermission.findUniqueOrThrow({ where: { decisionId: id } })).toMatchObject({
      companyId: seed.companyId, agentId, toolName: "browser.read", origin: "https://example.org",
      policyEpoch: BigInt(scope.policyRevision), decidedChannel: "desktop", clientId: signed.decidedClientId,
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

  describe("revoke counter of one user", () => {
    const settled = async (work: Promise<unknown>, ms = 300) =>
      Promise.race([work.then(() => true), new Promise<false>(r => setTimeout(() => r(false), ms))]);
    async function people() {
      const { buildApprovalStamp } = await import("../../modules/approval/exact-action");
      const policy = await import("../../modules/approval/scoped-policy");
      const { listSitePermissions } = await import("../../modules/approval/site-inventory");
      const ids = [randomUUID(), randomUUID()] as const;
      for (const id of ids) {
        await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role: "ADMIN", emailVerifiedAt: new Date() } });
        await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
      }
      const runId = await seedRun(db, seed, "RUNNING");
      const decide = async (id: string, duration = "always", surface: "desktop" | "phone" = "desktop") => {
        const target = { tenantId: seed.tenantId, userId: id, companyId: seed.companyId, agentId, runId, planVersion: 1 };
        const scope = { ...target, authorizationRevision: await transact(tx => policy.observePermissionRole(tx, target)),
          policyRevision: (await epoch())!, role: "ADMIN", toolName: "browser.read", origin: "https://example.org",
          mode: "auto", baseline: "inherit", restriction: "inherit", costMicros: 0, thresholdMicros: 1 };
        const selection = { duration, surface, actionHash: "v1:" + "3".repeat(64), expiresAt: Date.now() + 600_000 };
        const signed = await signedWith(db, { tenantId: seed.tenantId, userId: id }, surface);
        // The database clock, like the decide route.
        const [{ now }] = await db.$queryRaw<[{ now: Date }]>`SELECT clock_timestamp() AS now`;
        const row = await db.approval.create({ data: { ...buildApprovalStamp(policy.permissionAction(scope, selection)), runId,
          type: "INPUT", status: "APPROVED", description: "Synthetic", decidedBy: id, decidedAt: now, ...signed } });
        return { scope, id: row.id, claim: () => transact(tx => policy.claimPermission(tx, scope, selection, row.id)) };
      };
      const save = async (id: string) => {
        const p = await decide(id);
        expect(await p.claim()).toBe(true);
        return p;
      };
      const works = (p: { scope: unknown; id: string }) => transact(tx => policy.checkPermission(tx, p.scope, p.id));
      const revoke = (user: string, id: string) =>
        transact(tx => policy.revokePermission(tx, { tenantId: seed.tenantId, userId: user }, id));
      const listed = async (user: string) => (await transact(tx =>
        listSitePermissions(tx, { tenantId: seed.tenantId, userId: user }))).entries.map(e => e.decisionId).sort();
      return { policy, a: ids[0], b: ids[1], decide, save, works, revoke, listed };
    }

    it("ends every saved permission of the user who revokes and nobody else's", async () => {
      const { a, b, save, works, revoke, listed } = await people();
      const [a1, a2, b1] = [await save(a), await save(a), await save(b)];
      expect([await works(a1), await works(a2), await works(b1)]).toEqual([true, true, true]);
      expect(await listed(a)).toEqual([a1.id, a2.id].sort());
      const before = await epoch();
      // Another user can neither revoke it nor move its owner's counter.
      expect(await revoke(b, a1.id)).toBe(false);
      expect(await works(a2)).toBe(true);
      expect(await revoke(a, a1.id)).toBe(true);
      expect([await works(a1), await works(a2), await works(b1)]).toEqual([false, false, true]);
      expect([await listed(a), await listed(b)]).toEqual([[], [b1.id]]);
      expect(await epoch()).toBe(before); // the tenant-wide counter does not move
      const a3 = await save(a);
      expect(await works(a3)).toBe(true); // a new grant works again
      expect(await listed(a)).toEqual([a3.id]);
    });

    it("falls with the key it was given with: the answer that waits, and the saved permission", async () => {
      const { a, b, decide, save, works } = await people();
      const [saved, waiting, theirs] = [await save(a), await decide(a), await save(b)];
      expect(await works(saved)).toBe(true);
      await db.executorCredential.updateMany({ where: { tenantId: seed.tenantId, userId: a }, data: { revokedAt: new Date() } });
      expect(await waiting.claim()).toBe(false);
      expect(await db.approval.findUniqueOrThrow({ where: { id: waiting.id } })).toMatchObject({ consumedAt: null });
      expect([await works(saved), await works(theirs)]).toEqual([false, true]);
      const again = await save(a); // answered on a computer that is still connected
      expect(await works(again)).toBe(true);

      // A phone set up again under the same name has another key: the permission of the first one stays over.
      const phone = await decide(a, "task", "phone");
      expect([await phone.claim(), await works(phone)]).toEqual([true, true]);
      const { decidedClientId } = await db.approval.findUniqueOrThrow({ where: { id: phone.id } });
      const old = await db.deviceCredential.findFirstOrThrow({ where: { tenantId: seed.tenantId, deviceId: decidedClientId! } });
      await db.deviceCredential.updateMany({ where: { tenantId: seed.tenantId, deviceId: decidedClientId! }, data: { revokedAt: new Date() } });
      await db.deviceCredential.create({ data: { ...old, publicKey: "04" + randomBytes(64).toString("hex"), challengeHash: randomBytes(32).toString("hex"),
        keyId: randomUUID(), revokedAt: null, authorizedAt: new Date(), enrolledAt: new Date(), validUntil: new Date(Date.now() + 60_000) } });
      expect(await works(phone)).toBe(false);
    });

    it("refuses a permission decided before the revoke and claimed after it", async () => {
      const { a, b, decide, save, works, revoke } = await people();
      const saved = await save(a);
      const [late, once, other] = [await decide(a), await decide(a, "once"), await decide(b)];
      expect(await revoke(a, saved.id)).toBe(true);
      expect(await late.claim()).toBe(false);
      // Refused before it is spent, and nothing was stored.
      expect(await db.approval.findUniqueOrThrow({ where: { id: late.id } })).toMatchObject({ consumedAt: null });
      expect(await db.scopedPermission.findUnique({ where: { decisionId: late.id } })).toBeNull();
      // A one-shot decision is not a saved permission; the other user is untouched.
      expect(await once.claim()).toBe(true);
      expect(await other.claim()).toBe(true);
      expect(await works(other)).toBe(true);
    });

    it("orders a revoke and a use at the same moment", async () => {
      const { policy, a, b, decide, save, works, revoke } = await people();
      // A call that is already running keeps its answer; the revoke waits for it and then ends everything.
      const [p, q, theirs] = [await save(a), await save(a), await save(b)];
      const letSchemaGo = await holdSchema(db); // others read the same tables while these transactions are open
      try {
        let revoking!: Promise<boolean>;
        await transact(async tx => {
          expect(await policy.checkPermission(tx, q.scope, q.id)).toBe(true);
          revoking = revoke(a, p.id);
          expect(await settled(revoking)).toBe(false);
          expect(await works(theirs)).toBe(true);
        });
        expect(await revoking).toBe(true);
        expect([await works(p), await works(q), await works(theirs)]).toEqual([false, false, true]);

        // The other way round: a check or a claim that meets an open revoke waits and is refused.
        const [r, s, open] = [await save(a), await save(a), await decide(a)];
        let checking!: Promise<boolean>;
        let claiming!: Promise<boolean>;
        await transact(async tx => {
          expect(await policy.revokePermission(tx, { tenantId: seed.tenantId, userId: a }, r.id)).toBe(true);
          checking = works(s);
          claiming = open.claim();
          expect(await settled(Promise.race([checking, claiming]))).toBe(false);
        });
        expect([await checking, await claiming]).toEqual([false, false]);
      } finally { await letSchemaGo(); }

      // Raced freely, nothing survives and nothing deadlocks.
      for (let i = 0; i < 5; i++) {
        const [x, y] = [await save(a), await save(a)];
        const [revoked] = await Promise.all([revoke(a, x.id), works(x), works(y)]);
        expect(revoked).toBe(true);
        expect([await works(x), await works(y)]).toEqual([false, false]);
      }
    });

    it("keeps a row from before the counter until its user's first revoke", async () => {
      const { a, save, works, revoke, listed } = await people();
      const [old, second] = [await save(a), await save(a)];
      const key = { tenantId_userId: { tenantId: seed.tenantId, userId: a } };
      // The state right after the migration: column default 1, no counter row.
      await db.permissionRevokeEpoch.delete({ where: key });
      expect((await db.scopedPermission.findUniqueOrThrow({ where: { decisionId: old.id } })).revokeEpoch).toBe(1n);
      expect(await listed(a)).toEqual([old.id, second.id].sort());
      expect(await works(old)).toBe(true);
      await db.permissionRevokeEpoch.delete({ where: key });
      expect(await revoke(a, second.id)).toBe(true);
      expect((await db.permissionRevokeEpoch.findUniqueOrThrow({ where: key })).epoch).toBe(2n);
      expect(await works(old)).toBe(false);
      expect(await listed(a)).toEqual([]);
    });
  });
});
