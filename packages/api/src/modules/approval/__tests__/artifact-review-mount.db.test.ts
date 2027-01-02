import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { signedApproval } from "@braavo/core";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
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
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true"); // the start-up check below asks for these grants too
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
  beforeEach(() => { vi.stubEnv("ARTIFACT_REVIEW", "true"); vi.stubEnv("ARTIFACT_REVIEW_WORDS", "false"); });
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

  // ---- Words with a rejection: contract version 2, ARTIFACT_REVIEW_WORDS ----
  const v2 = "artifact-review.v2";
  const words = "Önce testleri yaz.\nSonra \"küçük\" adımlara böl 👍🏽 مرحبا";
  const publishV2 = (p: Pair, d: ReturnType<typeof draft>, replaces: string | null = null) =>
    call("publish", { pipelineId: seed.pipelineId, replaces, version: v2, draft: d }, p, p.owner.handle);
  const previewV2 = (p: Pair, approvalId: string) => call("preview", { approvalId, version: v2 }, p, p.phone.handle);
  const outcomeV2 = (p: Pair, approvalId: string, more: object = {}, handle = p.owner.handle) => call("outcome", { approvalId, version: v2, ...more }, p, handle);
  /** What a phone that knows version 2 sends. `over` changes the body after the signature. */
  async function signWords(p: Pair, preview: any, text = words, over: object = {}, signedText = text) {
    const payload = { ...preview.signing, decision: "REJECTED", wordsDigest: sha(signedText) };
    const bytes = new TextEncoder().encode(signedApproval.wordsSigningInput(payload)!);
    return { version: v2, complete: true, revision: preview.revision, digest: preview.digest, decision: "REJECTED", words: text,
      envelope: { protocol: "braavo.signed-approval", algorithm: "ES256", version: 2, payload,
        signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, p.privateKey, bytes)).toString("base64url") }, ...over };
  }
  const send = (p: Pair, approvalId: string, confirmation: object) => call("decide", { approvalId, confirmation }, p, p.phone.handle);
  /** A plan that was rejected with words, not yet read on the computer. */
  async function rejected(p: Pair, text = words) {
    const d = draft("Plan " + randomUUID());
    const { approvalId } = (await publishV2(p, d)).body;
    const receipt = await send(p, approvalId, await signWords(p, (await previewV2(p, approvalId)).body, text));
    expect(receipt.status).toBe(200);
    return { d, approvalId, receipt: receipt.body };
  }
  /** Time passes for an answered draft. */
  const later = (d: { revision: string }, minutes = 6) => db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
    db.$executeRaw`UPDATE artifact_drafts SET aborted_at = aborted_at - make_interval(mins => ${minutes}::int) WHERE revision = ${d.revision}::uuid`]);

  it("carries the words of a rejection to the computer once, and erases them as they are read", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const p = await paired(await person());
    const { d, approvalId, receipt } = await rejected(p);
    expect(receipt).toMatchObject({ protocol: "braavo.decision-audit", version: 2, decision: "REJECTED", wordsDigest: sha(words) });
    expect(JSON.stringify(receipt)).not.toContain("testleri");
    expect(await run(p, d)).toMatchObject({ clearedText: null, words, wordsDigest: sha(words), run: { status: "CANCELLED" } });
    // A computer that does not name version 2 is answered as before, and takes nothing away.
    const plain = { version: "artifact-review.v1", approvalId, revision: d.revision, decision: "REJECTED", committed: true, executes: false,
      receiptRef: receipt.receiptRef, decidedAtMs: receipt.decidedAtMs };
    expect((await call("outcome", { approvalId }, p, p.owner.handle)).body).toEqual(plain);
    const answers = await Promise.all([0, 1, 2].map(() => outcomeV2(p, approvalId)));
    expect(answers.map(a => a.body.words).filter(Boolean)).toEqual([words]); // one of three at once
    for (const { body } of answers) expect({ ...body, words: null }).toEqual({ ...plain, version: v2, words: null, wordsDigest: sha(words) });
    expect(await run(p, d)).toMatchObject({ words: null, wordsDigest: sha(words) });
    expect((await call("outcome", { approvalId }, p, p.owner.handle)).body).toEqual(plain);
  });

  it("offers version 2 only where phone, computer and server know it, and keeps every other answer in version 1", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const p = await paired(await person());
    const version = async (approvalId: string, knows: boolean) => (await (knows ? previewV2(p, approvalId) : call("preview", { approvalId }, p, p.phone.handle))).body.version;
    const older = (await publish(p, draft("An older computer"))).body.approvalId;
    expect([await version(older, true), await version(older, false)]).toEqual(["artifact-review.v1", "artifact-review.v1"]);
    expect(await send(p, older, await signWords(p, (await previewV2(p, older)).body))).toEqual(denied);
    const newer = (await publishV2(p, draft("A newer computer"), older)).body.approvalId;
    expect([await version(newer, true), await version(newer, false)]).toEqual([v2, "artifact-review.v1"]);
    expect(await call("preview", { approvalId: newer, version: "artifact-review.v3" }, p, p.phone.handle)).toEqual(denied);
    const { body } = await previewV2(p, newer);
    expect({ ...body, version: "artifact-review.v1" }).toEqual((await call("preview", { approvalId: newer }, p, p.phone.handle)).body);
    // Without words: signed, received and read back as version 1, also between two that know version 2.
    expect((await send(p, newer, await sign(p, body, "REJECTED"))).body).toMatchObject({ version: 1, decision: "REJECTED" });
    const answer = (await outcomeV2(p, newer)).body;
    expect(answer).toMatchObject({ version: "artifact-review.v1", decision: "REJECTED" });
    expect(Object.keys(answer)).not.toContain("words");
    const yes = (await publishV2(p, draft("Approved"))).body.approvalId;
    expect((await send(p, yes, await sign(p, (await previewV2(p, yes)).body, "APPROVED"))).status).toBe(200);
    expect((await outcomeV2(p, yes)).body).toMatchObject({ version: "artifact-review.v1", decision: "APPROVED" });
  });

  it("refuses words that are not the signed ones, with an approval, too long or unshowable, and leaves the review open", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const p = await paired(await person());
    const d = draft("To be refused");
    const { approvalId } = (await publishV2(p, d)).body;
    const preview = (await previewV2(p, approvalId)).body;
    const good = await signWords(p, preview);
    const plainNo = await sign(p, preview, "REJECTED");
    const bad: [string, object][] = [
      ["changed words", { ...good, words: words + "." }],
      ["a changed digest", { ...good, words: "other", envelope: { ...good.envelope, payload: { ...good.envelope.payload, wordsDigest: sha("other") } } }],
      ["words that were not signed", await signWords(p, preview, words, {}, "other")],
      ["no words", { ...good, words: undefined }],
      ["an approval", { ...good, decision: "APPROVED" }],
      ["an approval signed as one", { ...(await sign(p, preview, "APPROVED")), version: v2, words }],
      ["a version 1 signature", { ...good, envelope: plainNo.envelope }],
      ["words beside a version 1 answer", { ...plainNo, words }],
      ["a version 2 signature in a version 1 answer", { ...plainNo, envelope: good.envelope }],
      ["another revision", { ...good, revision: randomUUID() }],
      ["another digest", { ...good, digest: sha("x") }],
      ["an extra field", { ...good, note: "x" }],
      ["too long", await signWords(p, preview, "a".repeat(1001))],
      ["blank", await signWords(p, preview, " \n\t")],
      ["empty", await signWords(p, preview, "")],
      ["a turned direction", await signWords(p, preview, "turn \u202e around")],
      ["an escape sequence", await signWords(p, preview, "red \u001b[31m")],
      ["a half pair", await signWords(p, preview, "half \ud83d")],
    ];
    for (const [name, confirmation] of bad) expect(await send(p, approvalId, confirmation), name).toEqual(denied);
    expect(await run(p, d)).toMatchObject({ clearedText: "To be refused", words: null, wordsDigest: null, run: { status: "WAITING_APPROVAL" } });
    expect(await outcomeV2(p, approvalId)).toEqual(denied);
    const both = await Promise.all([send(p, approvalId, good), send(p, approvalId, plainNo)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 403]);
    expect((await run(p, d)).words).toBe(both[0].status === 200 ? words : null);
  });

  it("gives the words to the publishing computer alone", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const who = await person();
    const p = await paired(who);
    const { d, approvalId } = await rejected(p);
    const mine = await signIn(who, "owner");
    const colleague = await person(), stranger = await person(other);
    expect(await outcomeV2(p, approvalId, {}, mine.handle)).toEqual(denied);
    expect(await outcomeV2(p, approvalId, { draft: { ...proof(d), sessionId: "cli-other" } }, mine.handle)).toEqual(denied);
    for (const x of [colleague, stranger])
      expect(await call("outcome", { approvalId, version: v2, draft: proof(d) }, x, (await signIn(x, "owner")).handle)).toEqual(denied);
    expect(await outcomeV2(p, approvalId, { draft: proof(d) }, p.phone.handle)).toEqual(denied);
    expect((await run(p, d)).words).toBe(words);
    // A later sign-in of the same person names the draft and reads them, once.
    expect((await outcomeV2(p, approvalId, { draft: proof(d) }, mine.handle)).body).toMatchObject({ version: v2, words });
    expect((await outcomeV2(p, approvalId, { draft: proof(d) }, mine.handle)).body).toMatchObject({ version: v2, words: null, wordsDigest: sha(words) });
  });

  it("erases words nobody asked for: too late, by the next publish, by the hourly sweep, with the account", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const { sweepLeftDrafts } = await import("../artifact-review-mount");
    const hourly = () => runWithoutTenant("cron:approval-expiry", sweepLeftDrafts);
    const p = await paired(await person());
    // Asked too late, before any sweep: not given any more, and gone.
    const late = await rejected(p);
    await later(late.d);
    expect((await outcomeV2(p, late.approvalId)).body).toMatchObject({ version: v2, words: null, wordsDigest: sha(words) });
    expect((await run(p, late.d)).words).toBeNull();
    // The person's next publish: what is over goes, what is not stays.
    const over = await rejected(p), live = await rejected(p, "Still waiting");
    await later(over.d);
    await publishV2(p, draft("Next"));
    expect([(await run(p, over.d)).words, (await run(p, live.d)).words]).toEqual([null, "Still waiting"]);
    // The hourly sweep, with both switches off again.
    await later(live.d, 4);
    await hourly();
    expect((await run(p, live.d)).words).toBe("Still waiting");
    await later(live.d, 2);
    vi.stubEnv("ARTIFACT_REVIEW", "false");
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "false");
    await hourly();
    expect(await run(p, live.d)).toMatchObject({ words: null, wordsDigest: sha("Still waiting") });
    vi.stubEnv("ARTIFACT_REVIEW", "true");
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    // Withdrawn and replaced: no words ever stood there. An answer that is there is not withdrawn, and its words stay readable.
    const gone = draft("Withdrawn");
    const { approvalId } = (await publishV2(p, gone)).body;
    const signed = await signWords(p, (await previewV2(p, approvalId)).body);
    expect((await call("abort", { revision: gone.revision, approvalId }, p, p.owner.handle)).status).toBe(200);
    expect(await send(p, approvalId, signed)).toEqual(denied);
    expect(await run(p, gone)).toMatchObject({ words: null, wordsDigest: null });
    expect((await outcomeV2(p, approvalId)).body).toMatchObject({ version: "artifact-review.v1", decision: "INVALIDATED" });
    const answered = await rejected(p);
    expect(await call("abort", { revision: answered.d.revision }, p, p.owner.handle)).toEqual(denied);
    expect((await outcomeV2(p, answered.approvalId)).body.words).toBe(words);
    // The account.
    const last = await rejected(p);
    await db.$transaction([db.run.deleteMany({ where: { ownerUserId: p.userId } }), db.user.delete({ where: { id: p.userId } })]);
    expect(await db.artifactDraft.count({ where: { revision: last.d.revision } })).toBe(0);
  });

  it("gives them to one of three readers that wait for the same row", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const p = await paired(await person());
    const { d, approvalId } = await rejected(p);
    let reads!: Promise<any[]>;
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT 1 FROM artifact_drafts WHERE revision = ${d.revision}::uuid FOR UPDATE`;
      reads = Promise.all([0, 1, 2].map(() => outcomeV2(p, approvalId)));
      await vi.waitFor(async () => expect((await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid)
        WHERE NOT l.granted AND l.locktype IN ('transactionid', 'tuple') AND a.datname = current_database() AND a.query ILIKE '%UPDATE%artifact_drafts%'`).length)
        .toBe(3), { timeout: 5_000 });
    }, { timeout: 10_000 });
    expect((await reads).map(a => a.body.words).sort()).toEqual([words, null, null].sort());
  });

  it("the hourly sweep finds words of any age, their anchor closed long ago", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const { sweepLeftDrafts } = await import("../artifact-review-mount");
    for (const hours of [49, 24 * 400]) {
      const p = await paired(await person()), q = await paired(await person());
      const { d } = await rejected(p), fresh = (await rejected(q, "Still waiting")).d;
      await later(d, hours * 60);
      await db.$executeRaw`UPDATE runs SET created_at = created_at - make_interval(hours => ${hours}::int), deadline = deadline - make_interval(hours => ${hours}::int),
        completed_at = completed_at - make_interval(hours => ${hours}::int) WHERE id = ${(await run(p, d)).runId}`;
      await runWithoutTenant("cron:approval-expiry", sweepLeftDrafts);
      expect(await run(p, d)).toMatchObject({ words: null, wordsDigest: sha(words) });
      expect((await run(q, fresh)).words).toBe("Still waiting");
    }
  });

  it("the hourly sweep finds them by the index of the drafts that hold words, past thousands that hold none", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const [index] = await db.$queryRaw<{ valid: boolean; definition: string }[]>`SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS definition
      FROM pg_index i WHERE i.indexrelid = to_regclass('public.artifact_drafts_left_words_idx')`;
    expect(index).toEqual({ valid: true, definition:
      "CREATE INDEX artifact_drafts_left_words_idx ON public.artifact_drafts USING btree (tenant_id, user_id) WHERE (words IS NOT NULL)" });
    const { sweepLeftDrafts } = await import("../artifact-review-mount");
    const store = await import("../../../lib/device-credential-store");
    const p = await paired(await person()), q = await paired(await person());
    const { d } = await rejected(p), fresh = (await rejected(q, "Still waiting")).d;
    await later(d, 60 * 72);
    const { runId } = await run(p, d);
    const ended = 5_000;
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`UPDATE runs SET created_at = created_at - interval '72 hours' WHERE id = ${runId}`, // only the search for words looks at this person
      db.$executeRaw`INSERT INTO artifact_drafts (tenant_id, user_id, run_id, session_id, draft_session_id, kind, revision, digest, cleared_at, aborted_at, takes_words, words_digest)
        SELECT tenant_id, user_id, run_id, session_id, draft_session_id, kind, gen_random_uuid(), digest, cleared_at, aborted_at, true, words_digest
        FROM artifact_drafts, generate_series(1, ${ended}::int) WHERE revision = ${d.revision}::uuid`]);
    await db.$executeRawUnsafe("ANALYZE artifact_drafts");
    // What the database counts inside each transaction of the sweep: uses of the index, and every draft read on any way.
    const counted = async (tx: any) => (await tx.$queryRaw`SELECT
      pg_stat_get_xact_numscans('artifact_drafts_left_words_idx'::regclass)::int AS used, (seq_tup_read + idx_tup_fetch)::int AS read
      FROM pg_stat_xact_user_tables WHERE relname = 'artifact_drafts'`)[0] as { used: number; read: number };
    const sum = { used: 0, read: 0 };
    const authority = store.pairingAuthority()!;
    vi.spyOn(store, "pairingAuthority").mockReturnValue(work => authority(async tx => {
      const before = await counted(tx), result = await work(tx), after = await counted(tx);
      sum.used += after.used - before.used;
      sum.read += after.read - before.read;
      return result;
    }));
    await runWithoutTenant("cron:approval-expiry", sweepLeftDrafts);
    expect(sum.used).toBeGreaterThan(0);
    expect(sum.read).toBeLessThan(ended / 5);
    expect(await run(p, d)).toMatchObject({ words: null, wordsDigest: sha(words) });
    expect((await run(q, fresh)).words).toBe("Still waiting");
    expect(await db.artifactDraft.count({ where: { runId, words: null, wordsDigest: sha(words) } })).toBe(ended + 1);
  });

  it("erases them by its own timer after the answer", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const p = await paired(await person());
    const timers: Array<() => void> = [];
    const real = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...rest: unknown[]) => {
      if (ms === 305_000) { timers.push(fn); return { unref() {} }; }
      return (real as any)(fn, ms, ...rest);
    }) as never);
    const { d } = await rejected(p);
    spy.mockRestore();
    expect(timers).toHaveLength(2); // one for the text, from the publishing on, one for the words, from the answer on
    await later(d);
    timers[1]!();
    await vi.waitFor(async () => expect((await run(p, d)).words).toBeNull(), { timeout: 5_000 });
  });

  it("writes the words into no log, no audit line and no run", async () => {
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const { logger } = await import("../../../lib/logger");
    const written: unknown[] = [];
    for (const level of ["trace", "debug", "info", "warn", "error", "fatal"] as const)
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => { written.push(args); }) as never);
    for (const level of ["log", "info", "warn", "error"] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { written.push(args); });
    const p = await paired(await person());
    const secret = "only-for-the-computer-" + randomUUID();
    const { d, approvalId } = await rejected(p, secret);
    const open = (await publishV2(p, draft("Open"))).body.approvalId;
    expect(await send(p, open, { ...(await signWords(p, (await previewV2(p, open)).body, secret)), digest: sha("x") })).toEqual(denied);
    expect((await outcomeV2(p, approvalId)).body.words).toBe(secret);
    const rows = [await db.activityLog.findMany({ where: { tenantId: p.tenantId, actor: p.userId } }), (await run(p, d)).run,
      await db.artifactReview.findMany({ where: { userId: p.userId } }), await db.artifactDraft.findMany({ where: { userId: p.userId } })];
    expect(rows[0]).not.toHaveLength(0);
    expect(JSON.stringify([written.map(String), written, rows], (_, v) => typeof v === "bigint" ? String(v) : v)).not.toContain(secret);
  });

  it("answers as before while the switch is off, whatever a client names", async () => {
    const p = await paired(await person());
    const d = draft("Switched off");
    const { approvalId } = (await publishV2(p, d)).body;
    expect((await run(p, d)).takesWords).toBe(false);
    const preview = (await previewV2(p, approvalId)).body;
    expect(preview.version).toBe("artifact-review.v1");
    expect(await send(p, approvalId, await signWords(p, preview))).toEqual(denied);
    expect((await send(p, approvalId, await sign(p, preview, "REJECTED"))).body.version).toBe(1);
    expect((await outcomeV2(p, approvalId)).body).toMatchObject({ version: "artifact-review.v1", decision: "REJECTED" });
    // Turned off in between: no words are taken or given, and the phone may still say no.
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "true");
    const kept = await rejected(p);
    const open = draft("Open at the change");
    const second = (await publishV2(p, open)).body.approvalId;
    const shown = (await previewV2(p, second)).body;
    expect(shown.version).toBe(v2);
    vi.stubEnv("ARTIFACT_REVIEW_WORDS", "false");
    expect((await previewV2(p, second)).body.version).toBe("artifact-review.v1");
    expect(await send(p, second, await signWords(p, shown))).toEqual(denied);
    expect((await send(p, second, await sign(p, shown, "REJECTED"))).status).toBe(200);
    expect((await outcomeV2(p, kept.approvalId)).body).toMatchObject({ version: "artifact-review.v1", decision: "REJECTED" });
    expect((await run(p, kept.d)).words).toBe(words);
  });

  it("lets the pairing role write the words and nothing more, and starts with the switch on only when it may", async () => {
    const role = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
    const may = async () => (await role.$queryRaw<{ column: string }[]>`SELECT attname::text AS "column" FROM pg_attribute
      WHERE attrelid = 'artifact_drafts'::regclass AND attnum > 0 AND NOT attisdropped AND has_column_privilege(attrelid, attnum, 'UPDATE') ORDER BY 1`).map(r => r.column);
    try {
      expect(await may()).toEqual(["aborted_at", "cleared_text", "words", "words_digest"]);
      if (!process.env.TEST_RUNTIME_DATABASE_URL) return; // the start-up check also wants the app's own role
      // Each start is a fresh process: a program sets its executor once. Last test of the file, so the first one may end here.
      const starts = async (on: string) => {
        (await import("../../../lib/redis")).redis.disconnect();
        await (await import("../../../lib/db")).prisma.$disconnect();
        vi.resetModules();
        vi.stubEnv("ARTIFACT_REVIEW_WORDS", on);
        const executor = await (await import("../../../lib/pairing-bootstrap")).bootstrapPairing();
        await executor!.disconnect();
      };
      await changeSchema(db, "REVOKE UPDATE (words) ON artifact_drafts FROM aicos_pairing");
      try {
        await expect(starts("true")).rejects.toThrow();
        await starts("false");
      } finally { await changeSchema(db, "GRANT UPDATE (words) ON artifact_drafts TO aicos_pairing"); }
      await starts("true");
      await changeSchema(db, "GRANT UPDATE (takes_words) ON artifact_drafts TO aicos_pairing");
      try { await expect(starts("false")).rejects.toThrow(); }
      finally { await changeSchema(db, "REVOKE UPDATE (takes_words) ON artifact_drafts FROM aicos_pairing"); }
    } finally { await role.$disconnect(); }
  });
});
