import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

// Replay store is unit-tested; here the real Postgres (and, with
// TEST_RUNTIME_DATABASE_URL, the restricted aicos_app role) decides which
// installations are live for which tenant and user.
const redisSet = vi.hoisted(() => vi.fn(async () => "OK"));
vi.mock("../../../lib/redis", () => ({ redis: { set: redisSet } }));
bindEnvToTestDb();

async function keypair() {
  const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
  const sign = async (input: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
    k.privateKey, new TextEncoder().encode(input))).toString("base64url");
  return { publicKey, sign };
}

describe.skipIf(!hasTestDb)("EK1-06 caller identity on real Postgres", () => {
  let db: PrismaClient;
  let tenantId: string;
  let otherTenant: string;
  const userId = randomUUID();
  const peerId = randomUUID();
  const otherUser = randomUUID();

  beforeAll(async () => {
    db = makeClient();
    tenantId = (await seedTenant(db, "ek106")).tenantId;
    otherTenant = (await seedTenant(db, "ek106-other")).tenantId;
    await db.user.createMany({ data: [
      { id: userId, tenantId, email: userId + "@example.invalid", role: "OWNER", emailVerifiedAt: new Date() },
      { id: peerId, tenantId, email: peerId + "@example.invalid", role: "MEMBER", emailVerifiedAt: new Date() },
      { id: otherUser, tenantId: otherTenant, email: otherUser + "@example.invalid", role: "OWNER", emailVerifiedAt: new Date() },
    ] });
  });
  afterAll(async () => {
    await dropTenants(db, [tenantId, otherTenant]);
    await db.$disconnect();
  });

  it("accepts live phone and executor installations of this user only, and refuses after revocation", async () => {
    vi.stubEnv("MEDIA_CALLER_IDENTITY", "true");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    const { revokeExecutor } = await import("../../run/executor-dispatch");
    const { runWithTenant, currentTenantId } = await import("../../../lib/tenant-context");
    // Phone liveness runs in the dedicated pairing executor (aicos_pairing),
    // the only role that can read pairing_sessions. CI provides its login;
    // locally the owner switches into that role per transaction.
    const { configureCredentialExecutor } = await import("../../../lib/device-credential-store");
    const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;
    const pairingDb = pairingUrl ? new PrismaClient({ datasources: { db: { url: pairingUrl } } }) : db;
    configureCredentialExecutor(action => pairingDb.$transaction(async tx => {
      if (!pairingUrl) await tx.$executeRawUnsafe("SET LOCAL ROLE aicos_pairing");
      const [bound] = await tx.$queryRaw<{ ok: boolean }[]>`
        SELECT current_user = 'aicos_pairing' AND set_config('app.tenant_id', ${currentTenantId()}, true) IS NOT NULL AS ok`;
      if (!bound?.ok) throw new Error("pairing executor unavailable");
      return action(tx);
    }));
    const { callerHeader, callerStatement, requireVerifiedCaller, sha256, liveCallerKey } = await import("../caller-identity");
    const { requireMediaAccess } = await import("../media-access");
    const { canonical } = await import("../../run/executor-contract");

    const exec = await keypair();
    const phone = await keypair();
    const computerId = randomUUID();
    const deviceId = randomUUID();
    await db.executorCredential.create({ data: { computerId, tenantId, userId, keyId: "exec-k", publicKey: exec.publicKey } });
    const now = new Date();
    const ownerSession = randomUUID();
    const phoneSession = randomUUID();
    const hour = new Date(now.getTime() + 3_600_000);
    await db.pairingSession.createMany({ data: [
      { id: ownerSession, tenantId, userId, side: "owner", authenticatedAt: new Date(now.getTime() - 1000), expiresAt: hour },
      { id: phoneSession, tenantId, userId, side: "phone", authenticatedAt: new Date(now.getTime() - 1000), expiresAt: hour },
    ] });
    await db.deviceCredential.create({ data: { tenantId, userId, sessionId: ownerSession, phoneSession,
      challengeHash: sha256(randomUUID()), deviceId, keyId: "phone-k", publicKey: phone.publicKey,
      authorizedAt: now, validUntil: new Date(now.getTime() + 60_000), enrolledAt: new Date(now.getTime() - 500) } });
    // Pending (never enrolled) phone key: not an installation identity.
    const pending = await keypair();
    const pendingDevice = randomUUID();
    await db.deviceCredential.create({ data: { tenantId, userId, sessionId: randomUUID(), phoneSession: randomUUID(),
      challengeHash: sha256(randomUUID()), deviceId: pendingDevice, keyId: "pending-k", publicKey: pending.publicKey,
      authorizedAt: now, validUntil: new Date(now.getTime() + 60_000) } });

    const body = { kind: "image", model: "fal-ai/flux/schnell", prompt: "a red bicycle", n: 1, acknowledgedCostUsd: 0.01 };
    const target = { provider: "FAL" as const, model: "fal-ai/flux/schnell" };
    const mw = requireVerifiedCaller("media.generate");

    async function attempt(auth: { tenantId: string; userId: string }, kind: "device" | "executor",
      credentialId: string, keyId: string, signer: { sign(s: string): Promise<string> }) {
      const claim = { kind, credentialId, keyId, requestId: randomUUID(), issuedAtMs: Date.now() };
      const signature = await signer.sign(callerStatement(auth, "media.generate", claim, sha256(canonical(body))));
      const req = { auth: { ...auth, role: "admin" }, body,
        headers: { [callerHeader]: ["1", kind, credentialId, keyId, claim.requestId, claim.issuedAtMs, signature].join(".") } } as any;
      return runWithTenant(auth.tenantId, async () => {
        let error: any = "not-called";
        await mw(req, {} as any, (e?: unknown) => { error = e; });
        if (error !== undefined) return false;
        try {
          await requireMediaAccess(req, target, body.prompt);
          return true;
        } catch {
          return false;
        }
      });
    }

    const me = { tenantId, userId };
    // Identity alone opens nothing: the exact target must be granted to this installation.
    expect(await attempt(me, "executor", computerId, "exec-k", exec)).toBe(false);
    for (const applicationId of ["executor:" + computerId, "device:" + deviceId]) {
      await db.callerModelGrant.create({ data: { ...me, applicationId, operation: "media.generate", ...target, grantedBy: userId } });
    }
    expect(await attempt(me, "executor", computerId, "exec-k", exec)).toBe(true);
    expect(await attempt(me, "device", deviceId, "phone-k", phone)).toBe(true);
    // Unknown, pending, wrong key id, wrong signer, another user, another tenant.
    expect(await attempt(me, "executor", randomUUID(), "exec-k", exec)).toBe(false);
    expect(await attempt(me, "device", pendingDevice, "pending-k", pending)).toBe(false);
    expect(await attempt(me, "executor", computerId, "other-k", exec)).toBe(false);
    expect(await attempt(me, "device", deviceId, "phone-k", exec)).toBe(false);
    expect(await attempt({ tenantId, userId: peerId }, "executor", computerId, "exec-k", exec)).toBe(false);
    expect(await attempt({ tenantId: otherTenant, userId: otherUser }, "executor", computerId, "exec-k", exec)).toBe(false);
    expect(await runWithTenant(otherTenant, () =>
      liveCallerKey({ tenantId: otherTenant, userId }, { kind: "executor", credentialId: computerId, keyId: "exec-k" }))).toBeNull();

    // Executor contract off: no revocation path, so no executor identity.
    vi.stubEnv("EXECUTOR_CONTRACT", "false");
    expect(await attempt(me, "executor", computerId, "exec-k", exec)).toBe(false);
    vi.stubEnv("EXECUTOR_CONTRACT", "true");
    // Demoted user: no identity of either kind.
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect(await attempt(me, "executor", computerId, "exec-k", exec)).toBe(false);
    expect(await attempt(me, "device", deviceId, "phone-k", phone)).toBe(false);
    await db.user.update({ where: { id: userId }, data: { role: "OWNER" } });
    expect(await attempt(me, "device", deviceId, "phone-k", phone)).toBe(true);
    // Real executor revocation path; phone pairing session ended.
    expect(await revokeExecutor(me, computerId)).toBe("revoked");
    await db.pairingSession.update({ where: { id: phoneSession }, data: { revokedAt: new Date() } });
    expect(await attempt(me, "executor", computerId, "exec-k", exec)).toBe(false);
    expect(await attempt(me, "device", deviceId, "phone-k", phone)).toBe(false);
    // Admitted installations were recorded, by id only.
    const logged = await db.activityLog.findMany({ where: { tenantId, action: "media.caller.verified" } });
    expect(logged.map(r => r.resourceId).sort()).toEqual(
      ["device:" + deviceId, "device:" + deviceId, "executor:" + computerId, "executor:" + computerId].sort());
    expect(JSON.stringify(logged)).not.toContain(body.prompt);
    vi.unstubAllEnvs();
    if (pairingDb !== db) await pairingDb.$disconnect();
  });
});
