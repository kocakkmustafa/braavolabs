import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as protocol from "../../../../braavo-core/src/device-pairing";
import { enrollmentInput, type Scope } from "../../modules/device-pairing/contract";
import { pairingService } from "../../modules/device-pairing/service";
import { runWithTenant } from "../../lib/tenant-context";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("G05 shared credential storage", () => {
  let db: ReturnType<typeof makeClient>;
  let store: typeof import("../../lib/device-credential-store").deviceCredentialStore;
  let tenantId: string;
  let other: string;
  let userId: string;
  let peer: string;
  beforeAll(async () => {
    ({ deviceCredentialStore: store } = await import("../../lib/device-credential-store"));
    db = makeClient();
    const { seedTenant } = await import("./db-harness");
    tenantId = (await seedTenant(db, "pair")).tenantId;
    other = (await seedTenant(db, "other")).tenantId;
    userId = randomUUID();
    peer = randomUUID();
    await db.user.createMany({ data: [userId, peer].map(id => ({ id, tenantId, email: id + "@example.invalid" })) });
  });
  afterAll(async () => {
    await dropTenants(db, [tenantId, other]);
    await db.$disconnect();
  });

  const keys = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  async function fixture(age = 0) {
    const scope: Scope = { tenantId, userId, sessionId: randomUUID() };
    const phone = randomUUID();
    const binding = { deviceId: randomUUID(), keyId: randomUUID() };
    const now = Date.now() - age;
    const adapter = store(scope, phone);
    const service = pairingService(protocol, adapter, () => now);
    const result = await service("issue", scope, {});
    if (!("qrText" in result.body)) throw new Error("issue failed " + result.status);
    const { qrText } = result.body;
    const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
    const pair = await keys();
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const message = new TextEncoder().encode(enrollmentInput(scope, challengeHash, binding));
    const sign = async (key = pair.privateKey) => Buffer.from(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, key, message)).toString("base64url");
    const body = { ...binding, qrText, confirmed: true, signature: await sign() };
    // Schema owner emulates the independent provisioning authority. No runtime write API.
    const data = { ...scope, ...binding, phoneSession: phone, challengeHash, publicKey,
      authorizedAt: new Date(now), validUntil: new Date(now + 120000) };
    const provision = () => db.deviceCredential.create({ data });
    const enroll = () => service("enroll", scope, body);
    const challenge = () => db.pairingChallenge.findUniqueOrThrow({ where: { challengeHash } });
    return { scope, adapter, phone, binding, service, data, body, challenge, provision, enroll, sign };
  }

  it("consumes once under contention and permanently retires the exact key", () => runWithTenant(tenantId, async () => {
    const f = await fixture();
    expect((await f.enroll()).status).toBe(403);
    await f.provision();
    expect(await f.adapter.list(f.scope)).toEqual([]);
    expect((await Promise.all([f.enroll(), f.enroll()])).map(r => r.status).sort()).toEqual([200, 403]);
    const enrolled = await db.deviceCredential.findUniqueOrThrow({ where: { publicKey: f.data.publicKey } });
    expect(enrolled.enrolledAt).not.toBeNull();
    expect((await f.challenge()).consumedAt).toEqual(enrolled.enrolledAt);
    expect((await f.adapter.activeKey(f.scope, f.binding))?.type).toBe("public");
    const remote = { ...f.scope, sessionId: randomUUID() };
    const peerScope = { ...remote, userId: peer };
    expect(await store(peerScope).list(peerScope)).toEqual([]);
    expect(await store(peerScope).revoke(peerScope, f.binding)).toBe(false);
    expect(await store(remote).list(remote)).toContainEqual(f.binding);
    expect(await store(remote).revoke(remote, f.binding)).toBe(true);
    expect(await f.adapter.activeKey(f.scope, f.binding)).toBeNull();
    expect(await f.adapter.revoke(f.scope, f.binding)).toBe(false);
    expect((await f.enroll()).status).toBe(403);
    await expect(db.deviceCredential.create({ data: { ...f.data, keyId: randomUUID(),
      challengeHash: "a".repeat(64) } })).rejects.toMatchObject({ code: "P2002" });
    await expect(db.deviceCredential.update({ where: { publicKey: f.data.publicKey },
      data: { revokedAt: null } })).rejects.toThrow(/immutable device identity/);
  }));

  it("rejects scope, session, proof, record and key substitution before consumption", () => runWithTenant(tenantId, async () => {
    const f = await fixture();
    await f.provision();
    const { scope, binding, data, adapter } = f;
    await expect(runWithTenant(other, () => adapter.list(scope))).rejects.toThrow(/scope/);
    for (const changed of [{ ...scope, userId: peer }, { ...scope, sessionId: randomUUID() }]) {
      expect(await store(changed, f.phone).find(changed, data.challengeHash)).toBeNull();
    }
    for (const wrong of [undefined, scope.sessionId, randomUUID()]) {
      expect(await store(scope, wrong).candidate(scope, binding)).toBeNull();
    }
    const wrong = await keys();
    expect((await f.service("enroll", scope, { ...f.body, signature: await f.sign(wrong.privateKey) })).status).toBe(403);
    const record = (await adapter.find(scope, data.challengeHash))!;
    const key = (await adapter.candidate(scope, binding))!;
    expect(await adapter.consumeAndEnroll(record, binding, wrong.publicKey)).toBe(false);
    expect(await adapter.consumeAndEnroll({ ...record, issuedAtMs: record.issuedAtMs - 1 }, binding, key)).toBe(false);
    await db.deviceCredential.update({ where: { publicKey: data.publicKey }, data: { revokedAt: new Date() } });
    expect(await adapter.consumeAndEnroll(record, binding, key)).toBe(false);
    expect((await f.challenge()).consumedAt).toBeNull();
  }));

  it("rejects a short expired delegation even with a live challenge", () => runWithTenant(tenantId, async () => {
    const f = await fixture(5000);
    await db.deviceCredential.create({ data: { ...f.data, validUntil: new Date(f.data.authorizedAt.getTime() + 10) } });
    expect((await f.enroll()).status).toBe(403);
    expect((await f.challenge()).consumedAt).toBeNull();
  }));

  it("rejects expired grants even with a stale application clock", () => runWithTenant(tenantId, async () => {
    const f = await fixture(121000);
    await db.deviceCredential.create({ data: { ...f.data, authorizedAt: new Date(Date.now() - 2000),
      validUntil: new Date(Date.now() + 90000) } });
    expect((await f.enroll()).status).toBe(403);
    expect((await f.challenge()).consumedAt).toBeNull();
    expect(await f.adapter.activeKey(f.scope, f.binding)).toBeNull();
  }));

  it.skipIf(!hasRuntimeRoleDb)("denies self-provisioning and hides other tenants through RLS", () => runWithTenant(tenantId, async () => {
    const f = await fixture();
    const { tenantTx } = await import("../../lib/db");
    await expect(tenantTx(tx => tx.deviceCredential.create({ data: f.data }))).rejects.toThrow(/row-level security/);
    await f.provision();
    await runWithTenant(other, () => tenantTx(async tx => {
      expect(await tx.deviceCredential.count()).toBe(0);
      expect(await tx.pairingChallenge.count()).toBe(0);
    }));
  }));
});
