import { randomBytes, randomUUID } from "node:crypto";
import { signedApproval } from "@braavo/core";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { barrier, bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();
import {
  GUEST_WINDOW_MAX_MS, GuestApprovalUnavailable, guestScopeHash, guestSigningFields, guestTokenHash,
  issueGuestApproval, redeemGuestApproval,
} from "../guest-approval";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { enrollmentInput, type Scope } from "../../device-pairing/contract";
import { delegationService, ownerPurpose } from "../../device-pairing/delegation";
import { delegatedEnrollment } from "../../device-pairing/delegated-enrollment";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";
import { pairingService } from "../../device-pairing/service";
import { runWithTenant } from "../../../lib/tenant-context";

beforeAll(() => { vi.stubEnv("GUEST_APPROVAL", "true"); });
afterAll(() => { vi.unstubAllEnvs(); });

it.skipIf(!hasTestDb)("issues a signed, short, single-use guest grant for low-risk cards only and never decides the card", async () => {
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "guest");
  const other = await seedTenant(db, "guest-other");
  try { await runWithTenant(tenantId, async () => {
    const issuer = randomUUID(), viewer = randomUUID(), outsider = randomUUID();
    for (const [userId, role, member] of [[issuer, "ADMIN", true], [viewer, "MEMBER", true], [outsider, "ADMIN", false]] as const) {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", emailVerifiedAt: new Date(), role } });
      if (member) await db.companyMember.create({ data: { tenantId, companyId, userId } });
    }
    type Enrolled = { userId: string; deviceId: string; keyId: string; sessionId: string; publicKey: string; privateKey: CryptoKey };
    const { pairingAuthority } = await import("../../../lib/pairing-authority");
    const { deviceCredentialStore } = await import("../../../lib/device-credential-store");
    // Real delegated pairing enrollment, as in EKP-08's ordered-review test.
    async function enroll(userId: string): Promise<Enrolled> {
      const scope: Scope = { tenantId, userId, sessionId: randomUUID() };
      const phone: Scope = { tenantId, userId, sessionId: randomUUID() };
      const base = { tenantId, userId, authenticatedAt: new Date(Date.now() - 5000), expiresAt: new Date(Date.now() + 600000) };
      await db.pairingSession.createMany({ data: [{ ...base, side: "owner", id: scope.sessionId },
        { ...base, side: "phone", id: phone.sessionId }] });
      const issued = await pairingService(protocol, deviceCredentialStore(scope, phone.sessionId), () => Date.now())("issue", scope, {});
      if (!("qrText" in issued.body)) throw new Error("issue failed");
      const { qrText } = issued.body;
      const { challengeHash } = (await protocol.parsePairingQr(qrText))!;
      const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
      const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
      const binding = { deviceId: randomUUID(), keyId: randomUUID() };
      const signB64 = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        pair.privateKey, new TextEncoder().encode(text))).toString("base64url");
      const as = (actor: Scope) => pairingAuthority(actor, action => db.$transaction(action));
      const owner = as(scope), mobile = as(phone);
      const request = delegationService(protocol, mobile.authority, mobile.store);
      const review = delegationService(protocol, owner.authority, owner.store);
      const begun = await request("begin", undefined, { ...binding, publicKey, qrText });
      if (!("intentId" in begun.body)) throw new Error("begin failed");
      const { intentId } = begun.body;
      expect((await request("prove", undefined, { intentId,
        signature: await signB64(possessionInput(intentId, challengeHash, { ...binding, publicKey })) })).status).toBe(200);
      expect((await review("review", undefined, { challengeHash })).status).toBe(200);
      const row = (await owner.store.reviewed(scope, intentId))!;
      await db.pairingReceipt.create({ data: { ...scope, id: randomUUID(), purposeHash: ownerPurpose(row, "APPROVE"),
        verifiedAt: new Date() } });
      expect((await review("decide", undefined, { intentId, decision: "APPROVE", fingerprint: fingerprint(publicKey) })).status).toBe(200);
      const body = { ...binding, qrText, confirmed: true, signature: await signB64(enrollmentInput(scope, challengeHash, binding)) };
      expect((await delegatedEnrollment(protocol, mobile.enrollment)(undefined, body)).status).toBe(200);
      return { userId, ...binding, sessionId: scope.sessionId, publicKey, privateKey: pair.privateKey };
    }
    const keys = new Map<string, Enrolled>();
    for (const userId of [issuer, viewer, outsider]) keys.set(userId, await enroll(userId));

    const deadline = new Date(Date.now() + 3600_000);
    async function cardFor(toolName: string, extra: Record<string, unknown> = {}, runDeadline = deadline) {
      const run = await db.run.create({ data: { tenantId, pipelineId, workspaceId: companyId, ownerUserId: issuer,
        status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", deadline: runDeadline } });
      return db.approval.create({ data: { runId: run.id, tenantId, type: "SPEND", description: "Write a brand voice",
        metadata: { toolName, input: { brief: "x" }, riskLevel: "low" }, status: "PENDING", ...extra } });
    }
    type Card = Awaited<ReturnType<typeof cardFor>>;
    const token = () => randomBytes(32).toString("base64url");
    async function grant(card: Card, signer: Enrolled, t: string, expiresAtMs = Date.now() + 5 * 60_000, as = signer.userId) {
      const tokenHash = guestTokenHash(t);
      const scopeHash = guestScopeHash(card, tokenHash);
      const fields = guestSigningFields({ tenantId, userId: as, runId: card.runId, approvalId: card.id, scopeHash,
        tokenHash, expiresAtMs }, signer);
      const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.privateKey,
        new TextEncoder().encode(signedApproval.signingInput(fields)!))).toString("base64url");
      return { approvalId: card.id, tokenHash, expiresAtMs,
        envelope: { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload: fields, signature } };
    }
    // Owner client, bound to the tenant as tenantTx does (the signer definer requires it).
    const bound = <T>(tenant: string, fn: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<T>) =>
      db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant}, true)`;
        return fn(tx);
      });
    const issue = (userId: string, raw: unknown, now?: Date, tenant = tenantId) =>
      bound(tenant, tx => issueGuestApproval(tx, { tenantId: tenant, userId }, raw, now));
    const redeem = (raw: unknown, now?: Date, tenant = tenantId) =>
      bound(tenant, tx => redeemGuestApproval(tx, tenant, raw, now));
    const refused = expect.any(GuestApprovalUnavailable);
    const me = keys.get(issuer)!;

    // Happy path: issue, guest answers once, the card itself stays PENDING.
    const card = await cardFor("generate_brand_voice");
    const t = token();
    const raw = await grant(card, me, t);
    await expect(issue(issuer, raw)).resolves.toMatchObject({ approvalId: card.id });
    await expect(issue(issuer, await grant(card, me, token()))).rejects.toEqual(refused); // one grant per card
    await expect(redeem({ approvalId: card.id, token: token(), decision: "APPROVED" })).rejects.toEqual(refused);
    await expect(redeem({ approvalId: card.id, token: t, decision: "APPROVED" }, undefined, other.tenantId)).rejects.toEqual(refused);
    // Two redemptions that both read the live grant before either writes:
    // only the compare-and-set decides, exactly one wins.
    const gate = barrier(2);
    const racing = (decision: string) => bound(tenantId, tx => redeemGuestApproval(new Proxy(tx, { get(target, prop) {
      if (prop !== "approval") return (target as any)[prop];
      return { findFirst: async (a: any) => { const row = await target.approval.findFirst(a); await gate(); return row; },
        updateMany: (a: any) => target.approval.updateMany(a) };
    } }), tenantId, { approvalId: card.id, token: t, decision }));
    const both = await Promise.allSettled([racing("APPROVED"), racing("REJECTED")]);
    expect(both.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(both.find(r => r.status === "rejected")).toMatchObject({ reason: refused });
    await expect(redeem({ approvalId: card.id, token: t, decision: "APPROVED" })).rejects.toEqual(refused);
    const after = await db.approval.findUniqueOrThrow({ where: { id: card.id } });
    expect(after.status).toBe("PENDING");
    expect(after.decidedBy).toBeNull();
    expect((after.metadata as any).guestApproval).toMatchObject({ issuerId: issuer, tokenHash: guestTokenHash(t),
      consumedAt: expect.any(String), decision: expect.stringMatching(/^(APPROVED|REJECTED)$/) });
    expect(JSON.stringify(after.metadata)).not.toContain(t);
    expect((await db.run.findUniqueOrThrow({ where: { id: card.runId } })).status).toBe("WAITING_APPROVAL");
    const logs = await db.activityLog.findMany({ where: { tenantId, resource: "approval", resourceId: card.id } });
    expect(logs.map(l => l.action).sort()).toEqual(["approval.guest.issued", expect.stringMatching(/^approval\.guest\.(APPROVED|REJECTED)$/)].sort());

    // Not low risk, money, MCP, amounts and question cards never get a grant
    // (paired deliveries are covered in the unit test).
    for (const c of [await cardFor("crm_create_deal"), await cardFor("create_pull_request"), await cardFor("mcp_tool"),
      await cardFor("generate_brand_voice", { amountUsd: 1 }), await cardFor("generate_brand_voice", { type: "INPUT" })]) {
      await expect(issue(issuer, await grant(c, me, token()))).rejects.toEqual(refused);
    }

    // Window: at most 15 minutes, never past the card's own expiry.
    const w = await cardFor("generate_brand_voice");
    await expect(issue(issuer, await grant(w, me, token(), Date.now() + GUEST_WINDOW_MAX_MS + 60_000))).rejects.toEqual(refused);
    const short = await cardFor("generate_brand_voice", { expiresAt: new Date(Date.now() + 60_000) });
    await expect(issue(issuer, await grant(short, me, token(), Date.now() + 120_000))).rejects.toEqual(refused);
    const ending = await cardFor("generate_brand_voice", {}, new Date(Date.now() + 60_000));
    await expect(issue(issuer, await grant(ending, me, token(), Date.now() + 120_000))).rejects.toEqual(refused);
    // The decide path's implicit 24 h ceiling applies to cards without expiresAt.
    const old = await cardFor("generate_brand_voice", { createdAt: new Date(Date.now() - 24 * 3600_000 + 60_000) });
    await expect(issue(issuer, await grant(old, me, token(), Date.now() + 120_000))).rejects.toEqual(refused);
    const stale = await cardFor("generate_brand_voice", { createdAt: new Date(Date.now() - 25 * 3600_000) });
    await expect(issue(issuer, await grant(stale, me, token()))).rejects.toEqual(refused);

    // Signing condition: the issuer's own key, an approver of this company.
    await expect(issue(viewer, await grant(w, keys.get(viewer)!, token()))).rejects.toEqual(refused);
    await expect(issue(outsider, await grant(w, keys.get(outsider)!, token()))).rejects.toEqual(refused);
    await expect(issue(issuer, await grant(w, keys.get(outsider)!, token(), undefined, issuer))).rejects.toEqual(refused);
    const tampered = await grant(w, me, token());
    await expect(issue(issuer, { ...tampered, tokenHash: guestTokenHash(token()) })).rejects.toEqual(refused);
    await expect(issue(issuer, { ...tampered, envelope: { ...tampered.envelope, signature: "A".repeat(85) + "A" } })).rejects.toEqual(refused);

    // Expiry at redemption.
    const tw = token();
    await issue(issuer, await grant(w, me, tw, Date.now() + 60_000));
    await expect(redeem({ approvalId: w.id, token: tw, decision: "APPROVED" }, new Date(Date.now() + 61_000))).rejects.toEqual(refused);

    // Card content changed after issue, issuer demoted or key revoked: the grant dies.
    const edited = await cardFor("generate_brand_voice"), te = token();
    await issue(issuer, await grant(edited, me, te));
    await db.approval.update({ where: { id: edited.id }, data: { description: "Different action" } });
    await expect(redeem({ approvalId: edited.id, token: te, decision: "APPROVED" })).rejects.toEqual(refused);
    const demoted = await cardFor("generate_brand_voice"), tm = token();
    await issue(issuer, await grant(demoted, me, tm));
    await db.user.update({ where: { id: issuer }, data: { role: "MEMBER" } });
    await expect(redeem({ approvalId: demoted.id, token: tm, decision: "APPROVED" })).rejects.toEqual(refused);
    await db.user.update({ where: { id: issuer }, data: { role: "ADMIN" } });
    await expect(redeem({ approvalId: demoted.id, token: tm, decision: "APPROVED" })).resolves.toMatchObject({ decision: "APPROVED" });
    const decided = await cardFor("generate_brand_voice"), td = token();
    await issue(issuer, await grant(decided, me, td));
    await db.approval.update({ where: { id: decided.id }, data: { status: "APPROVED" } });
    await expect(redeem({ approvalId: decided.id, token: td, decision: "APPROVED" })).rejects.toEqual(refused);
    const revoked = await cardFor("generate_brand_voice"), tr = token();
    await issue(issuer, await grant(revoked, me, tr));
    await db.deviceCredential.updateMany({ where: { tenantId, userId: issuer, keyId: me.keyId }, data: { revokedAt: new Date() } });
    await expect(redeem({ approvalId: revoked.id, token: tr, decision: "APPROVED" })).rejects.toEqual(refused);

    // Unbound to the tenant, the definer returns no key: issuance fails closed.
    const unbound = await cardFor("generate_brand_voice");
    await expect(db.$transaction(async tx => issueGuestApproval(tx, { tenantId, userId: issuer },
      await grant(unbound, me, token())))).rejects.toEqual(refused);

    // The restricted runtime role reads the issuer key through the definer:
    // issue and redeem work there, and a revoked key still refuses.
    if (hasRuntimeRoleDb) {
      const { tenantTx } = await import("../../../lib/db");
      const runtime = <T>(fn: (tx: any) => Promise<T>) => runWithTenant(tenantId, () => tenantTx(fn));
      const v = keys.get(viewer)!;
      await db.user.update({ where: { id: viewer }, data: { role: "ADMIN" } });
      const fresh = await cardFor("generate_brand_voice"), tf = token();
      const raw = await grant(fresh, v, tf);
      await expect(runtime(tx => issueGuestApproval(tx, { tenantId, userId: viewer }, raw)))
        .resolves.toMatchObject({ approvalId: fresh.id });
      await expect(runtime(tx => redeemGuestApproval(tx, tenantId, { approvalId: fresh.id, token: tf, decision: "REJECTED" })))
        .resolves.toMatchObject({ decision: "REJECTED" });
      expect((await db.approval.findUniqueOrThrow({ where: { id: fresh.id } })).status).toBe("PENDING");
      const gone = await cardFor("generate_brand_voice"), tg = token();
      await expect(runtime(async tx => issueGuestApproval(tx, { tenantId, userId: viewer }, await grant(gone, v, tg))))
        .resolves.toMatchObject({ approvalId: gone.id });
      await db.deviceCredential.updateMany({ where: { tenantId, userId: viewer, keyId: v.keyId }, data: { revokedAt: new Date() } });
      await expect(runtime(tx => redeemGuestApproval(tx, tenantId, { approvalId: gone.id, token: tg, decision: "APPROVED" })))
        .rejects.toEqual(refused);
    }
  }); } finally {
    await dropTenants(db, [tenantId, other.tenantId]);
    await db.$disconnect();
  }
}, 120_000);
