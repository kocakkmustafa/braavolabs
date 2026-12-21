import { randomUUID } from "node:crypto";
import { signedApproval } from "@braavo/core";
import { expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();
import { recordOrderedReview, reviewHash } from "../ordered-review";
import { orderedSigningFields } from "../ordered-review-signer";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { enrollmentInput, type Scope } from "../../device-pairing/contract";
import { delegationService, ownerPurpose } from "../../device-pairing/delegation";
import { delegatedEnrollment } from "../../device-pairing/delegated-enrollment";
import { fingerprint, possessionInput } from "../../device-pairing/delegation-contract";
import { pairingService } from "../../device-pairing/service";
import { runWithTenant } from "../../../lib/tenant-context";

it.skipIf(!hasTestDb)("serializes signed named decisions on a trusted cursor and invalidates stale authority without granting execution", async () => {
  const db = makeClient();
  const { tenantId, companyId, pipelineId } = await seedTenant(db, "ordered");
  try { await runWithTenant(tenantId, async () => {
    const owner = randomUUID(), first = randomUUID(), second = randomUUID(), other = randomUUID();
    for (const userId of [owner, first, second, other]) {
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid",
        emailVerifiedAt: new Date(), role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId } });
    }
    // Each user enrolls their own phone key through the real delegated pairing flow.
    type Enrolled = { userId: string; deviceId: string; keyId: string; sessionId: string; phoneSession: string;
      publicKey: string; privateKey: CryptoKey };
    const { pairingAuthority } = await import("../../../lib/pairing-authority");
    const { deviceCredentialStore } = await import("../../../lib/device-credential-store");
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
      return { userId, ...binding, sessionId: scope.sessionId, phoneSession: phone.sessionId, publicKey, privateKey: pair.privateKey };
    }
    const keys = new Map<string, Enrolled>();
    for (const userId of [owner, first, second, other]) keys.set(userId, await enroll(userId));

    // Owner client, bound to the tenant as tenantTx does (the signer definer requires it).
    const act = (userId: string, raw: unknown, tenant = tenantId) => db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenant}, true)`;
      return recordOrderedReview(tx, { tenantId: tenant, userId }, raw);
    });
    // The restricted runtime role reads the signer only through the lock_ordered_review_signer definer.
    const { tenantTx } = await import("../../../lib/db");
    const restricted = (userId: string, raw: unknown) =>
      runWithTenant(tenantId, () => tenantTx(tx => recordOrderedReview(tx, { tenantId, userId }, raw)));
    const deadline = new Date(Date.now() + 60000);
    async function sign(raw: Record<string, any>, signer: Enrolled, as = signer.userId, decision = raw.decision) {
      const fields = orderedSigningFields({ tenantId, userId: as, runId: raw.runId, stepIndex: raw.stepIndex,
        position: raw.position, challenge: raw.challenge, actionHash: raw.actionHash, expiresAt: deadline, decision }, signer);
      const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signer.privateKey,
        new TextEncoder().encode(signedApproval.signingInput(fields)!))).toString("base64url");
      return { ...raw, envelope: { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload: fields, signature } };
    }
    async function setup(reviewers = [first, second], starter = owner, stepCount = 1, cursor = 0) {
      const steps = Array.from({ length: stepCount }, (_, i) => ({ name: "check" + i, agentRole: "writer",
        config: i === cursor ? { orderedApprovers: reviewers } : {} }));
      await db.pipeline.updateMany({ where: { id: pipelineId, company: { tenantId } }, data: { steps } });
      const run = await db.run.create({ data: { tenantId, pipelineId, workspaceId: companyId,
        ownerUserId: owner, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", deadline, resumeCursor: cursor } });
      await db.activityLog.create({ data: { tenantId, actor: starter, action: "run.start",
        resource: "run", resourceId: run.id } });
      return { runId: run.id, planVersion: 1, companyId, stepIndex: cursor, actionHash: reviewHash(steps),
        kind: "select", reviewers };
    }
    await expect(act(owner, await setup([owner]))).rejects.toThrow();
    await expect(act(owner, await setup([first, first]))).rejects.toThrow();
    await expect(act(owner, await setup([first], first))).rejects.toThrow();

    // Trusted cursor: resume_cursor must agree with recorded execution.
    const later = await setup([first], owner, 2, 1);
    await expect(act(owner, later)).rejects.toThrow();
    await db.runStep.create({ data: { runId: later.runId, stepIndex: 0, name: "check0", reasoning: "done", status: "FAILED" } });
    await expect(act(owner, later)).rejects.toThrow();
    await db.runStep.create({ data: { runId: later.runId, stepIndex: 0, name: "check0", reasoning: "done", status: "COMPLETED" } });
    expect(await act(owner, later)).toMatchObject({ closed: false, position: 0 });
    const ahead = await setup([first], owner, 2, 1);
    await db.runStep.createMany({ data: [0, 1].map(i => ({ runId: ahead.runId, stepIndex: i, name: "check" + i,
      reasoning: "x", status: i === 0 ? "COMPLETED" as const : "RUNNING" as const })) });
    await expect(act(owner, ahead)).rejects.toThrow();
    const done = await setup([first], owner, 2, 1);
    await db.runStep.createMany({ data: [0, 1].map(i => ({ runId: done.runId, stepIndex: i, name: "check" + i,
      reasoning: "x", status: "COMPLETED" as const })) });
    await expect(act(owner, done)).rejects.toThrow();
    const beyond = await setup([first], owner, 3, 1);
    await db.runStep.createMany({ data: [0, 2].map(i => ({ runId: beyond.runId, stepIndex: i, name: "check" + i,
      reasoning: "x", status: "COMPLETED" as const })) });
    await expect(act(owner, beyond)).rejects.toThrow();
    const stray = await setup([first], owner, 2, 1);
    await db.runStep.createMany({ data: [0, 7].map(i => ({ runId: stray.runId, stepIndex: i, name: "s", reasoning: "x",
      status: "COMPLETED" as const })) });
    await expect(act(owner, stray)).rejects.toThrow();

    const select = await setup();
    const { reviewers, ...scope } = select;
    await expect(act(other, select)).rejects.toThrow();
    await expect(act(owner, { ...select, reviewers: [other] })).rejects.toThrow();
    const unsigned = { ...scope, kind: "decide", decision: "APPROVED", position: 0,
      challenge: (await act(owner, select)).challenge };
    const k = (u: string) => keys.get(u)!;
    let vote = await sign(unsigned, k(first));
    // Unsigned, owner-signed, other-user-signed, mismatched decision, foreign key claimed as own.
    await expect(act(first, unsigned)).rejects.toThrow();
    await expect(act(first, { ...unsigned, envelope: {} })).rejects.toThrow();
    await expect(act(first, await sign(unsigned, k(owner)))).rejects.toThrow();
    await expect(act(first, await sign(unsigned, k(owner), first))).rejects.toThrow();
    await expect(act(first, await sign(unsigned, k(second), first))).rejects.toThrow();
    await expect(act(first, { ...vote, decision: "REJECTED" })).rejects.toThrow();
    await expect(act(owner, await sign(unsigned, k(owner)))).rejects.toThrow();
    for (const actor of [other, second, owner]) await expect(act(actor, await sign(unsigned, k(actor)))).rejects.toThrow();
    await expect(act(first, vote, randomUUID())).rejects.toThrow();
    for (const delta of [{ stepIndex: 1 }, { position: 1 }, { planVersion: 2 }, { companyId: other },
      { actionHash: "0".repeat(64) }, { challenge: randomUUID() }]) {
      await expect(act(first, await sign({ ...unsigned, ...delta }, k(first)))).rejects.toThrow();
      await expect(act(first, { ...vote, ...delta })).rejects.toThrow();
    }
    // The reviewer's own valid key, but the signed payload names another position,
    // challenge, step, run, plan hash or decision: rejected by the signature binding.
    for (const delta of [{ position: 1 }, { challenge: randomUUID() }, { stepIndex: 1 }, { runId: later.runId },
      { actionHash: "0".repeat(64) }, { decision: "REJECTED" }]) {
      await expect(act(first, { ...unsigned, envelope: (await sign({ ...unsigned, ...delta }, k(first))).envelope }))
        .rejects.toThrow();
    }
    const flipped = vote.envelope.signature as string;
    await expect(act(first, { ...vote, envelope: { ...vote.envelope,
      signature: (flipped[0] === "A" ? "B" : "A") + flipped.slice(1) } })).rejects.toThrow();
    // A revoked key, or a lapsed phone session, cannot sign.
    await db.deviceCredential.updateMany({ where: { publicKey: k(first).publicKey }, data: { revokedAt: new Date() } });
    await expect(act(first, vote)).rejects.toThrow();
    keys.set(first, await enroll(first));
    vote = await sign(unsigned, k(first));
    const f = k(first);
    await db.pairingSession.updateMany({ where: { id: f.phoneSession }, data: { revokedAt: new Date() } });
    await expect(act(first, vote)).rejects.toThrow();
    keys.set(first, await enroll(first));
    vote = await sign(unsigned, k(first));

    // Unbound to the tenant, the definer returns no signer: fail closed.
    await expect(db.$transaction(tx => recordOrderedReview(tx, { tenantId, userId: first }, vote))).rejects.toThrow();
    if (hasRuntimeRoleDb) {
      // Under aicos_app a forged signature or a foreign signer still fails closed.
      const live = vote.envelope.signature as string;
      await expect(restricted(first, { ...vote, envelope: { ...vote.envelope,
        signature: (live[0] === "A" ? "B" : "A") + live.slice(1) } })).rejects.toThrow();
      await expect(restricted(first, { ...vote, envelope: (await sign(unsigned, k(second), first)).envelope })).rejects.toThrow();
      expect((await db.orderedStepReview.findFirstOrThrow({ where: { tenantId, runId: scope.runId } })).position).toBe(0);
    }
    // The valid decision is recorded exactly once, under aicos_app when it is configured.
    const decide = hasRuntimeRoleDb ? restricted : act;
    const race = await Promise.allSettled([decide(first, vote), decide(first, vote)]);
    const successes = race.filter(r => r.status === "fulfilled");
    expect(successes).toHaveLength(1);
    const nextUnsigned = { ...unsigned, position: 1, challenge: successes[0].value.challenge };
    const next = await sign(nextUnsigned, k(second));
    await expect(act(first, vote)).rejects.toThrow();
    // Signatures cannot be replayed: another user's envelope, or the next reviewer's own
    // key over the spent challenge, both fail the binding for the live position.
    await expect(act(second, { ...nextUnsigned, envelope: vote.envelope })).rejects.toThrow();
    await expect(act(second, { ...nextUnsigned, envelope: (await sign({ ...nextUnsigned, challenge: unsigned.challenge },
      k(second))).envelope })).rejects.toThrow();
    await db.user.updateMany({ where: { tenantId, id: first }, data: { role: "MEMBER" } });
    await expect(act(second, next)).rejects.toThrow();
    await db.user.updateMany({ where: { tenantId, id: first }, data: { role: "ADMIN" } });
    expect(await act(second, next)).toEqual({ closed: true });
    await expect(act(second, next)).rejects.toThrow();
    const row = await db.orderedStepReview.findFirstOrThrow({ where: { tenantId, runId: scope.runId } });
    expect(row.decisions).toMatchObject([
      { userId: first, decision: "APPROVED", deviceId: k(first).deviceId, keyId: k(first).keyId },
      { userId: second, decision: "APPROVED", deviceId: k(second).deviceId, keyId: k(second).keyId }]);
    expect(await db.approval.count({ where: { tenantId } })).toBe(0);

    for (const scenario of ["reject", "cancel", "expire", "remove", "edit", "advance"]) {
      const request = await setup();
      const raw = { ...unsigned, runId: request.runId, challenge: (await act(owner, request)).challenge, decision: "REJECTED" };
      const reject = await sign(raw, k(first));
      const where = { id: request.runId, tenantId };
      if (scenario === "reject") {
        expect(await act(first, reject)).toEqual({ closed: true });
        expect((await db.orderedStepReview.findFirstOrThrow({ where: { tenantId, runId: request.runId } })).decisions)
          .toMatchObject([{ userId: first, decision: "REJECTED" }]);
      }
      if (scenario === "cancel") await db.run.updateMany({ where, data: { status: "CANCELLED", state: "CANCELLED" } });
      if (scenario === "expire") await db.run.updateMany({ where, data: { deadline: new Date(0) } });
      if (scenario === "remove") {
        const member = { tenantId, companyId, userId: first };
        await db.companyMember.deleteMany({ where: member });
        await expect(act(first, reject)).rejects.toThrow();
        await db.companyMember.create({ data: member });
      }
      if (scenario === "edit") await db.pipeline.updateMany({ where: { id: pipelineId, company: { tenantId } }, data: { steps: [] } });
      if (scenario === "advance") {
        await db.runStep.create({ data: { runId: request.runId, stepIndex: 0, name: "check0", reasoning: "x", status: "RUNNING" } });
      }
      await expect(act(first, reject)).rejects.toThrow();
    }
  }); } finally {
    await dropTenants(db, [tenantId]);
    await db.$disconnect();
  }
});
