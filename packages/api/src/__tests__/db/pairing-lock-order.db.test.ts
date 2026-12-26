/**
 * Two people's steps that meet on the same rows take them in one order: the workspace before the person (closing an
 * account against signing out, ending a paired phone, a new password and every step of a pairing), and the paired approval
 * before its Watch grants (a decision against a new grant). Each test holds the first lock, lets the other step run until
 * it waits, and then takes the second.
 */
import { createHash, randomUUID } from "node:crypto";
import { devicePairing as protocol } from "@braavo/core";
import { type Prisma, PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";
import { enrollmentInput } from "../../modules/device-pairing/contract";
import { delegatedEnrollment } from "../../modules/device-pairing/delegated-enrollment";
import { delegationService } from "../../modules/device-pairing/delegation";
import { fingerprint, possessionInput } from "../../modules/device-pairing/delegation-contract";
import { pairingService } from "../../modules/device-pairing/service";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, type Seed, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

describe.skipIf(!hasTestDb || !pairingUrl)("locks of a pairing", () => {
  type Tx = Prisma.TransactionClient;
  let db: PrismaClient;
  let pairing: PrismaClient;
  let seed: Seed;
  const tenants: string[] = [];
  const as = <T>(tenantId: string, work: (tx: Tx) => Promise<T>) => pairing.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
    return work(tx);
  }, { timeout: 20_000 });
  const executor = <T>(work: (tx: Tx) => Promise<T>) => as(seed.tenantId, work);
  let sessions: typeof import("../../modules/auth/pairing-sessions");
  let credentials: typeof import("../../lib/device-credential-store");
  let watch: typeof import("../../modules/device-pairing/watch-decision");
  let passwords: typeof import("../../modules/auth/password-hash");

  beforeAll(async () => {
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    if (process.env.TEST_REDIS_URL) vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL);
    passwords = await import("../../modules/auth/password-hash");
    db = makeClient();
    pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
    seed = await seedTenant(db, "lockorder");
    tenants.push(seed.tenantId);
    sessions = await import("../../modules/auth/pairing-sessions");
    credentials = await import("../../lib/device-credential-store");
    watch = await import("../../modules/device-pairing/watch-decision");
    sessions.configurePairingSessions(executor, true);
    credentials.configureCredentialExecutor(executor);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await passwords?.shutdownPasswordPool();
    if (!db) return;
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), pairing.$disconnect()]);
  });

  const hex = () => "04" + (randomUUID() + randomUUID()).replaceAll("-", "").repeat(2);
  /** A person with both sessions and an enrolled phone; the pairing itself is seeded with triggers off. */
  async function person() {
    const { tenantId } = seed;
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId: seed.companyId, userId } });
    const [phone, owner, handset, intent, hash] = [hex(), randomUUID(), randomUUID(), hex().slice(2, 66), hex().slice(2, 66)];
    const [deviceId, keyId] = ["phone:" + randomUUID(), "key:" + randomUUID()];
    await seeded(
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${owner}, ${tenantId}, ${userId}, 'owner', now() - interval '1 minute', now() + interval '1 hour'),
        (${handset}, ${tenantId}, ${userId}, 'phone', now() - interval '1 minute', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO pairing_intents (id, tenant_id, user_id, session_id, phone_session, challenge_hash, device_id, key_id, public_key,
        created_at, decision, claimed_at) VALUES (${intent}, ${tenantId}, ${userId}, ${owner}, ${handset}, ${hash}, ${deviceId}, ${keyId}, ${phone},
        now() - interval '1 minute', 'APPROVE', now() - interval '1 minute')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id) VALUES (${phone}, ${tenantId}, ${userId}, ${owner}, ${handset},
        ${hash}, ${deviceId}, ${keyId}, now() - interval '1 minute', now(), now() - interval '1 minute', ${intent})`,
    );
    return { tenantId, userId, phone, owner, handset, hash, binding: { deviceId, keyId } };
  }
  const seeded = (...rows: Prisma.PrismaPromise<unknown>[]) =>
    db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"), ...rows]);
  const logged = (userId: string, action: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, actor: userId, action } });

  /** Takes `first`, starts the step and waits until it stands behind this transaction, then takes `second`. */
  async function meets<T>(first: (tx: Tx) => Promise<unknown>, step: () => Promise<T>, second: (tx: Tx) => Promise<unknown>): Promise<T> {
    let running: Promise<T> | undefined;
    try {
      await db.$transaction(async (tx) => {
        const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid`;
        await first(tx);
        running = step();
        running.catch(() => undefined);
        await vi.waitFor(async () => {
          const [{ waits }] = await db.$queryRaw<[{ waits: number }]>`
            SELECT count(*)::int AS waits FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          expect(waits).toBeGreaterThan(0);
        }, { timeout: 8_000, interval: 20 });
        // The step holds nothing of what is taken now: this never waits.
        await tx.$executeRaw`SET LOCAL lock_timeout = '500ms'`;
        await second(tx);
      }, { timeout: 15_000 });
    } finally {
      await running?.catch(() => undefined);
    }
    return running!;
  }
  const tenantRow = (tx: Tx) => tx.$queryRaw`SELECT id FROM tenants WHERE id = ${seed.tenantId} FOR UPDATE`;
  const personRow = (userId: string) => (tx: Tx) => tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;

  it("signing out does not hold the person while it waits for the workspace", async () => {
    const p = await person();
    const signOut = () => runWithTenant(p.tenantId, () => sessions.retirePairingSessions(p.userId));
    await meets(tenantRow, signOut, personRow(p.userId));
    expect(await db.pairingSession.count({ where: { userId: p.userId, revokedAt: null } })).toBe(0);
    expect(await logged(p.userId, "pairing.retired")).toBe(1);
    // Nothing open any more: no second line in the log.
    await signOut();
    expect(await logged(p.userId, "pairing.retired")).toBe(1);
  }, 30_000);

  it("ending a paired phone does not hold the person while it waits for the workspace", async () => {
    const p = await person();
    const scope = { tenantId: p.tenantId, userId: p.userId, sessionId: p.owner };
    const end = (binding = p.binding, by = scope) => runWithTenant(p.tenantId, () => credentials.deviceCredentialStore(by).revoke(by, binding));
    // Not this person's phone, or no live session: refused, and nothing in the log.
    expect(await end({ ...p.binding, keyId: "key:" + randomUUID() })).toBe(false);
    await expect(end(p.binding, { ...scope, sessionId: p.handset })).rejects.toThrow("Inactive pairing owner");
    expect(await logged(p.userId, "pairing.revoke")).toBe(0);
    expect(await meets(tenantRow, end, personRow(p.userId))).toBe(true);
    expect(await db.deviceCredential.count({ where: { userId: p.userId, revokedAt: null } })).toBe(0);
    expect(await logged(p.userId, "pairing.revoke")).toBe(1);
    expect(await end()).toBe(false);
    expect(await logged(p.userId, "pairing.revoke")).toBe(1);
  }, 30_000);

  it("ended twice at once, a paired phone ends once and stands in the log once", async () => {
    const p = await person();
    const scope = { tenantId: p.tenantId, userId: p.userId, sessionId: p.owner };
    const end = () => runWithTenant(p.tenantId, () => credentials.deviceCredentialStore(scope).revoke(scope, p.binding));
    expect((await Promise.all([end(), end()])).sort()).toEqual([false, true]);
    expect(await logged(p.userId, "pairing.revoke")).toBe(1);
  }, 30_000);

  /** A person who signs in with a password, nothing paired and no session open. */
  async function signedUp() {
    const { tenantId } = seed;
    const [userId, password] = [randomUUID(), randomUUID()];
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date(),
      passwordHash: await passwords.hashPassword(password, 4) } });
    return { account: { tenantId, userId }, password };
  }
  const open = (userId: string) => db.pairingSession.count({ where: { userId, revokedAt: null } });

  it.each(["APPROVE", "DENY"] as const)("no step of a pairing holds the person while it waits for the workspace: %s", async (decision) => {
    const { account, password } = await signedUp();
    const { pairingAuthority } = await import("../../lib/pairing-authority");
    const within = <T>(step: () => Promise<T>) => runWithTenant(account.tenantId, step);
    const held: string[] = [];
    /** The step beside a closing account. A step that held the person is named, and the walk goes on. */
    async function beside<T>(name: string, step: () => Promise<T>): Promise<T> {
      let done: Promise<T> | undefined;
      await meets(tenantRow, () => (done = within(step)), personRow(account.userId)).catch(() => held.push(name));
      return done!;
    }
    const start = (side: "owner" | "phone", word = password) => sessions.startPairingSession(account, side, word);
    const actor = async (side: "owner" | "phone") => ({ ...account,
      sessionId: (await db.pairingSession.findFirstOrThrow({ where: { ...account, side }, select: { id: true } })).id });

    expect(await within(() => start("owner", randomUUID()))).toBeNull();
    expect(await logged(account.userId, "pairing.authenticated")).toBe(0);
    const handle = (await beside("start owner", () => start("owner")))!;
    expect(await beside("start phone", () => start("phone"))).toMatch(/^[a-f0-9]{64}$/);
    const [computer, phone] = [await actor("owner"), await actor("phone")];
    const [onComputer, onPhone] = [pairingAuthority(computer, executor), pairingAuthority(phone, executor)];

    const issued = await beside("issue", () => pairingService(protocol, credentials.deviceCredentialStore(computer))("issue", computer, {}));
    if (!("qrText" in issued.body)) throw new Error("no code " + issued.status);
    const { qrText } = issued.body;
    const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const sign = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
      new TextEncoder().encode(text))).toString("base64url");
    const binding = { deviceId: randomUUID(), keyId: randomUUID() };
    const asPhone = delegationService(protocol, onPhone.authority, onPhone.store);
    const asComputer = delegationService(protocol, onComputer.authority, onComputer.store);

    const begin = () => asPhone("begin", undefined, { ...binding, publicKey, qrText });
    const begun = await beside("begin", begin);
    if (!("intentId" in begun.body)) throw new Error("no intent " + begun.status);
    const { intentId } = begun.body;
    const proof = { intentId, signature: await sign(possessionInput(intentId, challengeHash, { ...binding, publicKey })) };
    const prove = () => asPhone("prove", undefined, proof);
    expect((await beside("prove", prove)).status).toBe(200);
    const review = () => asComputer("review", undefined, { challengeHash });
    expect((await beside("review", review)).status).toBe(200);
    // A second look shows the same request and writes no second line.
    expect((await within(review)).status).toBe(200);
    const choice = { intentId, decision, fingerprint: fingerprint(publicKey) };
    const confirm = (word = password) => sessions.confirmPairingDecision(account, handle, choice, word);
    expect(await within(() => confirm(randomUUID()))).toBe(false);
    expect(await beside("confirm", () => confirm())).toBe(true);
    const decide = () => asComputer("decide", undefined, choice);
    expect((await beside("decide", decide)).status).toBe(200);
    const signature = await sign(enrollmentInput(computer, challengeHash, binding));
    const enroll = () => delegatedEnrollment(protocol, onPhone.enrollment)(undefined, { ...binding, qrText, confirmed: true, signature });
    if (decision === "APPROVE") expect((await beside("enroll", enroll)).status).toBe(200);
    expect(held).toEqual([]);

    // Each step a second time: refused, and nothing more in the log.
    for (const step of [begin, prove, decide, enroll]) expect((await within<{ status: number }>(step)).status).toBe(403);
    expect(await within(() => confirm())).toBe(false);
    const lines = await db.activityLog.findMany({ where: { tenantId: account.tenantId, actor: account.userId }, select: { action: true } });
    expect(lines.map(l => l.action.replace("pairing.", "")).sort()).toEqual([...(decision === "APPROVE" ? ["approve", "enroll"] : ["deny"]),
      "authenticated", "authenticated", "begin", "issue", "prove", "reauthenticated", "review"].sort());
    expect(await db.deviceCredential.count({ where: { userId: account.userId, enrolledAt: { not: null } } })).toBe(decision === "APPROVE" ? 1 : 0);
  }, 90_000);

  const openSession = ({ tenantId, userId }: { tenantId: string; userId: string }) => db.pairingSession.create({ data: { id: randomUUID(), tenantId, userId,
    side: "owner", authenticatedAt: new Date(Date.now() - 60_000), expiresAt: new Date(Date.now() + 600_000) } });

  it("a password reset does not hold the person while it waits for the workspace", async () => {
    const { account } = await signedUp();
    await openSession(account);
    const link = randomUUID();
    const { resetPassword } = await import("../../modules/auth/auth.service");
    const reset = () => runWithoutTenant("route:auth", () => resetPassword(link, randomUUID()));
    await db.user.update({ where: { id: account.userId }, data: { resetTokenHash: createHash("sha256").update(link).digest("hex"),
      resetTokenExpiresAt: new Date(Date.now() + 600_000) } });
    await meets(tenantRow, reset, personRow(account.userId));
    expect(await open(account.userId)).toBe(0);
    expect(await logged(account.userId, "pairing.retired")).toBe(1);
    await expect(reset()).rejects.toMatchObject({ code: "RESET_LINK_INVALID" });
    expect(await logged(account.userId, "pairing.retired")).toBe(1);
  }, 30_000);

  it("a new Watch grant takes the approval before the grant it replaces", async () => {
    const p = await person();
    const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: p.userId, workspaceId: seed.companyId } });
    const [approvalId, grantId, actionHash, wrist] = ["p16_" + randomUUID(), "wg1_" + randomUUID(), "v1:" + p.hash, hex()];
    const watchKeyId = "wkey:" + randomUUID().replaceAll("-", "");
    await seeded(
      db.$executeRaw`INSERT INTO watch_credentials (public_key, tenant_id, user_id, phone_public_key, phone_session, device_id, key_id, valid_until, phone_signature)
        VALUES (${wrist}, ${p.tenantId}, ${p.userId}, ${p.phone}, ${p.handset}, ${"watch:" + randomUUID().replaceAll("-", "")}, ${watchKeyId}, now() + interval '1 day', ${"s".repeat(86)})`,
      db.$executeRaw`INSERT INTO approvals (id, run_id, description, tenant_id, action_hash, nonce, expires_at, created_at) VALUES (${approvalId}, ${runId}, 'x',
        ${p.tenantId}, ${actionHash}, ${randomUUID()}, (now() + interval '10 minutes') AT TIME ZONE 'UTC', (now() - interval '1 minute') AT TIME ZONE 'UTC')`,
      db.$executeRaw`INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id, owner_session_id,
        phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash, expires_at, claimed_at, review_json)
        SELECT id, tenant_id, ${seed.companyId}, ${seed.pipelineId}, run_id, ${p.userId}, ${p.owner}, ${p.handset}, ${p.phone}, 'cli', 'relay', ${randomUUID()}, 'task',
        action_hash, expires_at AT TIME ZONE 'UTC', now(), '{}' FROM approvals WHERE id = ${approvalId}`,
      db.$executeRaw`INSERT INTO watch_decision_grants (grant_id, tenant_id, approval_id, watch_public_key, action_hash, nonce, expires_at)
        VALUES (${grantId}, ${p.tenantId}, ${approvalId}, ${wrist}, ${actionHash}, ${randomUUID().replaceAll("-", "")}, now() + interval '100 seconds')`,
    );
    const actor = { tenantId: p.tenantId, userId: p.userId, sessionId: p.handset };
    const issued = await meets(
      (tx) => tx.$queryRaw`SELECT approval_id FROM paired_approvals WHERE approval_id = ${approvalId} FOR UPDATE`,
      () => runWithTenant(p.tenantId, () => watch.issueWatchGrant(executor, actor, { approvalId, watchKeyId })),
      (tx) => tx.$queryRaw`SELECT grant_id FROM watch_decision_grants WHERE grant_id = ${grantId} FOR UPDATE`,
    );
    expect(issued?.grantId).toMatch(/^wg1_/);
    expect(await db.watchDecisionGrant.findMany({ where: { approvalId, revokedAt: null }, select: { grantId: true } })).toEqual([{ grantId: issued!.grantId }]);
  }, 30_000);

  // Last: it needs its own copy of the module, which takes one executor only.
  it("a reset that ends the sessions itself does not hold the person either", async () => {
    const { account } = await signedUp();
    await openSession(account);
    vi.resetModules();
    const own = await import("../../modules/auth/pairing-sessions");
    own.configurePairingSessions(work => db.$transaction(work, { timeout: 20_000 }));
    const reset = () => own.resetWithRetirement(account, async tx =>
      (await tx!.user.updateMany({ where: { id: account.userId, tenantId: account.tenantId }, data: { name: "x" } })).count);
    expect(await meets(tenantRow, reset, personRow(account.userId))).toBe(1);
    expect(await open(account.userId)).toBe(0);
    expect(await logged(account.userId, "pairing.retired")).toBe(1);
  }, 30_000);
});
