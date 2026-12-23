import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import { PrismaClient } from "@prisma/client";
import { vi, afterAll, beforeAll, describe, expect, it } from "vitest";
import { currentTenantId, runWithTenant } from "../../../lib/tenant-context";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import type { Scope } from "../../device-pairing/contract";

// The live pairing handle is proven by #628 elsewhere. Here the handle maps
// to a chosen pairing session so the transport derivation can be exercised.
const handles = new WeakMap<Request, string>();
const sessions = new Map<string, { side: string; scope: Scope }>();
vi.mock("../../device-pairing/handle", () => ({
  takePairingHandle: (req: Request) => { const h = handles.get(req); handles.delete(req); return h; },
}));
vi.mock("../../auth/pairing-sessions", () => ({
  async bindPairingRequest(map: WeakMap<Request, Scope>, req: Request, side: string, secret: string) {
    map.delete(req);
    const found = sessions.get(secret);
    if (!req.auth || !found || found.side !== side) return false;
    map.set(req, found.scope);
    return true;
  },
}));

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// The authority definers answer only the restricted pairing executor, so the reviews run on that login.
describe.skipIf(!hasTestDb || !pairingUrl)("KOD-07 artifact review transport and committed readback", () => {
  let db: ReturnType<typeof makeClient>;
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl ?? "postgresql://unused" } } });
  let tenantId: string;
  let other: string;
  let userId: string;
  let pipelineId: string;
  beforeAll(async () => {
    db = makeClient();
    const seed = await seedTenant(db, "kod07");
    ({ tenantId, pipelineId } = seed);
    other = (await seedTenant(db, "kod07-other")).tenantId;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid",
      role: "ADMIN", emailVerifiedAt: new Date() } });
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, [tenantId, other]);
    await Promise.all([db.$disconnect(), pairing.$disconnect()]);
  });

  async function paired() {
    const now = Date.now();
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const owner: Scope = { tenantId, userId, sessionId: randomUUID() };
    const phone: Scope = { tenantId, userId, sessionId: randomUUID() };
    const base = { tenantId, userId, authenticatedAt: new Date(now - 5000), expiresAt: new Date(now + 120000) };
    await db.pairingSession.createMany({ data: [
      { ...base, side: "owner", id: owner.sessionId }, { ...base, side: "phone", id: phone.sessionId },
    ] });
    const binding = { deviceId: randomUUID(), keyId: randomUUID() };
    // Schema owner stands in for the independent enrollment authority.
    await db.deviceCredential.create({ data: { ...binding, tenantId, userId, publicKey,
      sessionId: owner.sessionId, phoneSession: phone.sessionId, challengeHash: createHash("sha256").update(publicKey).digest("hex"),
      authorizedAt: new Date(now - 4000), validUntil: new Date(now + 110000), enrolledAt: new Date(now - 3000),
      delegationId: randomUUID() } });
    const ownerHandle = randomUUID().replace(/-/g, "").repeat(2);
    const phoneHandle = randomUUID().replace(/-/g, "").repeat(2);
    sessions.set(ownerHandle, { side: "owner", scope: owner });
    sessions.set(phoneHandle, { side: "phone", scope: phone });
    return { pair, publicKey, owner, phone, binding, ownerHandle, phoneHandle };
  }

  it("binds origin, key and run from storage, commits once and reads the outcome back", () => runWithTenant(tenantId, async () => {
    const signed = await import("../../../../../braavo-core/src/signed-approval");
    const { artifactReview } = await import("../../../lib/artifact-review");
    const { artifactReviewTransport } = await import("../artifact-review-transport");
    const { artifactReviewRouter } = await import("../artifact-review-router");
    const p = await paired();
    const run = await db.run.create({ data: { tenantId, pipelineId, status: "WAITING_APPROVAL", ownerUserId: userId } });
    const cli = randomUUID();
    const draft = (kind: string, text: string) => ({ sessionId: cli, kind, text, revision: randomUUID(),
      digest: createHash("sha256").update(text).digest("hex") });
    let current: unknown = draft("PLAN", "Complete plan for the phone.");
    const calls: unknown[] = [];
    const transaction = <T>(fn: (tx: any) => Promise<T>) => pairing.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${currentTenantId()!}, true)`;
      return fn(tx);
    });
    const transport = artifactReviewTransport(transaction, async (tx, scope) => {
      expect(typeof tx.$queryRaw).toBe("function");
      calls.push(scope);
      return current;
    });
    expect(() => artifactReviewRouter(transaction, signed, new WeakMap(), transport)).toThrow(/mismatch/);
    const router = artifactReviewRouter(transaction, signed, transport.verified, transport);
    const route = (op: string) => router.stack.find((l: any) => l.route?.path === "/" + op)!.route!.stack;
    async function invoke(op: string, body: unknown, handle?: string, auth = { userId, tenantId }) {
      const req = { auth, body } as Request;
      if (handle) handles.set(req, handle);
      const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
      const stack = route(op);
      // Skip JWT and RBAC middleware: req.auth stands in for them here.
      await new Promise<void>(resolve => stack.at(-2)!.handle(req, res, () => resolve()));
      await stack.at(-1)!.handle(req, res);
      expect(res.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
      expect(transport.verified.has(req) || transport.owners.has(req)).toBe(false);
      return res.json.mock.calls[0][0];
    }
    // Run only the binder, so a denial is attributed to the transport itself.
    async function binds(approvalId: string, handle: string) {
      const req = { auth: { userId, tenantId }, body: { approvalId } } as Request;
      handles.set(req, handle);
      await new Promise<void>(resolve => route("preview").at(-2)!.handle(req, {}, () => resolve()));
      const bound = transport.verified.has(req);
      transport.verified.delete(req);
      return bound;
    }
    const origin = { origin: p.owner, phone: p.phone, binding: p.binding, runId: run.id,
      currentClearedDraft: async () => current };
    const api = artifactReview(transaction, signed, origin);
    vi.stubEnv("ARTIFACT_REVIEW", "true");
    const id = (await api.publish(null))!;
    expect(id).toBeTruthy();
    const denied = { error: "denied" };

    // No handle, wrong side, foreign account or a flag that is off bind nothing.
    expect(await invoke("preview", { approvalId: id })).toEqual(denied);
    expect(await invoke("preview", { approvalId: id }, p.ownerHandle)).toEqual(denied);
    expect(await invoke("preview", { approvalId: id }, p.phoneHandle, { userId: randomUUID(), tenantId })).toEqual(denied);
    expect(await invoke("preview", { approvalId: randomUUID() }, p.phoneHandle)).toEqual(denied);
    vi.stubEnv("ARTIFACT_REVIEW", "false");
    expect(await invoke("preview", { approvalId: id }, p.phoneHandle)).toEqual(denied);
    vi.stubEnv("ARTIFACT_REVIEW", "true");
    // Another live pairing of the same account cannot reach this review,
    // and the producer never runs for it.
    const q = await paired();
    expect(await invoke("preview", { approvalId: id }, q.phoneHandle)).toEqual(denied);
    expect(await binds(id, q.phoneHandle)).toBe(false);
    expect(await binds(id, p.phoneHandle)).toBe(true);
    expect(calls).toHaveLength(0);

    const preview = await invoke("preview", { approvalId: id }, p.phoneHandle);
    expect(preview).toMatchObject({ version: "artifact-review.v1", kind: "PLAN", complete: true });
    expect(preview.signing).toMatchObject({ ...p.owner, ...p.binding, runId: run.id, approvalId: id });
    expect(calls.at(-1)).toEqual({ tenantId, userId, runId: run.id, sessionId: p.owner.sessionId });

    // Nothing is committed yet, so the origin reads no outcome.
    expect(await invoke("outcome", { approvalId: id }, p.ownerHandle)).toEqual(denied);
    expect(await invoke("outcome", { approvalId: id }, p.phoneHandle)).toEqual(denied);

    const sign = async (decision: "APPROVED" | "REJECTED") => {
      const payload = { ...preview.signing, decision };
      const bytes = new TextEncoder().encode(signed.signingInput(payload)!);
      return { protocol: "braavo.signed-approval", algorithm: "ES256", version: 1, payload,
        signature: Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, p.pair.privateKey, bytes)).toString("base64url") };
    };
    const confirmation = { version: "artifact-review.v1", complete: true, revision: preview.revision,
      digest: preview.digest, decision: "APPROVED", envelope: await sign("APPROVED") };
    // Unknown body fields are rejected outright; authority never comes from the body.
    expect(await invoke("decide", { approvalId: id, confirmation, sessionId: randomUUID() }, p.phoneHandle)).toEqual(denied);
    // Another live pairing cannot decide the open review, and its producer never runs.
    const before = calls.length;
    expect(await invoke("decide", { approvalId: id, confirmation }, q.phoneHandle)).toEqual(denied);
    expect(calls).toHaveLength(before);
    const receipt = await invoke("decide", { approvalId: id, confirmation }, p.phoneHandle);
    expect(receipt).toMatchObject({ decision: "APPROVED", receiptRef: expect.any(String) });
    expect(await invoke("decide", { approvalId: id, confirmation }, p.phoneHandle)).toEqual(denied);

    const outcome = await invoke("outcome", { approvalId: id }, p.ownerHandle);
    expect(outcome).toEqual({ version: "artifact-review.v1", approvalId: id, revision: preview.revision,
      decision: "APPROVED", committed: true, executes: false, receiptRef: receipt.receiptRef,
      decidedAtMs: receipt.decidedAtMs });
    expect(JSON.stringify(outcome)).not.toContain("Complete plan");
    expect((await db.run.findUniqueOrThrow({ where: { id: run.id } })).status).toBe("WAITING_APPROVAL");

    // Another origin of the same account cannot read this outcome.
    expect(await invoke("outcome", { approvalId: id }, q.ownerHandle)).toEqual(denied);
    await runWithTenant(other, async () => {
      expect(await invoke("outcome", { approvalId: id }, p.ownerHandle, { userId, tenantId: other })).toEqual(denied);
    });

    // A replaced revision reads back as invalidated, never committed.
    current = draft("SPEC", "First spec.");
    const replaced = (await api.publish(null))!;
    current = draft("SPEC", "Second spec.");
    const latest = (await api.publish(replaced))!;
    expect(await invoke("outcome", { approvalId: replaced }, p.ownerHandle)).toMatchObject({
      decision: "INVALIDATED", committed: false, executes: false });
    expect(await invoke("outcome", { approvalId: replaced }, p.ownerHandle)).not.toHaveProperty("receiptRef");

    // A missing decision audit row means nothing was committed.
    const row = await db.artifactReview.findUniqueOrThrow({ where: { id } });
    await db.activityLog.deleteMany({ where: { tenantId, resourceId: (row.refs as any).scope.approvalRef, action: "artifact.decided" } });
    expect(await invoke("outcome", { approvalId: id }, p.ownerHandle)).toEqual(denied);

    // A revoked key or a second enrolled key on the phone session binds nothing.
    expect(await invoke("preview", { approvalId: latest }, p.phoneHandle)).toMatchObject({ kind: "SPEC" });
    await db.deviceCredential.updateMany({ where: { publicKey: p.publicKey }, data: { revokedAt: new Date() } });
    expect(await binds(latest, p.phoneHandle)).toBe(false);
    expect(await invoke("preview", { approvalId: latest }, p.phoneHandle)).toEqual(denied);
    const r = await paired();
    const second = await db.run.create({ data: { tenantId, pipelineId, status: "WAITING_APPROVAL", ownerUserId: userId } });
    const fresh = artifactReview(transaction, signed, { ...origin, origin: r.owner, phone: r.phone, binding: r.binding, runId: second.id });
    current = draft("PLAN", "Fresh pairing");
    const third = (await fresh.publish(null))!;
    expect(await binds(third, r.phoneHandle)).toBe(true);
    expect(await invoke("preview", { approvalId: third }, r.phoneHandle)).toMatchObject({ kind: "PLAN" });
    await db.deviceCredential.create({ data: { tenantId, userId, publicKey: "04" + createHash("sha512").update(randomUUID()).digest("hex"),
      sessionId: r.owner.sessionId, phoneSession: r.phone.sessionId, deviceId: randomUUID(), keyId: randomUUID(),
      challengeHash: createHash("sha256").update(randomUUID()).digest("hex"), authorizedAt: new Date(Date.now() - 4000),
      validUntil: new Date(Date.now() + 110000), enrolledAt: new Date(Date.now() - 3000), delegationId: randomUUID() } });
    expect(await binds(third, r.phoneHandle)).toBe(false);
    expect(await invoke("preview", { approvalId: third }, r.phoneHandle)).toEqual(denied);
  }), 30000);
});
