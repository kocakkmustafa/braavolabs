import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// MOB-12: Watch enrolment, single-use grant, ES256 decision and receipt on the
// schema batch 2 tables, run as the real restricted pairing executor
// (aicos_pairing login, tenant bound per transaction as pairing-bootstrap does).
// Pairing facts are seeded as the owner with triggers off; nothing else is faked.
it.skipIf(!hasTestDb || !pairingUrl)("MOB-12: Watch key, single-use grant, verified decision, receipt", async () => {
  const {
    decidedBefore, enrollWatchKey, issueWatchGrant, decideWithWatch, readWatchReceipt, revokeWatchKey, watchInput,
  } = await import("../../modules/device-pairing/watch-decision");
  const { enrollmentInput, possessionInput } = await import("../../modules/device-pairing/watch-enrollment");
  const db = makeClient();
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
  const tenants: string[] = [];
  try {
    const seed = await seedTenant(db, "mob12");
    tenants.push(seed.tenantId);
    const tenantId = seed.tenantId;
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId, workspaceId: seed.companyId } });
    await db.companyMember.create({ data: { tenantId, companyId: seed.companyId, userId } });
    // Owner pairing session off/on with triggers off (a live session is a decision prerequisite).
    const ownerLive = (live: boolean) => db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      live ? db.$executeRaw`UPDATE pairing_sessions SET revoked_at = NULL WHERE id = ${ownerSession}`
        : db.$executeRaw`UPDATE pairing_sessions SET revoked_at = now() WHERE id = ${ownerSession}`]);
    const ownerSession = "ps-o-" + randomUUID();
    const phoneSession = "ps-f-" + randomUUID();
    const otherPhone = "ps-f-" + randomUUID();
    const hex = (n: string) => "04" + n.repeat(128);
    const phonePair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const phoneKey = Buffer.from(await crypto.subtle.exportKey("raw", phonePair.publicKey)).toString("hex");
    const approvalId = "p16_" + randomUUID();
    const actionHash = "v1:" + "e".repeat(64);
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${ownerSession}, ${tenantId}, ${userId}, 'owner', now() - interval '1 minute', now() + interval '1 hour'),
        (${phoneSession}, ${tenantId}, ${userId}, 'phone', now() - interval '1 minute', now() + interval '1 hour'),
        (${otherPhone}, ${tenantId}, ${userId}, 'phone', now() - interval '1 minute', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id)
        VALUES (${phoneKey}, ${tenantId}, ${userId}, ${ownerSession}, ${phoneSession}, ${"2".repeat(64)}, 'phone:a', 'key:a',
        now() - interval '1 minute', now(), now() - interval '1 minute', ${"1".repeat(64)})`,
      db.$executeRaw`INSERT INTO approvals (id, run_id, description, tenant_id, action_hash, nonce, expires_at, created_at)
        VALUES (${approvalId}, ${runId}, 'watch me', ${tenantId}, ${actionHash}, 'nonce-w', (now() + interval '10 minutes') AT TIME ZONE 'UTC', (now() - interval '1 minute') AT TIME ZONE 'UTC')`,
      db.$executeRaw`INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id,
        owner_session_id, phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash,
        expires_at, claimed_at)
        VALUES (${approvalId}, ${tenantId}, ${seed.companyId}, ${seed.pipelineId}, ${runId}, ${userId}, ${ownerSession},
        ${phoneSession}, ${phoneKey}, 'cli', 'relay-1', 'action-1', 'task-1', ${actionHash}, now() + interval '10 minutes', now())`,
    ]);

    // The executor transaction, tenant bound exactly as pairing-bootstrap does it.
    const transaction = (<T,>(action: (tx: Parameters<Parameters<typeof pairing.$transaction>[0]>[0]) => Promise<T>) =>
      pairing.$transaction(async tx => {
        const [bound] = await tx.$queryRaw<{ ok: boolean }[]>`
          SELECT current_user = 'aicos_pairing' AND set_config('app.tenant_id', ${tenantId}, true) = ${tenantId} AS ok`;
        if (!bound?.ok) throw new Error("not the pairing executor");
        return action(tx);
      })) as never;
    const actor = { tenantId, userId, sessionId: phoneSession };
    const stranger = { tenantId, userId, sessionId: otherPhone };

    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const watchKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const otherPair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const sign = async (key: CryptoKeyPair, input: string) => Buffer.from(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(input))).toString("base64url");
    const watchDeviceId = "watch:" + "a".repeat(32);
    const watchKeyId = "wkey:" + "a".repeat(32);
    // Signed by the phone's key and the Watch's own (watch-enrollment.ts).
    const enrolWith = async (key: CryptoKeyPair, publicKey: string, deviceId: string, keyId: string) => {
      const e = { tenantId, userId, phoneDeviceId: "phone:a", phoneKeyId: "key:a", watchDeviceId: deviceId, watchKeyId: keyId,
        publicKey, validForSec: 7 * 24 * 3600, expiresAtMs: Date.now() + 90_000 };
      return { publicKey, phonePublicKey: phoneKey, watchDeviceId: deviceId, watchKeyId: keyId, validForSec: e.validForSec,
        expiresAtMs: e.expiresAtMs, phoneSignature: await sign(phonePair, enrollmentInput(e)),
        watchSignature: await sign(key, possessionInput(e)) };
    };
    const enrol = await enrolWith(pair, watchKey, watchDeviceId, watchKeyId);

    // Enrolment: only through this phone session's own phone key; a phone key is never a Watch key.
    expect(await enrollWatchKey(transaction, stranger, enrol)).toBeNull();
    expect(await enrollWatchKey(transaction, actor, { ...enrol, publicKey: phoneKey })).toBeNull();
    expect(await enrollWatchKey(transaction, actor, { ...enrol, publicKey: hex("7") })).toBeNull(); // not a curve point
    const enrolled = await enrollWatchKey(transaction, actor, enrol);
    expect(enrolled).toMatchObject({ watchDeviceId, watchKeyId });
    expect(await enrollWatchKey(transaction, actor, enrol)).toBeNull(); // same key again

    // Grants: one live per approval and Watch; a new one revokes the old.
    expect(await issueWatchGrant(transaction, stranger, { approvalId, watchKeyId })).toBeNull();
    // The phone decision's live prerequisites apply: no grant while the owner pairing session is revoked.
    await ownerLive(false);
    expect(await issueWatchGrant(transaction, actor, { approvalId, watchKeyId })).toBeNull();
    await ownerLive(true);
    const first = await issueWatchGrant(transaction, actor, { approvalId, watchKeyId });
    const grant = await issueWatchGrant(transaction, actor, { approvalId, watchKeyId });
    expect(grant).toMatchObject({ approvalId, tenantId, userId, watchDeviceId, watchKeyId, actionHash });
    expect(Object.keys(grant!).sort()).toEqual(
      ["actionHash", "approvalId", "expiresAtMs", "grantId", "nonce", "tenantId", "userId", "watchDeviceId", "watchKeyId"]);
    expect(grant!.expiresAtMs - Date.now()).toBeLessThanOrEqual(120_000);
    const old = await db.watchDecisionGrant.findUniqueOrThrow({ where: { grantId: first!.grantId } });
    expect(old.revokedAt).not.toBeNull();

    const envelope = async (g: typeof grant, choice: "APPROVED" | "REJECTED", key = pair, signed = choice) => ({
      protocol: "braavo.watch-decision", version: 1, algorithm: "ES256",
      payload: { ...g!, decision: choice },
      signature: await sign(key, watchInput(g!, signed)),
    });
    // Refused: a revoked grant, another key's signature, a signature over the other decision, a tampered nonce, another phone session.
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: await envelope(first, "APPROVED") })).toBeNull();
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: await envelope(grant, "APPROVED", otherPair) })).toBeNull();
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: await envelope(grant, "APPROVED", pair, "REJECTED") })).toBeNull();
    const tampered = await envelope(grant, "APPROVED");
    tampered.payload.nonce = "x".repeat(32);
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: tampered })).toBeNull();
    const good = await envelope(grant, "APPROVED");
    expect(await decideWithWatch(transaction, stranger, { approvalId, envelope: good })).toBeNull();
    // Decide re-checks the prerequisites: not while the owner pairing session is revoked.
    await ownerLive(false);
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: good })).toBeNull();
    await ownerLive(true);

    // This approval is seeded without a stored review, so where commit_watch_decision exists (schema
    // part 2) nothing can be decided; that path is watch-whole-path.db.test.ts. Below: recording only.
    const [part2] = await db.$queryRaw<{ there: boolean }[]>`
      SELECT to_regprocedure('public.commit_watch_decision(text,text,text,text,text)') IS NOT NULL AS there`;
    if (part2?.there) {
      expect(await decideWithWatch(transaction, actor, { approvalId, envelope: good })).toBeNull();
      expect(await db.watchDecision.count({ where: { tenantId } })).toBe(0);
      return;
    }

    // Accepted once: the receipt is the recorded Watch decision, not an applied approval.
    // A yes is not even recorded: this schema cannot check whether a Watch may give it.
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: good })).toBeNull();
    expect(await db.watchDecision.count({ where: { tenantId } })).toBe(0);
    const no = await envelope(grant, "REJECTED");
    const receipt = await decideWithWatch(transaction, actor, { approvalId, envelope: no });
    expect(receipt).toMatchObject({ grantId: grant!.grantId, approvalId, actionHash, watchKeyId, decision: "REJECTED", committed: false });
    expect(receipt!.receiptId).toMatch(/^wr1_[0-9a-f-]{36}$/);
    expect(receipt!.decidedAtMs).toBeLessThan(grant!.expiresAtMs);
    expect(await decideWithWatch(transaction, actor, { approvalId, envelope: no })).toBeNull(); // replay
    expect(await readWatchReceipt(transaction, actor, { approvalId })).toEqual(receipt);
    expect(await readWatchReceipt(transaction, stranger, { approvalId })).toBeNull();
    // One Watch decision per approval: no further grant.
    expect(await issueWatchGrant(transaction, actor, { approvalId, watchKeyId })).toBeNull();
    // The approval itself is untouched (this schema only records).
    const approval = await db.approval.findUniqueOrThrow({ where: { id: approvalId } });
    expect(approval).toMatchObject({ status: "PENDING", decidedAt: null });

    // "Decided before" is told only to the phone that had received it, never while it is open, and never for the grant's own record.
    const before = (who: typeof actor, body: unknown) => decidedBefore(transaction, who, body);
    expect(await before(actor, { approvalId, watchKeyId })).toBe(false);
    const decide = (status: string | null) => db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`UPDATE approvals SET status = ${status ?? "PENDING"}::"ApprovalStatus", decided_at = ${status ? new Date() : null} WHERE id = ${approvalId}`]);
    await decide("APPROVED");
    expect(await before(actor, { approvalId, watchKeyId })).toBe(true);
    expect(await before(actor, { approvalId, envelope: await envelope(first, "REJECTED") })).toBe(true);
    expect(await before(actor, { approvalId, envelope: no })).toBe(false);
    expect(await before(stranger, { approvalId, watchKeyId })).toBe(false);
    expect(await before({ ...actor, userId: randomUUID() }, { approvalId, watchKeyId })).toBe(false);
    expect(await before(actor, { approvalId: "p16_" + randomUUID() })).toBe(false);
    await decide(null);

    // Revocation is one way and only through the enrolling phone session.
    expect(await revokeWatchKey(transaction, stranger, { watchKeyId, confirmed: true })).toBeNull();
    expect(await revokeWatchKey(transaction, actor, { watchKeyId, confirmed: true })).toEqual({ revoked: true });
    expect(await revokeWatchKey(transaction, actor, { watchKeyId, confirmed: true })).toBeNull();

    // A revoked Watch key gets no grant and its live grant cannot be spent (second approval).
    const approval2 = "p16_" + randomUUID();
    const watch2 = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const watch2Key = Buffer.from(await crypto.subtle.exportKey("raw", watch2.publicKey)).toString("hex");
    const watch2Id = "wkey:" + "c".repeat(32);
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO approvals (id, run_id, description, tenant_id, action_hash, nonce, expires_at, created_at)
        VALUES (${approval2}, ${runId}, 'watch me too', ${tenantId}, ${actionHash}, 'nonce-w2', (now() + interval '10 minutes') AT TIME ZONE 'UTC', (now() - interval '1 minute') AT TIME ZONE 'UTC')`,
      db.$executeRaw`INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id,
        owner_session_id, phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash,
        expires_at, claimed_at)
        VALUES (${approval2}, ${tenantId}, ${seed.companyId}, ${seed.pipelineId}, ${runId}, ${userId}, ${ownerSession},
        ${phoneSession}, ${phoneKey}, 'cli', 'relay-1', 'action-2', 'task-2', ${actionHash}, now() + interval '10 minutes', now())`,
    ]);
    expect(await enrollWatchKey(transaction, actor, await enrolWith(watch2, watch2Key, "watch:" + "c".repeat(32), watch2Id)))
      .not.toBeNull();
    const grant2 = await issueWatchGrant(transaction, actor, { approvalId: approval2, watchKeyId: watch2Id });
    expect(grant2).not.toBeNull();
    expect(await issueWatchGrant(transaction, actor, { approvalId: approval2, watchKeyId })).toBeNull(); // revoked key
    expect(await revokeWatchKey(transaction, actor, { watchKeyId: watch2Id, confirmed: true })).toEqual({ revoked: true });
    expect(await decideWithWatch(transaction, actor, { approvalId: approval2, envelope: await envelope(grant2, "REJECTED", watch2) }))
      .toBeNull();
  } finally {
    await dropTenants(db, tenants);
    await db.$disconnect();
    await pairing.$disconnect();
  }
});
