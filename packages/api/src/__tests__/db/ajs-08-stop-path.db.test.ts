import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

it.skipIf(!hasTestDb || !pairingUrl || process.env.TEST_RUNTIME_DATABASE_URL)("AJS-08 does not start with the Stop switch beside an owner connection", async () => {
  for (const [name, value] of Object.entries({ PAIRING_PASSWORD_SESSIONS: "true", PAIRING_DATABASE_URL: pairingUrl!,
    PAIRED_APPROVAL_OUTBOX: "true", PAIRED_PHONE_STOP: "true" })) vi.stubEnv(name, value);
  const { bootstrapPairing } = await import("../../lib/pairing-bootstrap");
  await expect(bootstrapPairing()).rejects.toThrow("Pairing executor unavailable");
  vi.unstubAllEnvs();
});

// AJS-08 with its switch ON: the ordinary Stop and the kill end the host, a delivery
// lookup sees that end, and the signed record still arrives, over the mounted routes,
// real login and phone sessions, PostgreSQL as aicos_pairing and Redis.
// Only the enrolled key is seeded (its enrolment has its own test).
// The executor refuses to start beside an owner connection, so this runs only as aicos_app.
describe.skipIf(!hasTestDb || !pairingUrl || !process.env.TEST_REDIS_URL || !process.env.TEST_RUNTIME_DATABASE_URL)("AJS-08 signed Stop, whole path", () => {
  const db = makeClient();
  let tenantId: string, companyId: string, pipelineId: string;
  const userId = randomUUID(), peer = randomUUID(), password = randomUUID();
  const ids = { deviceId: "phone:" + randomUUID(), keyId: "key:" + randomUUID() };
  let base: string, server: ReturnType<ReturnType<typeof express>["listen"]>;
  let executor: { transaction: <T>(work: (tx: never) => Promise<T>) => Promise<T>; disconnect(): Promise<void> };
  let key: CryptoKeyPair, publicKey: string;
  let owner: { secret: string; sessionId: string }, phone: typeof owner;
  let m: Awaited<ReturnType<typeof modules>>;

  const modules = async () => ({
    ...await import("../../lib/tenant-context"), ...await import("../../lib/redis"),
    ...await import("../../lib/paired-outbox"), ...await import("../../modules/approval/exact-action"),
    ...await import("../../modules/device-pairing/stop-claim"), ...await import("../../modules/device-pairing/stop-authority"),
    ...await import("../../modules/relay/bus"), ...await import("../../modules/relay/registry-store"),
    ...await import("../../lib/db"),
  });
  const request = (path: string, body: unknown = {}, handle = "", actor = userId) => fetch(base + path, {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", "X-Forwarded-Proto": "https",
      "X-Forwarded-For": "2001:db8::a508", ...(handle ? { "X-Braavo-Pairing-Handle": handle } : {}),
      Authorization: "Bearer " + jwt.sign({ tenantId, userId: actor, role: "ADMIN" }, process.env.JWT_SECRET!) } });
  const inTenant = <T,>(work: (tx: never) => Promise<T>) => m.runWithTenant(tenantId, () => executor.transaction(work));

  beforeAll(async () => {
    ({ tenantId, companyId, pipelineId } = await seedTenant(db, "ajs08"));
    for (const [name, value] of Object.entries({ REDIS_URL: process.env.TEST_REDIS_URL!, EXACT_ACTION_APPROVAL: "true",
      PAIRING_PASSWORD_SESSIONS: "true", PAIRING_DATABASE_URL: pairingUrl!, PAIRED_PHONE_DECISIONS: "true",
      PAIRED_APPROVAL_OUTBOX: "true", PAIRED_PHONE_STOP: "true" })) vi.stubEnv(name, value);
    const { bootstrapPairing } = await import("../../lib/pairing-bootstrap");
    executor = (await bootstrapPairing())! as never;
    m = await modules();
    const { hashPassword } = await import("../../modules/auth/password-hash");
    const passwordHash = await hashPassword(password, 4);
    await db.user.createMany({ data: [userId, peer].map(id => ({ tenantId, id, role: "ADMIN" as const,
      email: id + "@example.invalid", emailVerifiedAt: new Date(), passwordHash })) });
    await db.companyMember.createMany({ data: [userId, peer].map(id => ({ tenantId, companyId, userId: id })) });

    const app = express();
    app.set("trust proxy", "loopback");
    app.use((await import("../../modules/device-pairing/handle")).capturePairingHandle);
    app.use(express.json());
    app.use("/auth", (await import("../../modules/auth/auth.router")).authRouter);
    app.use("/relay", (await import("../../modules/relay/router")).relayRouter);
    app.use("/approvals", (await import("../../modules/approval/router")).approvalRouter);
    app.use("/runs", (await import("../../modules/run/router")).runRouter);
    app.use("/paired-stops/v1", (await import("../../modules/device-pairing/stop-router")).pairedStopRouter());
    app.use((await import("../../middleware/error")).errorHandler);
    (await import("../../modules/approval/paired-approval")).configurePairedApprovals(m.pairedOutbox(executor.transaction as never));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;

    const session = async (side: "owner" | "phone") => {
      const reply = await request("/auth/pairing-session", { side, password });
      expect(reply.status).toBe(201);
      const { handle: secret } = await reply.json() as { handle: string };
      return { secret, sessionId: (await db.pairingSession.findFirstOrThrow({ where: { tenantId, userId, side } })).id };
    };
    owner = await session("owner");
    phone = await session("phone");
    key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    publicKey = Buffer.from(await crypto.subtle.exportKey("raw", key.publicKey)).toString("hex");
    const delegation = randomUUID().replace(/-/g, "").repeat(2), challenge = "c".repeat(64);
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO pairing_intents (id, tenant_id, user_id, session_id, phone_session, device_id, key_id, public_key,
        challenge_hash, created_at, decision, claimed_at) VALUES (${delegation}, ${tenantId}, ${userId}, ${owner.sessionId},
        ${phone.sessionId}, ${ids.deviceId}, ${ids.keyId}, ${publicKey}, ${challenge}, now(), 'APPROVE', now())`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id) VALUES (${publicKey}, ${tenantId}, ${userId},
        ${owner.sessionId}, ${phone.sessionId}, ${challenge}, ${ids.deviceId}, ${ids.keyId}, now(), now() + interval '2 minutes',
        now(), ${delegation})`,
    ]);
  }, 120_000);
  afterAll(async () => {
    server?.close();
    await (await import("../../modules/auth/password-hash")).shutdownPasswordPool();
    m?.redis.disconnect();
    await executor?.disconnect();
    if (tenantId) await dropTenants(db, [tenantId]);
    await Promise.all([db.$disconnect(), m?.prisma.$disconnect()]);
    vi.unstubAllEnvs();
  });

  // A run waiting on this computer, with one delivery the phone really received.
  async function delivered() {
    const runId = await seedRun(db, { tenantId, companyId, pipelineId }, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId, workspaceId: companyId } });
    const registered = await request("/relay/sessions", { surface: "desktop" });
    const { sessionId: relaySessionId } = await registered.json() as { sessionId: string };
    const action = { tenantId, runId, type: "SPEND" as const, toolName: "test", input: { step: "one" }, amountUsd: null };
    const localActionId = randomUUID();
    const original = { surface: "desktop" as const, tenantId, companyId, pipelineId, runId, relaySessionId, recipientUserId: userId,
      publicKey, ownerSessionId: owner.sessionId, phoneSessionId: phone.sessionId, actionHash: m.computeActionHash(action),
      localTaskId: randomUUID(), localActionId };
    const source = m.pairedOutbox(executor.transaction as never);
    const approvalId = (await m.runWithTenant(tenantId, () =>
      m.issuePairedGrant(executor.transaction as never, async () => ({ original, action, description: "fixture" }))))!;
    await inTenant(async tx => {
      const row = await source.lock(tx, { tenantId, userId, sessionId: owner.sessionId }, { side: "owner", relaySessionId, localActionId });
      expect(await source.claimAndEnqueue(tx, row!, { kind: "approval", id: approvalId })).toBe(true);
    });
    const { sessionId: ownerSessionId } = owner;
    const fields = { tenantId, userId, sessionId: ownerSessionId, ...ids, runId, relaySessionId };
    const sign = async () => {
      const payload = { ...fields, nonce: randomUUID().replace(/-/g, ""), expiresAtMs: Date.now() + 60_000 };
      const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey,
        new TextEncoder().encode(m.stopSigningInput(payload)!))).toString("base64url");
      return { protocol: "braavo.signed-stop", version: 1, algorithm: "ES256", payload, signature };
    };
    return { approvalId, runId, relaySessionId, fields, sign,
      lookup: () => m.runWithTenant(tenantId, () => m.readPairedDestination(executor.transaction as never, approvalId)),
      row: () => db.pairedApproval.findUniqueOrThrow({ where: { approvalId }, select: { revokedAt: true, hostEndedAt: true } }) };
  }
  const post = (op: "review" | "record" | "receipt", body: object, handle = phone.secret, actor = userId) =>
    request("/paired-stops/v1/" + op, body, handle, actor);
  const record = async (approvalId: string, envelope: unknown) => post("record", { approvalId, confirmed: true, envelope });
  const stops = (runId: string) => db.$queryRaw<{ nonce: string }[]>`
    SELECT nonce FROM paired_audit.stops WHERE tenant_id = ${tenantId} AND run_id = ${runId}`;

  it("records a Stop after kill and lookup, and gives the phone its lost receipt again", async () => {
    const d = await delivered();
    // The paired review names the relay session the phone will sign, and only while the switch is on.
    const review = async () => await (await request(`/approvals/${d.approvalId}/paired/review`, {}, phone.secret)).json() as Record<string, unknown>;
    expect(await review()).toMatchObject({ relaySessionId: d.relaySessionId, fields: { runId: d.runId } });
    vi.stubEnv("PAIRED_PHONE_STOP", "false");
    expect(Object.keys(await review()).sort()).toEqual(["action", "companyId", "fields", "pipelineId", "surface"]);
    vi.stubEnv("PAIRED_PHONE_STOP", "true");
    expect(await (await post("review", { approvalId: d.approvalId })).json()).toEqual({ fields: d.fields });

    expect((await request(`/relay/sessions/${d.relaySessionId}/commands`, { type: "kill" })).status).toBe(202);
    expect(await d.lookup()).toBeNull(); // this lookup used to make the Stop unrecordable
    const ended = await d.row();
    expect(ended.hostEndedAt).toBeInstanceOf(Date);
    expect(ended.hostEndedAt).toEqual(ended.revokedAt);
    expect((await request(`/runs/${d.runId}/stop`)).status).toBe(200);
    expect((await request(`/approvals/${d.approvalId}/paired/review`, {}, phone.secret)).status).toBe(404); // no decision any more

    const envelope = await d.sign();
    const { nonce } = envelope.payload;
    expect((await post("receipt", { approvalId: d.approvalId, nonce })).status).toBe(404); // nothing recorded yet
    const answer = await record(d.approvalId, envelope);
    expect(answer.status).toBe(200);
    const saved = await answer.json() as { receipt: object };
    expect(saved).toEqual({ recorded: true, receipt: expect.objectContaining({ decision: "STOPPED" }), attempt: { runId: d.runId, nonce } });

    // The answer above got lost: a resent request is a replay, the receipt route still knows it.
    expect((await record(d.approvalId, envelope)).status).toBe(404);
    for (let i = 0; i < 2; i++) {
      const again = await post("receipt", { approvalId: d.approvalId, nonce });
      expect(again.status).toBe(200);
      expect(again.headers.get("cache-control")).toBe("private, no-store");
      expect(await again.json()).toEqual(saved);
    }
    expect(await stops(d.runId)).toEqual([{ nonce }]); // reading never records
    const other = await delivered();
    for (const refused of [
      post("receipt", { approvalId: d.approvalId, nonce: "0".repeat(32) }),
      post("receipt", { approvalId: other.approvalId, nonce }),
      post("receipt", { approvalId: d.approvalId, nonce }, owner.secret),
      post("receipt", { approvalId: d.approvalId, nonce }, phone.secret, peer),
      post("receipt", { approvalId: d.approvalId, nonce }, ""),
      post("receipt", { approvalId: d.approvalId, nonce, runId: d.runId }),
    ]) expect((await refused).status).toBe(404);
    vi.stubEnv("PAIRED_PHONE_STOP", "false");
    expect((await post("receipt", { approvalId: d.approvalId, nonce })).status).toBe(404);
    vi.stubEnv("PAIRED_PHONE_STOP", "true");
    // The pairing session does not look at the company: here the database function itself refuses.
    await db.companyMember.deleteMany({ where: { tenantId, companyId, userId } });
    expect((await post("receipt", { approvalId: d.approvalId, nonce })).status).toBe(404);
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    expect((await post("receipt", { approvalId: d.approvalId, nonce })).status).toBe(200);
  }, 60_000);

  it("also records after the host's own end marker, but never once the 120 s are over", async () => {
    for (const [age, status] of [[110, 200], [121, 404]] as const) {
      const d = await delivered();
      await m.redis.set(m.relayHostEnd(tenantId, d.relaySessionId), "ended", "EX", 60);
      expect(await d.lookup()).toBeNull();
      expect((await d.row()).hostEndedAt).not.toBeNull();
      await db.$transaction([
        db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
        db.$executeRaw`UPDATE paired_approvals SET revoked_at = v.t, host_ended_at = v.t
          FROM (SELECT date_trunc('milliseconds', clock_timestamp()) - ${age}::int * interval '1 second' AS t) v
          WHERE approval_id = ${d.approvalId}`,
      ]);
      expect((await post("review", { approvalId: d.approvalId })).status, `${age} s`).toBe(status);
      expect((await record(d.approvalId, await d.sign())).status, `${age} s`).toBe(status);
      expect(await stops(d.runId)).toHaveLength(status === 200 ? 1 : 0);
    }
  }, 60_000);

  it("takes nothing but a really seen host end for one: every other gone host is final", async () => {
    const gone: Record<string, (d: Awaited<ReturnType<typeof delivered>>) => Promise<unknown>> = {
      "no registry record": d => m.redis.del(m.sessionKey(tenantId, d.relaySessionId)),
      "unknown marker": d => m.redis.set(m.relayHostEnd(tenantId, d.relaySessionId), "1", "EX", 60),
      "another surface": async d => {
        const name = m.sessionKey(tenantId, d.relaySessionId);
        const session = JSON.parse((await m.redis.get(name))!) as object;
        await m.redis.set(name, JSON.stringify({ ...session, surface: "cli", status: "ended" }), "EX", 60);
      },
      "another user's session": async d => {
        const name = m.sessionKey(tenantId, d.relaySessionId);
        const session = JSON.parse((await m.redis.get(name))!) as object;
        await m.redis.set(name, JSON.stringify({ ...session, userId: peer, status: "ended" }), "EX", 60);
      },
    };
    for (const [cause, apply] of Object.entries(gone)) {
      const d = await delivered();
      await apply(d);
      expect(await d.lookup(), cause).toBeNull();
      expect(await d.row(), cause).toEqual({ revokedAt: expect.any(Date), hostEndedAt: null });
      expect((await post("review", { approvalId: d.approvalId })).status, cause).toBe(404);
      expect((await record(d.approvalId, await d.sign())).status, cause).toBe(404);
      expect(await stops(d.runId), cause).toEqual([]);
    }
  }, 60_000);

  it("finds no receipt for a Stop whose transaction rolled back", async () => {
    const d = await delivered();
    const envelope = await d.sign();
    const scope = { tenantId, userId, sessionId: phone.sessionId };
    await expect(inTenant(async tx => {
      expect(await m.commitPairedStop(tx, scope, d.approvalId, envelope)).toBeTruthy();
      throw new Error("rollback stop");
    })).rejects.toThrow("rollback stop");
    expect((await post("receipt", { approvalId: d.approvalId, nonce: envelope.payload.nonce })).status).toBe(404);
    expect((await record(d.approvalId, envelope)).status).toBe(200); // the same attempt may still be recorded
    expect((await post("receipt", { approvalId: d.approvalId, nonce: envelope.payload.nonce })).status).toBe(200);
  }, 60_000);
});
