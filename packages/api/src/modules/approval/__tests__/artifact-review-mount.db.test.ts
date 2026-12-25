import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signedApproval } from "@braavo/core";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { currentTenantId, runWithTenant, runWithoutTenant } from "../../../lib/tenant-context";

// KOD-07, the whole path over HTTP with ARTIFACT_REVIEW on: real sign-in, real pairing sessions from the password, real handles, the
// restricted pairing executor and a real P-256 signature. Only the enrolled key is seeded: enrollment has its own whole-path test.
bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const denied = { status: 403, body: { error: "denied" } };

describe.skipIf(!hasTestDb || !pairingUrl || !process.env.TEST_REDIS_URL)("KOD-07 a plan from the computer, signed on the phone", () => {
  const db = makeClient();
  let pairing: PrismaClient | undefined;
  let closeExecutor: (() => Promise<unknown>) | undefined;
  let server: Server;
  let base: string;
  let seed: Awaited<ReturnType<typeof seedTenant>>;
  let other: Awaited<ReturnType<typeof seedTenant>>;
  const password = randomUUID();

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    vi.stubEnv("ARTIFACT_REVIEW", "true");
    vi.stubEnv("PAIRING_DATABASE_URL", pairingUrl!);
    seed = await seedTenant(db, "kod07-w");
    other = await seedTenant(db, "kod07-x");
    if (process.env.TEST_RUNTIME_DATABASE_URL) {
      // The real start-up check: the pairing role holds every grant this switch needs, and no more.
      const executor = (await (await import("../../../lib/pairing-bootstrap")).bootstrapPairing())!;
      closeExecutor = executor.disconnect;
    } else {
      pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
      const transaction = <T,>(work: (tx: any) => Promise<T>) => pairing!.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${currentTenantId()!}, true)`;
        return work(tx);
      });
      (await import("../../../lib/device-credential-store")).configureCredentialExecutor(transaction);
      (await import("../../auth/pairing-sessions")).configurePairingSessions(transaction, true);
    }
    const { capturePairingHandle } = await import("../../device-pairing/handle");
    const app = express();
    app.set("trust proxy", "loopback");
    app.use(capturePairingHandle, express.json());
    app.use("/artifact-review/v1", (await import("../artifact-review-mount")).artifactReviewMount());
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/artifact-review/v1/";
  });
  beforeEach(() => { vi.stubEnv("ARTIFACT_REVIEW", "true"); });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => {
    if (server) await new Promise(done => server.close(done));
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    const { shutdownPasswordPool } = await import("../../auth/password-hash");
    const { redis } = await import("../../../lib/redis");
    const { prisma } = await import("../../../lib/db");
    await Promise.all([db.$disconnect(), pairing?.$disconnect(), closeExecutor?.(), shutdownPasswordPool(), prisma.$disconnect()]);
    redis.disconnect();
    vi.unstubAllEnvs();
  });

  async function person(at = seed, role: "ADMIN" | "OWNER" | "MEMBER" = "ADMIN", member = true) {
    const { hashPassword } = await import("../../auth/password-hash");
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: at.tenantId, role, email: id + "@example.invalid", emailVerifiedAt: new Date(),
      passwordHash: await hashPassword(password, 4) } });
    if (member) await db.companyMember.create({ data: { tenantId: at.tenantId, companyId: at.companyId, userId: id } });
    return { tenantId: at.tenantId, userId: id, bearer: jwt.sign({ userId: id, tenantId: at.tenantId, role }, process.env.JWT_SECRET!) };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  async function signIn(who: Person, side: "owner" | "phone") {
    const { startPairingSession } = await import("../../auth/pairing-sessions");
    const before = new Set((await db.pairingSession.findMany({ where: { userId: who.userId } })).map(row => row.id));
    const handle = (await runWithTenant(who.tenantId, () => startPairingSession(who, side, password)))!;
    const row = (await db.pairingSession.findMany({ where: { userId: who.userId, side } })).find(r => !before.has(r.id))!;
    return { handle, id: row.id };
  }

  async function paired(who: Person) {
    const owner = await signIn(who, "owner");
    const phone = await signIn(who, "phone");
    const keys = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey)).toString("hex");
    const binding = { deviceId: "phone:" + randomUUID(), keyId: "key:" + randomUUID() };
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.deviceCredential.create({ data: { ...binding, tenantId: who.tenantId, userId: who.userId, publicKey, sessionId: owner.id,
        phoneSession: phone.id, challengeHash: sha(publicKey), authorizedAt: new Date(Date.now() - 1000), validUntil: new Date(Date.now() + 60_000),
        enrolledAt: new Date(), delegationId: sha(randomUUID()) } }),
    ]);
    return { ...who, owner, phone, binding, publicKey, privateKey: keys.privateKey };
  }
  type Pair = Awaited<ReturnType<typeof paired>>;

  async function call(op: string, body: unknown, who: { bearer: string }, handle?: string) {
    const res = await fetch(base + op, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
      authorization: "Bearer " + who.bearer, "x-forwarded-proto": "https", ...(handle ? { "x-braavo-pairing-handle": handle } : {}) } });
    return { status: res.status, body: await res.json() as any };
  }
  const cliSession = "cli-" + randomUUID();
  const draft = (text: string, kind = "PLAN") => ({ kind, sessionId: cliSession, revision: randomUUID() as string, digest: sha(text), text });
  const publish = (p: Pair, d: ReturnType<typeof draft>, replaces: string | null = null, pipelineId = seed.pipelineId) =>
    call("publish", { pipelineId, replaces, draft: d }, p, p.owner.handle);
  async function sign(p: Pair, preview: any, decision: "APPROVED" | "REJECTED") {
    const payload = { ...preview.signing, decision };
    const bytes = new TextEncoder().encode(signedApproval.signingInput(payload)!);
    return { version: "artifact-review.v1", complete: true, revision: preview.revision, digest: preview.digest, decision,
      envelope: { protocol: "braavo.signed-approval", algorithm: "ES256", version: 1, payload,
        signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, p.privateKey, bytes)).toString("base64url") } };
  }
  async function decide(p: Pair, approvalId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
    const preview = await call("preview", { approvalId }, p, p.phone.handle);
    expect(preview.status).toBe(200);
    return call("decide", { approvalId, confirmation: await sign(p, preview.body, decision) }, p, p.phone.handle);
  }
  const run = (p: Pair, d: { revision: string }) => db.artifactDraft.findUniqueOrThrow({ where: { revision: d.revision }, include: { run: true } });
  const proofless = (revision: string) => ({ revision, kind: "PLAN", digest: sha(revision), draftSessionId: "cli", abortedAt: new Date(), clearedText: null });
  const proof = (d: ReturnType<typeof draft>) => ({ revision: d.revision, digest: d.digest, sessionId: d.sessionId });

  it("publishes, waits on the phone, is signed once and reads back, and starts nothing", async () => {
    const p = await paired(await person());
    const d = draft("Complete plan for the phone. ğ مرحبا");
    expect(await call("pending", {}, p, p.phone.handle)).toEqual({ status: 200, body: { serverNowMs: expect.any(Number), review: null } });
    const { status, body } = await publish(p, d);
    expect([status, Object.keys(body)]).toEqual([200, ["approvalId"]]);
    const { approvalId } = body;
    const stored = await run(p, d);
    expect(stored.run).toMatchObject({ status: "WAITING_APPROVAL", tenantId: p.tenantId, ownerUserId: p.userId, pipelineId: seed.pipelineId });
    expect(stored.runId).toMatch(/^pdr_/);

    const waiting = await call("pending", {}, p, p.phone.handle);
    expect(waiting.body.review).toMatchObject({ approvalId, runId: stored.runId, sessionId: p.owner.id, kind: "PLAN", revision: d.revision,
      digest: d.digest, references: { sessionRef: expect.any(String), phoneSessionRef: expect.any(String), deviceRef: expect.any(String),
        actorRef: expect.any(String), tenantRef: expect.any(String), runRef: expect.any(String), approvalRef: expect.any(String), actionRef: expect.any(String) } });
    expect(JSON.stringify(waiting.body)).not.toContain("Complete plan");
    const left = waiting.body.review.expiresAtMs - waiting.body.serverNowMs;
    expect(left).toBeGreaterThan(60_000);
    expect(left).toBeLessThanOrEqual(300_000);

    const preview = await call("preview", { approvalId }, p, p.phone.handle);
    expect(preview.body).toMatchObject({ kind: "PLAN", text: d.text, complete: true, signing: { ...p.binding, runId: stored.runId, approvalId,
      actionHash: waiting.body.review.actionHash, nonce: waiting.body.review.nonce, expiresAtMs: waiting.body.review.expiresAtMs } });
    expect(await call("outcome", { approvalId }, p, p.owner.handle)).toEqual(denied);
    const confirmation = await sign(p, preview.body, "APPROVED");
    const [first, second] = await Promise.all([0, 1].map(() => call("decide", { approvalId, confirmation }, p, p.phone.handle)));
    expect([first.status, second.status].sort()).toEqual([200, 403]);

    const outcome = await call("outcome", { approvalId }, p, p.owner.handle);
    expect(outcome.body).toMatchObject({ approvalId, revision: d.revision, decision: "APPROVED", committed: true, executes: false });
    const after = await run(p, d);
    expect(after).toMatchObject({ clearedText: null, digest: d.digest, run: { status: "CANCELLED" } });
    expect(after.run.completedAt).toBeInstanceOf(Date);
    expect(await db.runStep.count({ where: { runId: stored.runId } })).toBe(0);
    const { nonExecutableRun } = await import("../../run/anchor-run");
    expect(nonExecutableRun(stored.runId)).toBe(true);
    expect((await call("pending", {}, p, p.phone.handle)).body.review).toBeNull();
    // The same revision is never published again.
    expect(await publish(p, d)).toEqual(denied);
  });

  it("answers the same person's later sign-in, and stops when the publishing session was revoked", async () => {
    const who = await person();
    const p = await paired(who);
    const d = draft("Spec to read back later", "SPEC");
    const { approvalId } = (await publish(p, d)).body;
    expect((await decide(p, approvalId, "REJECTED")).status).toBe(200);
    const later = await signIn(who, "owner");
    const read = (body: object, handle = later.handle, as: { bearer: string } = who) => call("outcome", { approvalId, ...body }, as, handle);
    expect(await read({})).toEqual(denied);
    for (const wrong of [{ revision: randomUUID() }, { digest: sha("other") }, { sessionId: "cli-other" }])
      expect(await read({ draft: { ...proof(d), ...wrong } })).toEqual(denied);
    const colleague = await person();
    expect(await read({ draft: proof(d) }, (await signIn(colleague, "owner")).handle, colleague)).toEqual(denied);
    expect(await read({ draft: proof(d) }, p.phone.handle)).toEqual(denied);
    // Ran out is not revoked.
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`UPDATE pairing_sessions SET authenticated_at = now() - interval '9 minutes', expires_at = now() - interval '4 minutes' WHERE id = ${p.owner.id}`]);
    expect((await read({ draft: proof(d) })).body).toMatchObject({ decision: "REJECTED", committed: true });
    const { retirePairingSessions } = await import("../../auth/pairing-sessions");
    await runWithTenant(who.tenantId, () => retirePairingSessions(who.userId));
    const again = await signIn(who, "owner");
    expect(await read({ draft: proof(d) }, again.handle)).toEqual(denied);
  });

  it("replaces only the review it names, on the same run", async () => {
    const p = await paired(await person());
    const one = draft("First"), two = draft("Second"), three = draft("Third");
    const first = (await publish(p, one)).body.approvalId;
    expect(await publish(p, two, randomUUID())).toEqual(denied);
    const second = (await publish(p, two, first)).body.approvalId;
    expect(second).toEqual(expect.any(String));
    expect(await run(p, one)).toMatchObject({ clearedText: null });
    expect((await run(p, two)).runId).toBe((await run(p, one)).runId);
    expect((await call("outcome", { approvalId: first }, p, p.owner.handle)).body).toMatchObject({ decision: "INVALIDATED", committed: false });
    expect(await call("preview", { approvalId: first }, p, p.phone.handle)).toEqual(denied);
    // A refused replacement leaves the review and its text as they were.
    expect(await publish(p, three, first)).toEqual(denied);
    expect(await publish(p, { ...three, digest: sha("not this") }, second)).toEqual(denied);
    expect(await run(p, two)).toMatchObject({ clearedText: "Second", run: { status: "WAITING_APPROVAL" } });
    // Ending the old revision does not end the new one.
    expect((await call("abort", { revision: one.revision }, p, p.owner.handle)).body).toEqual({ aborted: true });
    expect((await call("pending", {}, p, p.phone.handle)).body.review.approvalId).toBe(second);
    expect((await run(p, two)).run.status).toBe("WAITING_APPROVAL");
    expect((await decide(p, second)).status).toBe(200);
  });

  it("aborts without the phone; against a signature exactly one of them wins", async () => {
    const p = await paired(await person());
    const d = draft("To be withdrawn");
    const { approvalId } = (await publish(p, d)).body;
    expect(await call("abort", { revision: d.revision, approvalId: randomUUID() }, p, p.owner.handle)).toEqual(denied);
    expect(await call("abort", { revision: d.revision }, p, p.phone.handle)).toEqual(denied);
    const preview = (await call("preview", { approvalId }, p, p.phone.handle)).body;
    const confirmation = await sign(p, preview, "APPROVED");
    const [signed, aborted] = await Promise.all([call("decide", { approvalId, confirmation }, p, p.phone.handle),
      call("abort", { revision: d.revision, approvalId }, p, p.owner.handle)]);
    expect([signed.status, aborted.status].sort()).toEqual([200, 403]);
    const outcome = (await call("outcome", { approvalId }, p, p.owner.handle)).body;
    expect(outcome.decision).toBe(signed.status === 200 ? "APPROVED" : "INVALIDATED");
    expect(await run(p, d)).toMatchObject({ clearedText: null, run: { status: "CANCELLED" } });

    const gone = draft("Phone unlinked");
    const open = (await publish(p, gone)).body.approvalId;
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.deviceCredential.updateMany({ where: { publicKey: p.publicKey }, data: { revokedAt: new Date() } })]);
    expect(await call("preview", { approvalId: open }, p, p.phone.handle)).toEqual(denied);
    expect(await call("pending", {}, p, p.phone.handle)).toEqual(denied);
    expect((await call("abort", { revision: gone.revision, approvalId: open }, p, p.owner.handle)).body).toEqual({ aborted: true });
    expect(await publish(p, draft("No phone"))).toEqual(denied);
    expect(await db.run.count({ where: { ownerUserId: p.userId, status: "WAITING_APPROVAL" } })).toBe(0);
  });

  it("refuses foreign people, tenants and workflows, and leaves nothing behind", async () => {
    const p = await paired(await person());
    const q = await paired(await person());
    const x = await paired(await person(other));
    const d = draft("Mine");
    const { approvalId } = (await publish(p, d)).body;
    for (const [who, handle] of [[q, q.phone.handle], [x, x.phone.handle], [q, p.phone.handle], [x, p.phone.handle]] as const) {
      expect(await call("preview", { approvalId }, who, handle)).toEqual(denied);
      expect((await call("pending", {}, who, handle)).body.review ?? null).toBeNull();
    }
    for (const who of [q, x]) {
      expect(await call("abort", { revision: d.revision, approvalId }, who, who.owner.handle)).toEqual(denied);
      expect(await call("outcome", { approvalId, draft: proof(d) }, who, who.owner.handle)).toEqual(denied);
      expect(await publish(who, draft("Over it"), approvalId, who.tenantId === seed.tenantId ? seed.pipelineId : other.pipelineId)).toEqual(denied);
    }
    expect(await publish(x, draft("Foreign workflow"))).toEqual(denied);
    // Not a member of the company, or no right to decide: no run is made.
    const outsider = await paired(await person(seed, "ADMIN", false));
    const { memberCompany } = await import("../../../lib/company-scope");
    const sees = await db.company.count({ where: { id: seed.companyId, ...memberCompany(outsider) } });
    expect((await publish(outsider, draft("Outside"))).status).toBe(sees ? 200 : 403);
    const plain = await person(seed, "MEMBER");
    expect((await call("publish", { pipelineId: seed.pipelineId, replaces: null, draft: draft("Member") }, plain, p.owner.handle)).status).toBe(403);
    // A wrong digest, extra fields, no handle.
    const bad = { ...draft("Body"), digest: sha("another") };
    expect(await publish(q, bad)).toEqual(denied);
    expect(await publish(q, { ...draft("Extra"), tenantId: p.tenantId } as never)).toEqual(denied);
    expect(await call("publish", { pipelineId: seed.pipelineId, replaces: null, draft: draft("None") }, q)).toEqual(denied);
    expect(await db.run.count({ where: { ownerUserId: { in: [q.userId, x.userId] }, status: "WAITING_APPROVAL" } })).toBe(0);
    // Nothing was published, so the corrected body with the same revision goes through.
    expect((await publish(q, { ...bad, digest: sha("Body") })).status).toBe(200);
    expect((await call("pending", {}, p, p.phone.handle)).body.review.approvalId).toBe(approvalId);
  });

  it("erases text and closes the run of a review nobody came back for", async () => {
    const p = await paired(await person());
    const old = draft("Left behind"), next = draft("Next");
    const lost = (await publish(p, old)).body.approvalId;
    const { runId } = await run(p, old);
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`UPDATE artifact_drafts SET cleared_at = now() - interval '6 minutes' WHERE revision = ${old.revision}::uuid`,
      db.$executeRaw`UPDATE artifact_reviews SET expires_at = now() - interval '1 minute' WHERE id = ${lost}`,
      db.run.update({ where: { id: runId }, data: { deadline: new Date(Date.now() - 60_000) } })]);
    expect(await call("preview", { approvalId: lost }, p, p.phone.handle)).toEqual(denied);
    const { approvalId } = (await publish(p, next)).body;
    expect(await run(p, old)).toMatchObject({ clearedText: null, run: { status: "CANCELLED" } });
    expect((await call("pending", {}, p, p.phone.handle)).body.review.approvalId).toBe(approvalId);
  });

  it("the hourly sweep erases what a lost process left, a paused anchor too, with the switch off again", async () => {
    const p = await paired(await person());
    const left = draft("Left by a restart"), live = draft("Still open");
    await publish(p, left);
    const { runId } = await run(p, left);
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`UPDATE artifact_drafts SET cleared_at = now() - interval '6 minutes' WHERE revision = ${left.revision}::uuid`,
      db.$executeRaw`UPDATE artifact_reviews SET expires_at = now() - interval '1 minute' WHERE revision = ${left.revision}`,
      db.run.update({ where: { id: runId }, data: { status: "PAUSED", deadline: new Date(Date.now() - 60_000) } })]);
    const { id: approvalId } = await db.artifactReview.findUniqueOrThrow({ where: { revision: left.revision } });
    const q = await paired(await person());
    await publish(q, live);
    vi.stubEnv("ARTIFACT_REVIEW", "false");
    const { sweepLeftDrafts } = await import("../artifact-review-mount");
    await runWithoutTenant("cron:approval-expiry", sweepLeftDrafts);
    expect(await run(p, left)).toMatchObject({ clearedText: null, run: { status: "CANCELLED" } });
    vi.stubEnv("ARTIFACT_REVIEW", "true");
    expect((await call("outcome", { approvalId }, p, p.owner.handle)).body).toMatchObject({ decision: "INVALIDATED", committed: false });
    expect(await run(q, live)).toMatchObject({ clearedText: "Still open", run: { status: "WAITING_APPROVAL" } });
  });

  it("refuses text the phone cannot show, and more than a day's drafts, replaced ones counted", async () => {
    const p = await paired(await person());
    for (const text of ["turn \u202e around", "\u2066isolated\u2069", "nul \u0000"]) expect(await publish(p, draft(text))).toEqual(denied);
    const first = draft("One");
    const { approvalId } = (await publish(p, first)).body;
    const { runId } = await run(p, first);
    const { dailyDrafts } = await import("../artifact-review-mount");
    // A body that cannot be stored makes no run.
    expect(await publish(p, { ...draft("Wrong"), digest: sha("other") })).toEqual(denied);
    expect(await publish(p, draft(" \n "))).toEqual(denied);
    expect(await db.run.count({ where: { ownerUserId: p.userId } })).toBe(1);
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.artifactDraft.createMany({ data: Array.from({ length: dailyDrafts - 1 }, () => ({ ...proofless(randomUUID()), tenantId: p.tenantId, userId: p.userId,
        runId, sessionId: p.owner.id })) })]);
    expect(await publish(p, draft("Too many"), approvalId)).toEqual(denied);
    expect(await publish(p, draft("Too many"))).toEqual(denied);
    expect((await call("pending", {}, p, p.phone.handle)).body.review.approvalId).toBe(approvalId);
  });

  it("counts a draft that is published again once a day, up to a ceiling (APPROVALS_WAIT)", async () => {
    const p = await paired(await person());
    const { dailyDrafts, dailyPublishings } = await import("../artifact-review-mount");
    const known = draft("The same plan");
    expect((await publish(p, known)).status).toBe(200);
    const { runId } = await run(p, known);
    const again = () => ({ ...known, revision: randomUUID() as string });
    const seedDrafts = (count: number, same: boolean) => db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.artifactDraft.createMany({ data: Array.from({ length: count }, () => ({ ...proofless(randomUUID()), ...(same ? { digest: known.digest, draftSessionId: cliSession } : {}),
        tenantId: p.tenantId, userId: p.userId, runId, sessionId: p.owner.id })) })]);
    await seedDrafts(dailyDrafts, true);
    expect(await publish(p, again())).toEqual(denied); // the switch is OFF: as it was
    vi.stubEnv("APPROVALS_WAIT", "true");
    try {
      expect((await publish(p, again())).status).toBe(200);
      expect((await publish(p, draft("Another plan"))).status).toBe(200);
      await seedDrafts(dailyDrafts - 2, false);
      // The day's drafts are used up: a new one is refused, one of them may come again.
      expect(await publish(p, draft("One more plan"))).toEqual(denied);
      expect((await publish(p, again())).status).toBe(200);
      await seedDrafts(dailyPublishings, true);
      expect(await publish(p, again())).toEqual(denied);
    } finally { vi.stubEnv("APPROVALS_WAIT", "false"); }
  });

  it("does not exist while the switch is off", async () => {
    const p = await paired(await person());
    vi.stubEnv("ARTIFACT_REVIEW", "false");
    for (const [op, side] of [["publish", "owner"], ["abort", "owner"], ["outcome", "owner"], ["pending", "phone"], ["preview", "phone"], ["decide", "phone"]] as const)
      expect((await call(op, {}, p, p[side].handle)).status).toBe(404);
    expect(await db.run.count({ where: { ownerUserId: p.userId } })).toBe(0);
  });
});
