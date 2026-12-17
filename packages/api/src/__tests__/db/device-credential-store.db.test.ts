import { delegationService, ownerPurpose } from "../../modules/device-pairing/delegation";
import { delegatedEnrollment } from "../../modules/device-pairing/delegated-enrollment";
import { fingerprint, possessionInput } from "../../modules/device-pairing/delegation-contract";
import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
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
  async function fixture(age = 0, sessions?: { owner: Scope; mobile: Scope }) {
    const scope: Scope = sessions?.owner ?? { tenantId, userId, sessionId: randomUUID() };
    const phone = sessions?.mobile.sessionId ?? randomUUID();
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
    return { scope, adapter, phone, binding, service, data, body, challenge, provision, enroll, sign, pair };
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

  // The isolated schema owner stands in for an independent authority only.
  async function events(hash: string) {
    const resourceId = createHash("sha256").update("braavo.audit.pairing.v1:" + hash).digest("hex");
    const rows = await db.activityLog.findMany({ where: { resourceId, resource: "device_pairing" } });
    for (const row of rows) expect(row).toMatchObject({ tenantId, actor: userId, details: {} });
    return rows.map(r => r.action).sort();
  }

  async function delegation(sessions?: { owner: Scope; mobile: Scope }) {
    const { pairingAuthority } = await import("../../lib/pairing-authority");
    const f = await fixture(0, sessions);
    const account = { userId, tenantId };
    const phone = { ...account, sessionId: f.phone };
    const base = { ...account, authenticatedAt: new Date(Date.now() - 5000), expiresAt: new Date(Date.now() + 120000) };
    if (!sessions) await db.pairingSession.createMany({ data: [
      { ...base, side: "phone", id: phone.sessionId }, { ...base, side: "owner", id: f.scope.sessionId },
    ] });
    const as = (actor: Scope) => pairingAuthority(actor, action => db.$transaction(action));
    const owner = as(f.scope);
    const mobile = as(phone);
    const request = delegationService(protocol, mobile.authority, mobile.store);
    const review = delegationService(protocol, owner.authority, owner.store);
    const { publicKey, challengeHash } = f.data;
    const begin = { ...f.binding, publicKey, qrText: f.body.qrText };
    const issued = await request("begin", undefined, begin);
    expect(issued.status).toBe(200);
    if (!("intentId" in issued.body)) throw new Error("no intent");
    const { intentId } = issued.body;
    expect((await request("begin", undefined, begin)).status).toBe(403);
    expect((await review("review", undefined, { challengeHash })).status).toBe(403);
    const signed = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, f.pair.privateKey,
      new TextEncoder().encode(possessionInput(intentId, challengeHash, { ...f.binding, publicKey })));
    const proof = { intentId, signature: Buffer.from(signed).toString("base64url") };
    expect((await request("prove", undefined, proof)).status).toBe(200);
    expect((await request("prove", undefined, proof)).status).toBe(403);
    expect((await request("review", undefined, { challengeHash })).status).toBe(403);
    expect((await review("review", undefined, { challengeHash })).status).toBe(200);
    const row = (await owner.store.reviewed(f.scope, intentId))!;
    expect((await review("review", undefined, { challengeHash })).status).toBe(200);
    expect(await owner.store.reviewed(f.scope, intentId)).toEqual(row);
    const receipt = (decision: "APPROVE" | "DENY") => db.pairingReceipt.create({ data: {
      ...f.scope, id: randomUUID(), purposeHash: ownerPurpose(row, decision), verifiedAt: new Date(),
    } });
    const decide = (decision: "APPROVE" | "DENY") => review("decide", undefined,
      { intentId, decision, fingerprint: fingerprint(publicKey) });
    const enroll = () => delegatedEnrollment(protocol, mobile.enrollment)(undefined, f.body);
    return { ...f, phone, owner, mobile, decide, enroll, receipt, intentId, as, retry: () => request("begin", undefined, begin) };
  }

  it("binds fresh verified passwords to separate requests, review and logout", () => runWithTenant(tenantId, async () => {
    const { startPairingSession: start, resetWithRetirement, configurePairingSessions, bindPairingRequest: bind, confirmPairingDecision: confirm } =
      await import("../../modules/auth/pairing-sessions");
    const { revokeAllRefreshTokens } = await import("../../modules/auth/auth.service");
    const { hashPassword } = await import("../../modules/auth/password-hash");
    const account = { tenantId, userId };
    const password = randomUUID();
    const map = new WeakMap<Request, Scope>();
    const req = () => ({ auth: account }) as Request;
    let failAudit = false;
    let onLock: (() => void) | undefined;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    configurePairingSessions(action => db.$transaction(tx => action(new Proxy(tx, {
      get(target, property) {
        if (failAudit && property === "activityLog") return { create: async () => { throw new Error("audit failed"); } };
        if (onLock && property === "user") return { findFirst: async (args: any) => {
          onLock?.();
          onLock = undefined;
          await gate;
          return target.user.findFirst(args);
        } };
        return Reflect.get(target, property);
      },
    }))));
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "false");
    try {
      await expect(start(account, "owner", password)).rejects.toThrow("unavailable");
      vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
      await db.user.update({ where: { id: userId }, data: { passwordHash: await hashPassword(password, 4) } });
      expect(await start(account, "owner", password)).toBeNull();
      await db.user.update({ where: { id: userId }, data: { emailVerifiedAt: new Date() } });
      expect(await start(account, "owner", "wrong")).toBeNull();
      failAudit = true;
      await expect(start(account, "owner", password)).rejects.toThrow("audit failed");
      expect(await db.pairingSession.count({ where: account })).toBe(0);
      failAudit = false;
      const a = (await start(account, "owner", password))!;
      const b = (await start(account, "phone", password))!;
      const desktop = req();
      const phone = req();
      expect(a).not.toEqual(b);
      expect(await bind(map, desktop, "owner", a)).toBe(true);
      expect(await bind(map, phone, "phone", b)).toBe(true);
      expect(map.has(req())).toBe(false);
      const owner = map.get(desktop)!;
      const mobile = map.get(phone)!;
      expect(owner.sessionId).not.toEqual(a);
      expect(await bind(map, phone, "phone", a)).toBe(false);
      expect(map.has(phone)).toBe(false);
      expect(await bind(map, phone, "phone", mobile.sessionId)).toBe(false);
      await expect(runWithTenant(other, () => bind(map, phone, "phone", b))).rejects.toThrow("account");
      const f = await delegation({ owner, mobile });
      const body = { intentId: f.intentId, decision: "APPROVE", fingerprint: fingerprint(f.data.publicKey) };
      expect(await confirm(account, a, { ...body, fingerprint: "0".repeat(64) }, password)).toBe(false);
      expect(await confirm(account, b, body, password)).toBe(false);
      expect(await confirm(account, a, body, "wrong")).toBe(false);
      expect((await f.decide("APPROVE")).status).toBe(403);
      expect(await confirm(account, a, body, password)).toBe(true);
      expect(await confirm(account, a, body, password)).toBe(false);
      expect((await f.decide("DENY")).status).toBe(403);
      expect((await f.decide("APPROVE")).status).toBe(200);
      failAudit = true;
      await expect(resetWithRetirement(account, async tx => (await tx!.user.updateMany({
        where: { id: userId, tenantId }, data: { passwordHash: null },
      })).count)).rejects.toThrow("audit failed");
      failAudit = false;
      expect(await bind(map, desktop, "owner", a)).toBe(true);
      const locked = new Promise<void>(resolve => { onLock = resolve; });
      const pending = start(account, "phone", password);
      await locked;
      const logout = revokeAllRefreshTokens(userId);
      release();
      const late = (await pending)!;
      await logout;
      expect(await bind(map, phone, "phone", late)).toBe(false);
      expect(await db.pairingSession.count({ where: { ...account, revokedAt: null } })).toBe(0);
      expect(await bind(map, desktop, "owner", a)).toBe(false);
      expect(await bind(map, phone, "phone", b)).toBe(false);
      expect((await f.enroll()).status).toBe(403);
    } finally {
      vi.unstubAllEnvs();
      await db.user.update({ where: { id: userId }, data: { passwordHash: null, emailVerifiedAt: null } });
    }
  }), 15000);

  it("requires separate purpose-bound reauthentication and claims exactly once", () => runWithTenant(tenantId, async () => {
    const f = await delegation();
    expect((await f.decide("APPROVE")).status).toBe(403);
    const receipt = await f.receipt("APPROVE");
    expect((await f.decide("DENY")).status).toBe(403);
    expect((await Promise.all([f.decide("APPROVE"), f.decide("APPROVE")])).map(r => r.status).sort()).toEqual([200, 403]);
    expect((await db.pairingReceipt.findUniqueOrThrow({ where: { id: receipt.id } })).consumedAt).not.toBeNull();
    expect(await f.adapter.candidate(f.scope, f.binding)).toBeNull();
    expect(await f.as({ ...f.phone, userId: peer }).enrollment.phone(undefined)).toBeNull();
    expect(await f.owner.enrollment.phone(undefined)).toBeNull();
    const [one, two, retry] = await Promise.all([f.enroll(), f.enroll(), f.retry()]);
    expect(retry.status).toBe(403);
    const results = [one, two];
    expect(results.map(r => r.status).sort()).toEqual([200, 403]);
    expect((await f.challenge()).consumedAt).not.toBeNull();
    expect((await db.pairingIntent.findUniqueOrThrow({ where: { id: f.intentId } })).claimedAt).not.toBeNull();
    expect(await f.adapter.list(f.scope)).toContainEqual(f.binding);
    expect(await f.adapter.revoke(f.scope, f.binding)).toBe(true);
    expect(await events(f.data.challengeHash)).toEqual([
      "pairing.approve", "pairing.begin", "pairing.enroll", "pairing.issue",
      "pairing.prove", "pairing.review", "pairing.revoke",
    ]);
  }));

  it("denial consumes the receipt without creating a key", () => runWithTenant(tenantId, async () => {
    const f = await delegation();
    const receipt = await f.receipt("DENY");
    expect((await f.decide("DENY")).status).toBe(200);
    expect(await events(f.data.challengeHash)).toEqual([
      "pairing.begin", "pairing.deny", "pairing.issue", "pairing.prove", "pairing.review",
    ]);
    expect((await f.decide("DENY")).status).toBe(403);
    expect((await f.enroll()).status).toBe(403);
    expect(await db.deviceCredential.count({ where: { publicKey: f.data.publicKey } })).toBe(0);
    expect((await db.pairingReceipt.findUniqueOrThrow({ where: { id: receipt.id } })).consumedAt).not.toBeNull();
  }));

  it.each(["APPROVE", "DENY"] as const)("rolls back %s if audit fails", decision => runWithTenant(tenantId, async () => {
    const f = await delegation();
    const receipt = await f.receipt(decision);
    const { pairingAuthority } = await import("../../lib/pairing-authority");
    let attempted = false;
    const broken = pairingAuthority(f.scope, action => db.$transaction(tx => action(new Proxy(tx, {
      get(target, property) {
        if (property === "activityLog") return { create: async () => {
          attempted = true;
          throw new Error("synthetic audit failure");
        } };
        return Reflect.get(target, property);
      },
    }))));
    const decide = delegationService(protocol, broken.authority, broken.store);
    expect((await decide("decide", undefined, { intentId: f.intentId, decision,
      fingerprint: fingerprint(f.data.publicKey) })).status).toBe(503);
    expect(attempted).toBe(true);
    expect((await db.pairingReceipt.findUniqueOrThrow({ where: { id: receipt.id } })).consumedAt).toBeNull();
    expect((await db.pairingIntent.findUniqueOrThrow({ where: { id: f.intentId } })).decision).toBeNull();
    expect(await db.deviceCredential.count({ where: { publicKey: f.data.publicKey } })).toBe(0);
    expect((await f.decide(decision)).status).toBe(200);
  }));

  it("rolls back decision and receipt if a candidate cannot be inserted", () => runWithTenant(tenantId, async () => {
    const f = await delegation();
    const receipt = await f.receipt("APPROVE");
    await db.deviceCredential.create({ data: { ...f.data, challengeHash: "f".repeat(64), keyId: randomUUID() } });
    expect((await f.decide("APPROVE")).status).toBe(503);
    expect((await db.pairingReceipt.findUniqueOrThrow({ where: { id: receipt.id } })).consumedAt).toBeNull();
    expect((await db.pairingIntent.findUniqueOrThrow({ where: { id: f.intentId } })).decision).toBeNull();
  }));

  it.each(["owner", "phone"])("rolls back QR and enrollment after %s revocation", side => runWithTenant(tenantId, async () => {
    const f = await delegation();
    await f.receipt("APPROVE");
    expect((await f.decide("APPROVE")).status).toBe(200);
    const grant = (await f.mobile.enrollment.approved(f.phone, f.data.challengeHash))!;
    const credentials = f.mobile.enrollment.credentials(grant);
    const record = (await credentials.find(f.scope, f.data.challengeHash))!;
    const key = (await credentials.candidate(f.scope, f.binding))!;
    await db.pairingSession.update({ where: { id: side === "phone" ? f.phone.sessionId : f.scope.sessionId },
      data: { revokedAt: new Date() } });
    await expect(credentials.consumeLive(grant, record, f.binding, key)).rejects.toThrow(/delegation unavailable/);
    expect((await f.challenge()).consumedAt).toBeNull();
    expect((await db.deviceCredential.findUniqueOrThrow({ where: { publicKey: f.data.publicKey } })).enrolledAt).toBeNull();
    expect((await db.pairingIntent.findUniqueOrThrow({ where: { id: f.intentId } })).claimedAt).toBeNull();
  }));

  it.skipIf(!hasRuntimeRoleDb)("ordinary runtime cannot read or issue authority records", () => runWithTenant(tenantId, async () => {
    const f = await delegation();
    await f.receipt("APPROVE");
    const { tenantTx } = await import("../../lib/db");
    await tenantTx(async tx => {
      expect(await tx.pairingIntent.count()).toBe(0);
      expect(await tx.pairingReceipt.count()).toBe(0);
      expect(await tx.pairingSession.count()).toBe(0);
    });
    expect((await f.decide("APPROVE")).status).toBe(200);
    await expect(tenantTx(tx => tx.deviceCredential.updateMany({
      where: { publicKey: f.data.publicKey }, data: { enrolledAt: new Date() },
    }))).rejects.toThrow(/delegation unavailable/);
    expect((await f.challenge()).consumedAt).toBeNull();
    expect((await f.enroll()).status).toBe(200);
    await expect(tenantTx(tx => tx.pairingSession.create({ data: { tenantId, userId, id: randomUUID(),
      side: "owner", authenticatedAt: new Date(), expiresAt: new Date(Date.now() + 60000) } }))).rejects.toThrow(/row-level security/);
  }));
});
