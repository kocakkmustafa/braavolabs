import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ArtifactReview, Prisma } from "@prisma/client";
import { z } from "zod";
import type { AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";
import { bindingSchema, scopeSchema, type Binding, type Scope } from "../modules/device-pairing/contract";
import { decisionReceipt, receiptV1 } from "../modules/device-pairing/decision-receipt";

const version = "artifact-review.v1";
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const opaque = () => randomBytes(16).toString("hex");
type Subjects = Omit<z.infer<typeof receiptV1>, "receiptRef" | "decision" | "decidedAtMs" | "protocol" | "version">;
const draft = z.strictObject({
  kind: z.enum(["PLAN", "SPEC"]), sessionId: scopeSchema.shape.sessionId,
  revision: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().min(1).max(32768),
}).refine(d => d.text.trim() && Buffer.from(d.text).toString() === d.text &&
  createHash("sha256").update(d.text, "utf8").digest("hex") === d.digest);

type Decision = Scope & Binding & {
  runId: string; approvalId: string; actionId: string; actionHash: string;
  nonce: string; expiresAtMs: number; decision: "APPROVED" | "REJECTED";
};

// Internal only. Supply #584 directly and independently authenticated scopes
// from #628. Never construct this authority from a relay or HTTP body.
// The producer must serialize edits/abort on the same run, supply only the
// complete cleared final answer and fail closed if clearance is unavailable.
interface Context {
  origin: Scope;
  phone: Scope;
  binding: Binding;
  runId: string;
  currentClearedDraft(tx: Prisma.TransactionClient): Promise<unknown>;
}

export function artifactReview(
  transaction: AuthorityTransaction, protocol: Parameters<typeof decisionReceipt<Decision>>[0], context: Context,
) {
  const origin = scopeSchema.parse(context.origin);
  const phone = scopeSchema.parse(context.phone);
  const binding = bindingSchema.parse(context.binding);
  const { userId, tenantId, sessionId } = origin;
  const runId = scopeSchema.shape.sessionId.parse(context.runId);
  const account = { tenantId, userId, runId };
  const { deviceId, keyId } = binding;

  async function locked<T>(work: (tx: Prisma.TransactionClient, now: Date, publicKey: string,
    current: ArtifactReview | null, until: Date) => Promise<T | null>) {
    if (process.env.ARTIFACT_REVIEW !== "true" || currentTenantId() !== tenantId ||
        phone.userId !== userId || phone.tenantId !== tenantId || phone.sessionId === sessionId) return null;
    return transaction(async tx => {
      const [live] = await tx.$queryRaw<Array<{ now: Date; publicKey: string; until: Date }>>`
        WITH authority AS MATERIALIZED (
          SELECT d.public_key, o.authenticated_at AS oa, f.authenticated_at AS fa,
                 o.expires_at AS oe, f.expires_at AS fe
          FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
          JOIN users u ON u.id = r.owner_user_id AND u.tenant_id = c.tenant_id
          JOIN pairing_sessions o ON o.user_id = u.id AND o.tenant_id = u.tenant_id
          JOIN pairing_sessions f ON f.user_id = u.id AND f.tenant_id = u.tenant_id
          JOIN device_credentials d ON d.user_id = u.id AND d.tenant_id = u.tenant_id
            AND d.session_id = o.id AND d.phone_session = f.id
          WHERE r.id = ${runId} AND r.status = 'WAITING_APPROVAL' AND r.tenant_id = ${tenantId}
            AND c.tenant_id = ${tenantId} AND c.status = 'ACTIVE' AND u.id = ${userId}
            AND u.role IN ('OWNER','ADMIN') AND u.email_verified_at IS NOT NULL
            AND o.id = ${sessionId} AND o.side = 'owner' AND o.revoked_at IS NULL
            AND f.id = ${phone.sessionId} AND f.side = 'phone' AND f.revoked_at IS NULL
            AND d.key_id = ${keyId} AND d.device_id = ${deviceId} AND d.delegation_id IS NOT NULL
            AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL
          FOR UPDATE OF r FOR SHARE OF u, o, f, d, c, p
        ), observed AS MATERIALIZED (SELECT *, clock_timestamp() AS stamp FROM authority)
        SELECT public_key AS "publicKey", stamp AS now, LEAST(oe, fe) AS until FROM observed
        WHERE oa <= stamp AND fa <= stamp AND stamp < oe AND stamp < fe`;
      if (!live) return null;
      const current = await tx.artifactReview.findFirst({ where: { ...account, closedAt: null } });
      return work(tx, live.now, live.publicKey, current, live.until);
    });
  }

  const action = (d: z.infer<typeof draft>, publicKey: string) => "v1:" + hash(version, tenantId, userId, runId,
    sessionId, phone.sessionId, deviceId, keyId, publicKey, d.sessionId, d.kind, d.revision, d.digest);

  // References are stable random identifiers, never derived from subject bytes.
  async function refsFor(tx: Prisma.TransactionClient, approval: string, actionHash: string): Promise<Subjects> {
    async function get(domain: string, subject: string) {
      const where = { tenantId, domain, subject };
      await tx.reviewSubject.createMany({ data: [{
        ...where, ref: opaque(), userId: domain === "tenant" || domain === "run" ? null : userId,
      }], skipDuplicates: true });
      return (await tx.reviewSubject.findUniqueOrThrow({ where: { tenantId_domain_subject: where } })).ref;
    }
    return {
      actorRef: await get("actor", userId),
      deviceRef: await get("device", JSON.stringify([userId, deviceId, keyId])),
      sessionRef: await get("session", sessionId), phoneSessionRef: await get("session", phone.sessionId),
      scope: { tenantRef: await get("tenant", tenantId), runRef: await get("run", runId),
        approvalRef: await get("approval", approval), actionRef: await get("action", actionHash) },
    };
  }

  async function bound(tx: Prisma.TransactionClient, row: ArtifactReview) {
    const refs = row.refs as Subjects;
    return await tx.reviewSubject.count({ where: { tenantId, userId, OR: [
      { domain: "session", subject: sessionId, ref: refs.sessionRef },
      { domain: "session", subject: phone.sessionId, ref: refs.phoneSessionRef },
      { domain: "device", subject: JSON.stringify([userId, deviceId, keyId]), ref: refs.deviceRef },
    ] } }) === 3;
  }

  async function audit(tx: Prisma.TransactionClient, row: ArtifactReview, event: string) {
    await tx.activityLog.create({ data: { tenantId, actor: userId, resource: "artifact_review",
      resourceId: (row.refs as Subjects).scope.approvalRef, action: "artifact." + event } });
  }

  // A new generation must explicitly name the review it replaces. A
  // cancelled or decided revision cannot be published under a new nonce.
  async function publish(replaces: string | null) {
    return locked(async (tx, now, key, current, until) => {
      // An expired slot cannot be cancelled by its now-dead session. Only
      // the DB clock, under the run lock, allows another binding to free it.
      if (current && current.expiresAt <= now && replaces === null) {
        await tx.artifactReview.update({ where: { id: current.id }, data: { decision: "INVALIDATED", closedAt: now } });
        await audit(tx, current, "expired");
        current = null;
      }
      if ((current?.id ?? null) !== replaces) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (current) {
        if (!await bound(tx, current)) return null;
        await tx.artifactReview.update({ where: { id: current.id }, data: { decision: "INVALIDATED", closedAt: now } });
        await audit(tx, current, "replaced");
      }
      const id = randomUUID();
      const actionHash = action(d, key);
      const refs = await refsFor(tx, id, actionHash);
      const created = await tx.artifactReview.create({ data: { ...account, id, revision: d.revision, actionHash, refs,
        nonce: randomBytes(24).toString("base64url"), expiresAt: new Date(Math.min(until.getTime(), now.getTime() + 60_000)) } });
      await audit(tx, created, "published");
      return id;
    });
  }

  async function cancel(id: string) {
    return locked(async (tx, now, _key, current) => {
      if (!current || current.id !== id || !await bound(tx, current)) return null;
      await tx.artifactReview.update({ where: { id }, data: { decision: "INVALIDATED", closedAt: now } });
      await audit(tx, current, "cancelled");
      return true;
    });
  }

  function payload(row: ArtifactReview) {
    return { ...origin, ...binding, runId, approvalId: row.id, actionId: row.revision,
      actionHash: row.actionHash, nonce: row.nonce, expiresAtMs: row.expiresAt.getTime() };
  }

  async function preview(id: string) {
    return locked(async (tx, now, key, row) => {
      if (!row || row.id !== id || row.expiresAt <= now) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (row.actionHash !== action(d, key)) return null;
      // The write guard checks DB time after the producer read, even on repeat previews.
      if (!row.reviewedAt) await audit(tx, row, "previewed");
      await tx.artifactReview.update({ where: { id }, data: { reviewedAt: row.reviewedAt ?? now } });
      return { version, complete: true, kind: d.kind, revision: d.revision, digest: d.digest, text: d.text, signing: payload(row) };
    });
  }

  async function decide(id: string, decision: Decision["decision"], envelope: unknown,
    confirmed: { complete: true; revision: string; digest: string }) {
    return locked(async (tx, now, key, row) => {
      if (!row?.reviewedAt || row.id !== id || row.expiresAt <= now) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (row.actionHash !== action(d, key) || confirmed.complete !== true ||
          confirmed.revision !== d.revision || confirmed.digest !== d.digest) return null;
      const references = row.refs as Subjects;
      // #630 catches errors. Require a verified receipt or throw so any
      // partial claim, including a failed audit append, rolls back.
      const receipt = await decisionReceipt<Decision>(protocol, {
        origin, phone, references, expected: { ...payload(row), decision },
        activeKey: async () => crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(key, "hex")),
          { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]),
        async claimOnce(verified) {
          const stored = await tx.artifactReview.update({
            where: { ...account, id, closedAt: null, actionHash: row.actionHash, nonce: row.nonce },
            data: { decision, receiptRef: opaque(), closedAt: now },
          });
          if (!stored.receiptRef || !stored.closedAt || stored.decision !== verified.decision) return null;
          await audit(tx, stored, "decided");
          return { status: "committed", decision: verified, phoneSessionId: phone.sessionId,
            references: stored.refs as Subjects, receiptRef: stored.receiptRef, decidedAtMs: stored.closedAt.getTime() };
        },
      }, envelope);
      if (!receipt) throw new Error("Review decision denied");
      return receipt;
    });
  }
  return { publish, cancel, preview, decide };
}

