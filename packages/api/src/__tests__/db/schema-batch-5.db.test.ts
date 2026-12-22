import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// Shared schema batch 5: what needs the real restricted pairing executor or two concurrent
// transactions. Pairing facts are seeded as the owner with triggers off; nothing else is faked.
// Everything provable under one role is in packages/db/tests/rls/52_schema_batch_5.test.sql.
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
const hex = () => (randomUUID() + randomUUID()).replace(/-/g, "");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const bind = async (tx: Tx, tenantId: string) => {
  await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
};

describe.skipIf(!hasTestDb || !pairingUrl)("KOD-07 artifact review as the pairing executor", () => {
  const db = makeClient();
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } }, transactionOptions: { maxWait: 15_000, timeout: 25_000 } });
  const tenants: string[] = [];
  type Seed = Awaited<ReturnType<typeof seed>>;
  const bound = <T,>(tenantId: string, action: (tx: Tx) => Promise<T>) => pairing.$transaction(async tx => {
    await bind(tx, tenantId);
    return action(tx);
  });

  async function seed() {
    const base = await seedTenant(db, "sb5");
    const { tenantId } = base;
    tenants.push(tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const runId = await seedRun(db, base, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { tenantId, ownerUserId: userId } });
    const owner = "ps-o-" + randomUUID(), phone = "ps-f-" + randomUUID();
    const key = "04" + hex() + hex(), device = "phone:" + randomUUID(), keyRef = "key:" + randomUUID();
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${owner}, ${tenantId}, ${userId}, 'owner', now() - interval '5 minutes', now() + interval '1 hour'),
        (${phone}, ${tenantId}, ${userId}, 'phone', now() - interval '5 minutes', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id)
        VALUES (${key}, ${tenantId}, ${userId}, ${owner}, ${phone}, ${hex()}, ${device}, ${keyRef},
        now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', ${hex()})`,
    ]);
    return { ...base, userId, runId, owner, phone, key, device, keyRef };
  }

  const authority = (tx: Tx, s: Seed, over: Partial<Record<"tenant" | "user" | "owner" | "phone" | "device" | "keyRef" | "run", string>> = {}) =>
    tx.$queryRaw<{ public_key: string; stamp: Date; until: Date }[]>`SELECT * FROM lock_artifact_review(${over.run ?? s.runId}, ${over.tenant ?? s.tenantId},
      ${over.user ?? s.userId}, ${over.owner ?? s.owner}, ${over.phone ?? s.phone}, ${over.device ?? s.device}, ${over.keyRef ?? s.keyRef})`;
  const draft = (s: Seed, text: string, revision: string = randomUUID()) => ({ tenantId: s.tenantId, userId: s.userId, runId: s.runId, sessionId: s.owner,
    draftSessionId: "cli-session", kind: "PLAN", revision, digest: sha(text), clearedText: text });
  const live = (tx: Tx, s: Seed) => tx.$queryRaw<{ revision: string; cleared_text: string; draft_session_id: string }[]>`
    SELECT kind, draft_session_id, revision::text, digest, cleared_text FROM artifact_drafts
    WHERE run_id = ${s.runId} AND tenant_id = ${s.tenantId} AND user_id = ${s.userId} AND session_id = ${s.owner} AND aborted_at IS NULL FOR SHARE`;
  const abort = (tx: Tx, s: Seed, revision: string) => tx.$executeRaw`UPDATE artifact_drafts SET aborted_at = clock_timestamp(), cleared_text = NULL
    WHERE revision = ${revision}::uuid AND run_id = ${s.runId} AND tenant_id = ${s.tenantId} AND user_id = ${s.userId} AND session_id = ${s.owner} AND aborted_at IS NULL`;

  let s: Seed;
  let other: Seed;
  beforeAll(async () => { s = await seed(); other = await seed(); });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), pairing.$disconnect()]);
  });

  it("locks the authority for exactly the bound person, sessions, device and run", async () => {
    await bound(s.tenantId, async tx => {
      const [row] = await authority(tx, s);
      expect(row).toMatchObject({ public_key: s.key });
      expect(row!.until.getTime()).toBeGreaterThan(row!.stamp.getTime());
      for (const over of [{ user: other.userId }, { owner: s.phone }, { phone: s.owner }, { phone: other.phone }, { device: other.device },
        { keyRef: other.keyRef }, { run: other.runId }, { tenant: other.tenantId }]) expect(await authority(tx, s, over)).toEqual([]);
    });
    expect(await bound(other.tenantId, tx => authority(tx, s))).toEqual([]);
    // The owner role is not the pairing executor.
    expect(await db.$transaction(async tx => { await bind(tx, s.tenantId); return authority(tx, s); })).toEqual([]);
  });

  it("publishes, previews, decides and reads the outcome with only its grants", async () => {
    const text = "Complete plan for the phone. ğ";
    const id = randomUUID();
    const ref = hex().slice(0, 32);
    await bound(s.tenantId, async tx => {
      expect(await authority(tx, s)).toHaveLength(1);
      await tx.artifactDraft.create({ data: draft(s, text) });
      const [d] = await live(tx, s);
      expect(d).toMatchObject({ cleared_text: text, draft_session_id: "cli-session" });
      await tx.reviewSubject.createMany({ data: [{ ref, tenantId: s.tenantId, userId: null, domain: "approval", subject: id }], skipDuplicates: true });
      expect((await tx.reviewSubject.findUniqueOrThrow({ where: { tenantId_domain_subject: { tenantId: s.tenantId, domain: "approval", subject: id } } })).ref).toBe(ref);
      await tx.artifactReview.create({ data: { id, runId: s.runId, tenantId: s.tenantId, userId: s.userId, refs: {}, revision: d!.revision,
        actionHash: "v1:" + hex(), nonce: hex(), expiresAt: new Date(Date.now() + 60_000) } });
    });
    await bound(s.tenantId, tx => tx.artifactReview.update({ where: { id, tenantId: s.tenantId }, data: { reviewedAt: new Date() } }));
    const audited = (tenantId = s.tenantId, actor = s.userId) => bound(tenantId, async tx =>
      (await tx.$queryRaw<{ ok: boolean }[]>`SELECT artifact_decision_audited(${s.tenantId}, ${actor}, ${ref}) AS ok`)[0]!.ok);
    expect(await audited()).toBe(false);
    await bound(s.tenantId, async tx => {
      await tx.artifactReview.update({ where: { id, tenantId: s.tenantId, closedAt: null }, data: { decision: "APPROVED", receiptRef: hex(), closedAt: new Date() } });
      await tx.activityLog.create({ data: { tenantId: s.tenantId, actor: s.userId, resource: "artifact_review", resourceId: ref, action: "artifact.decided" }, select: { id: true } });
    });
    expect(await audited()).toBe(true);
    expect(await audited(other.tenantId)).toBe(false);
    expect(await audited(s.tenantId, other.userId)).toBe(false);
    expect(await bound(s.tenantId, async tx => abort(tx, s, (await live(tx, s))[0]!.revision))).toBe(1);
    expect(await bound(s.tenantId, tx => live(tx, s))).toEqual([]);
  });

  it("gives another tenant, the runtime role and wider statements nothing", async () => {
    const revision = randomUUID();
    await bound(s.tenantId, tx => tx.artifactDraft.create({ data: draft(s, "one", revision) }));
    expect(await bound(other.tenantId, tx => tx.artifactDraft.count())).toBe(0);
    expect(await bound(other.tenantId, tx => tx.artifactReview.count())).toBe(0);
    await expect(bound(other.tenantId, tx => tx.artifactDraft.create({ data: draft(s, "two") }))).rejects.toThrow();
    await expect(bound(s.tenantId, tx => tx.artifactDraft.deleteMany({ where: { tenantId: s.tenantId } }))).rejects.toThrow(/denied/);
    await expect(bound(s.tenantId, tx => tx.artifactDraft.updateMany({ where: { tenantId: s.tenantId }, data: { kind: "SPEC" } }))).rejects.toThrow(/denied/);
    await expect(bound(s.tenantId, tx => tx.reviewSubject.updateMany({ where: { tenantId: s.tenantId }, data: { subject: "x" } }))).rejects.toThrow(/denied/);
    const runtime = process.env.TEST_RUNTIME_DATABASE_URL;
    if (runtime) {
      const app = new PrismaClient({ datasources: { db: { url: runtime } } });
      try {
        await app.$transaction(async tx => {
          await bind(tx, s.tenantId);
          expect(await tx.artifactDraft.count()).toBe(0);
          expect(await tx.artifactReview.count()).toBe(0);
          expect(await tx.reviewSubject.count()).toBe(0);
        });
        await expect(app.$transaction(async tx => { await bind(tx, s.tenantId); return authority(tx, s); })).rejects.toThrow(/denied/);
      } finally { await app.$disconnect(); }
    }
    await bound(s.tenantId, tx => abort(tx, s, revision));
  });

  it("lets one of two publishers win and holds a replacement until the decision commits", async () => {
    const results = await Promise.allSettled(["a", "b"].map(t => bound(s.tenantId, tx => tx.artifactDraft.create({ data: draft(s, t) }))));
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [d] = await bound(s.tenantId, tx => live(tx, s));
    const order: string[] = [];
    let held!: () => void;
    const locked = new Promise<void>(resolve => { held = resolve; });
    const decision = bound(s.tenantId, async tx => {
      expect(await live(tx, s)).toHaveLength(1);
      held();
      await tx.$executeRaw`SELECT pg_sleep(0.4)`;
      order.push("decision");
    });
    await locked;
    const replace = bound(s.tenantId, async tx => { expect(await abort(tx, s, d!.revision)).toBe(1); order.push("replace"); });
    await Promise.all([decision, replace]);
    expect(order).toEqual(["decision", "replace"]);
  });
});
