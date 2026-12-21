import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { completionKey, completionStatement, type Actor, type Outcome } from "../contract";

bindEnvToTestDb();

// BRA-424 KOD-09: the database store over schema batch 2, driven through the
// real service with ES256 signatures. Runs as the schema owner and, in the
// second CI step, as the restricted runtime role aicos_app, where the table
// is read-only and written only by the two SECURITY DEFINER functions.
describe.skipIf(!hasTestDb)("coding completion database store", () => {
  let db: PrismaClient;
  let svc: typeof import("../service");
  let store: typeof import("../prisma-store").prismaCodingCompletionStore;
  let lib: typeof import("../../../lib/db");
  let ctx: typeof import("../../../lib/tenant-context");
  const tenants: string[] = [];
  let actor: Actor;
  let foreign: Actor;
  const pc1 = randomUUID();
  const pc2 = randomUUID();
  const keys: Record<string, { keyId: string; sign: (s: string) => Promise<string> }> = {};
  const fresh = () => randomBytes(24).toString("base64url");
  const workHash = createHash("sha256").update("closure", "utf8").digest("hex");

  async function keyPair() {
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
    const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
      k.privateKey, new TextEncoder().encode(input))).toString("base64url");
    return { publicKey, sign };
  }

  async function user(tenantId: string) {
    const id = randomUUID();
    await db.user.create({ data: { tenantId, id, role: "ADMIN", email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    return id;
  }

  beforeAll(async () => {
    db = makeClient();
    svc = await import("../service");
    ({ prismaCodingCompletionStore: store } = await import("../prisma-store"));
    lib = await import("../../../lib/db");
    ctx = await import("../../../lib/tenant-context");
    const a = await seedTenant(db, "kod09");
    const b = await seedTenant(db, "kod09f");
    tenants.push(a.tenantId, b.tenantId);
    actor = { tenantId: a.tenantId, userId: await user(a.tenantId) };
    foreign = { tenantId: b.tenantId, userId: await user(b.tenantId) };
    for (const [computerId, keyId] of [[pc1, "k1"], [pc2, "k2"]] as const) {
      const k = await keyPair();
      await db.executorCredential.create({ data: { computerId, tenantId: actor.tenantId, userId: actor.userId, keyId, publicKey: k.publicKey } });
      keys[computerId] = { keyId, sign: k.sign };
    }
  });

  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  const deps = () => ({ store });
  const keyFor = (attempt: string, device = pc1) => completionKey({ account: actor.userId, device, run: "run_1", attempt });
  async function attest(attempt: string, o: { outcome?: Outcome; computerId?: string } = {}) {
    const computerId = o.computerId ?? pc1;
    const b = { key: keyFor(attempt, computerId), outcome: o.outcome ?? "completed" as Outcome, workHash, computerId,
      keyId: keys[computerId].keyId, issuedAtMs: Date.now() };
    return svc.attestCompletion(deps(), actor, { ...b, signature: await keys[computerId].sign(completionStatement.attest(actor, b)) });
  }
  async function lookup(key: string, computerId = pc1) {
    const b = { key, computerId, keyId: keys[computerId].keyId, issuedAtMs: Date.now() };
    return svc.lookupCompletion(deps(), actor, { ...b, signature: await keys[computerId].sign(completionStatement.lookup(actor, b)) });
  }
  async function deliver(key: string, receipt: string, computerId = pc1) {
    const b = { key, receipt, computerId, keyId: keys[computerId].keyId, issuedAtMs: Date.now() };
    return svc.deliverCompletion(deps(), actor, { ...b, signature: await keys[computerId].sign(completionStatement.deliver(actor, b)) });
  }
  const audit = (attempt: string) => db.activityLog.findMany({
    where: { tenantId: actor.tenantId, resource: "coding_completion", resourceId: "run_1:" + attempt }, orderBy: { createdAt: "asc" } });

  it("attests once, looks up, delivers once and never again", async () => {
    const first = await attest("a1");
    expect(first?.outcome).toBe("completed");
    const receipt = first!.receipt!.receipt;
    expect(receipt).toMatch(/^[A-Za-z0-9_-]{32}$/);
    // Same statement again: same receipt, no second row or audit.
    expect((await attest("a1"))?.receipt?.receipt).toBe(receipt);
    // A different terminal statement for the same attempt is refused.
    expect(await attest("a1", { outcome: "failed" })).toBeNull();
    expect(await lookup(keyFor("a1"))).toEqual({ kind: "coding.completed.v1", key: keyFor("a1"), receipt });
    const row = await db.codingCompletionAttestation.findUniqueOrThrow({
      where: { tenantId_account_run_attempt: { tenantId: actor.tenantId, account: actor.userId, run: "run_1", attempt: "a1" } } });
    expect(row.expiresAt.getTime() - row.attestedAt.getTime()).toBe(24 * 60 * 60 * 1000);
    expect(await deliver(keyFor("a1"), "x".repeat(32))).toBeNull();
    expect(await deliver(keyFor("a1"), receipt)).toEqual({ kind: "coding.delivered.v1", key: keyFor("a1"), receipt });
    expect(await deliver(keyFor("a1"), receipt)).toBeNull();
    expect(await lookup(keyFor("a1"))).toBeNull();
    const log = await audit("a1");
    expect(log.map(l => l.action)).toEqual(["coding.completion.attested", "coding.completion.delivered"]);
    expect(JSON.stringify(log.map(l => l.details))).not.toContain(receipt);
  });

  it("refuses a second device, a failed outcome, another tenant and a revoked key", async () => {
    const done = await attest("a2");
    const receipt = done!.receipt!.receipt;
    // pc2 signs for its own key naming pc1's attempt: no match.
    expect(await deliver(keyFor("a2", pc2), receipt, pc2)).toBeNull();
    expect(await store.consume(actor, { account: actor.userId, run: "run_1", attempt: "a2", receipt, computerId: pc2, keyId: "k2" })).toBeNull();
    expect(await store.consume(actor, { account: actor.userId, run: "run_1", attempt: "a2", receipt, computerId: pc1, keyId: "k2" })).toBeNull();
    // Bound to another tenant (same user id, so the store's own account
    // check passes and the database decides): nothing is visible or spent.
    const elsewhere = { tenantId: foreign.tenantId, userId: actor.userId };
    expect(await store.find(elsewhere, actor.userId, "run_1", "a2")).toBeNull();
    expect(await store.consume(elsewhere, { account: actor.userId, run: "run_1", attempt: "a2", receipt, computerId: pc1, keyId: "k1" })).toBeNull();
    expect(await store.liveKey(elsewhere, pc1, "k1")).toBeNull();
    expect(await store.liveKey(foreign, pc1, "k1")).toBeNull();
    expect(await store.attest(foreign, { tenantId: foreign.tenantId, account: foreign.userId, run: "run_1", attempt: "f1",
      computerId: pc1, keyId: "k1", outcome: "completed", workHash, receipt: fresh() }, 60_000)).toBeNull();

    const failed = await attest("a3", { outcome: "failed" });
    expect(failed).toEqual({ outcome: "failed", receipt: null });
    const stored = await store.find(actor, actor.userId, "run_1", "a3");
    expect(await store.consume(actor, { account: actor.userId, run: "run_1", attempt: "a3", receipt: stored!.receipt, computerId: pc1, keyId: "k1" })).toBeNull();

    // A malformed computer id is a refusal, not a cast error.
    expect(await store.liveKey(actor, "not-a-uuid", "k1")).toBeNull();

    await db.executorCredential.update({ where: { computerId: pc2 }, data: { revokedAt: new Date() } });
    expect(await store.liveKey(actor, pc2, "k2")).toBeNull();
    expect(await store.attest(actor, { tenantId: actor.tenantId, account: actor.userId, run: "run_1", attempt: "r1",
      computerId: pc2, keyId: "k2", outcome: "completed", workHash, receipt: fresh() }, 60_000)).toBeNull();
    // The receipt from pc1 still delivers once.
    expect(await deliver(keyFor("a2"), receipt)).not.toBeNull();
  });

  it("refuses an expired receipt on the database clock", async () => {
    const receipt = fresh();
    const out = await store.attest(actor, { tenantId: actor.tenantId, account: actor.userId, run: "run_1", attempt: "e1",
      computerId: pc1, keyId: "k1", outcome: "completed", workHash, receipt }, 1);
    expect(out?.created).toBe(true);
    await new Promise(r => setTimeout(r, 20));
    expect(await store.consume(actor, { account: actor.userId, run: "run_1", attempt: "e1", receipt, computerId: pc1, keyId: "k1" })).toBeNull();
  });

  it("delivers exactly once under concurrent consumers", async () => {
    const done = await attest("c1");
    const receipt = done!.receipt!.receipt;
    const q = { account: actor.userId, run: "run_1", attempt: "c1", receipt, computerId: pc1, keyId: "k1" };
    const results = await Promise.all(Array.from({ length: 6 }, () => store.consume(actor, q)));
    expect(results.filter(Boolean)).toHaveLength(1);
    expect((await audit("c1")).filter(l => l.action === "coding.completion.delivered")).toHaveLength(1);
  });

  it.skipIf(!hasRuntimeRoleDb)("the runtime role reads the table but never writes it directly", async () => {
    const attempt = "w1";
    await attest(attempt);
    const write = (sql: (tx: Parameters<Parameters<typeof lib.tenantTx>[0]>[0]) => Promise<unknown>) =>
      ctx.runWithTenant(actor.tenantId, () => lib.tenantTx(sql));
    expect(await write(tx => tx.$queryRaw<{ u: string }[]>`SELECT current_user::text AS u`)).toEqual([{ u: "aicos_app" }]);
    expect(await store.find(actor, actor.userId, "run_1", attempt)).not.toBeNull();
    await expect(write(tx => tx.$executeRaw`UPDATE coding_completion_attestations SET delivered_at = clock_timestamp(),
      delivered_by = computer_id WHERE tenant_id = ${actor.tenantId} AND attempt = ${attempt}`)).rejects.toThrow(/written by its definers only/);
    await expect(write(tx => tx.$executeRaw`DELETE FROM coding_completion_attestations WHERE tenant_id = ${actor.tenantId}`)).rejects.toThrow(/written by its definers only/);
    await expect(write(tx => tx.$executeRaw`INSERT INTO coding_completion_attestations (tenant_id, account, run, attempt,
      computer_id, key_id, outcome, work_hash, receipt, attested_at, expires_at) VALUES (${actor.tenantId}, ${actor.userId},
      'run_1', 'w2', ${pc1}::uuid, 'k1', 'completed', ${workHash}, ${fresh()}, now(), now() + interval '1 hour')`)).rejects.toThrow(/written by its definers only/);
    const row = await store.find(actor, actor.userId, "run_1", attempt);
    expect(row?.deliveredAt).toBeNull();
  });

  it("removes a user's attestations with the user (cascade), also as the runtime role", async () => {
    const id = await user(actor.tenantId);
    const k = await keyPair();
    const computerId = randomUUID();
    await db.executorCredential.create({ data: { computerId, tenantId: actor.tenantId, userId: id, keyId: "kz", publicKey: k.publicKey } });
    const who = { tenantId: actor.tenantId, userId: id };
    expect((await store.attest(who, { tenantId: who.tenantId, account: id, run: "run_z", attempt: "z1", computerId, keyId: "kz",
      outcome: "completed", workHash, receipt: fresh() }, 60_000))?.created).toBe(true);
    // Deleted through the application client (aicos_app in the second CI
    // step): the cascade runs as the table owner and passes the guard.
    await ctx.runWithTenant(actor.tenantId, () => lib.tenantTx(tx => tx.user.delete({ where: { id } })));
    expect(await db.codingCompletionAttestation.count({ where: { account: id } })).toBe(0);
  });
});