// Owner-side committed readback for the origin that published the review.
// It reports a closed outcome only and never resumes, dispatches or reopens
// work. A decision counts as committed only with its receipt and its single
// decision audit row. Neither this readback nor a preview authorizes execution.
export async function artifactReviewOutcome(transaction: AuthorityTransaction, origin: Scope, approvalId: string) {
  const { tenantId, userId, sessionId } = scopeSchema.parse(origin);
  const id = z.string().uuid().parse(approvalId);
  if (process.env.ARTIFACT_REVIEW !== "true" || currentTenantId() !== tenantId) return null;
  return transaction(async tx => {
    const row = await tx.artifactReview.findFirst({ where: { id, tenantId, userId, closedAt: { not: null } } });
    if (!row?.closedAt || !row.decision) return null;
    const refs = row.refs as Subjects;
    if (await tx.reviewSubject.count({ where: {
      tenantId, userId, domain: "session", subject: sessionId, ref: refs.sessionRef,
    } }) !== 1) return null;
    const base = { version, approvalId: id, revision: row.revision, executes: false as const };
    if (row.decision === "INVALIDATED") return { ...base, decision: "INVALIDATED" as const, committed: false as const };
    if ((row.decision !== "APPROVED" && row.decision !== "REJECTED") || !row.receiptRef || !row.reviewedAt ||
        await tx.activityLog.count({ where: { tenantId, actor: userId, resource: "artifact_review",
          resourceId: refs.scope.approvalRef, action: "artifact.decided" } }) !== 1) return null;
    return { ...base, decision: row.decision as Decision["decision"], committed: true as const,
      receiptRef: row.receiptRef, decidedAtMs: row.closedAt.getTime() };
  });
}
