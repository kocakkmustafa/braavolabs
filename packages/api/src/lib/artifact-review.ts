import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { ArtifactReview, Prisma } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import { z } from "zod";
import type { AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";
import { bindingSchema, scopeSchema, type Binding, type Scope } from "../modules/device-pairing/contract";
import { decisionReceipt, receiptV1 } from "../modules/device-pairing/decision-receipt";
import { grantClockIn } from "../modules/approval/grant-clock";

export const version = "artifact-review.v1";
/** Version 2: a rejection may carry words. Used only between two clients that both name it; every other answer stays version 1. */
export const wordsVersion = "artifact-review.v2";
export const reviewWordsEnabled = () => process.env.ARTIFACT_REVIEW_WORDS === "true";
// As strict as the text of a draft, and no control characters but tab and line feed: the words are shown in a terminal.
const unshowableWords = /[\uD800-\uDFFF\u0000-\u0008\u000B-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]/u;
export const reviewWords = z.string().min(1).max(1000).refine(words => !!words.trim() && !unshowableWords.test(words));
/** How long one published review can be read and signed; never past the end of either pairing session. */
export const reviewTtlMs = 300_000;
const hash = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const opaque = () => randomBytes(16).toString("hex");
type Subjects = Omit<z.infer<typeof receiptV1>, "receiptRef" | "decision" | "decidedAtMs" | "protocol" | "version">;
const draft = z.strictObject({
  kind: z.enum(["PLAN", "SPEC"]), sessionId: scopeSchema.shape.sessionId,
  revision: z.string().uuid(), digest: z.string().regex(/^[a-f0-9]{64}$/),
  text: z.string().min(1).max(32768), takesWords: z.boolean().optional(),
}).refine(d => d.text.trim() && Buffer.from(d.text).toString() === d.text &&
  createHash("sha256").update(d.text, "utf8").digest("hex") === d.digest);

type Decision = Scope & Binding & {
  runId: string; approvalId: string; actionId: string; actionHash: string;
  nonce: string; expiresAtMs: number; decision: "APPROVED" | "REJECTED"; wordsDigest?: string;
};

/** One line in the log, by its opaque reference. The pairing role may read back only the id. */
export async function auditReview(tx: Prisma.TransactionClient, row: Pick<ArtifactReview, "tenantId" | "userId" | "refs">, event: string) {
  await tx.activityLog.create({ select: { id: true }, data: { tenantId: row.tenantId, actor: row.userId, resource: "artifact_review",
    resourceId: (row.refs as Subjects).scope.approvalRef, action: "artifact." + event } });
}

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

const wordsProtocol: Parameters<typeof decisionReceipt<Decision>>[0] = {
  signingInput: signedApproval.wordsSigningInput,
  verifySignature: (envelope, expected, key, now) =>
    signedApproval.verifyWordsSignature(envelope, expected as signedApproval.WordsDecision, key, now),
};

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
      // The definer takes the locks: the pairing role may not lock runs or companies itself.
      const [live] = await tx.$queryRaw<Array<{ now: Date; publicKey: string; until: Date }>>`
        SELECT public_key AS "publicKey", stamp AS now, until
        FROM lock_artifact_review(${runId}, ${tenantId}, ${userId}, ${sessionId}, ${phone.sessionId}, ${deviceId}, ${keyId})`;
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
    await auditReview(tx, row, event);
  }

  // A new generation must explicitly name the review it replaces. A
  // cancelled or decided revision cannot be published under a new nonce.
  async function publish(replaces: string | null) {
    return locked(async (tx, now, key, current, until) => {
      // An expired slot cannot be cancelled by its now-dead session. Only
      // the DB clock, under the run lock, allows another binding to free it.
      if (current && current.expiresAt <= now && replaces === null) {
        await tx.artifactReview.update({ where: { id: current.id, tenantId }, data: { decision: "INVALIDATED", closedAt: now } });
        await audit(tx, current, "expired");
        current = null;
      }
      if ((current?.id ?? null) !== replaces) return null;
      // Before the producer: publishing may replace the stored draft, and a refusal must leave it.
      if (current && !await bound(tx, current)) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (current) {
        await tx.artifactReview.update({ where: { id: current.id, tenantId }, data: { decision: "INVALIDATED", closedAt: now } });
        await audit(tx, current, "replaced");
      }
      const id = randomUUID();
      const actionHash = action(d, key);
      const refs = await refsFor(tx, id, actionHash);
      const created = await tx.artifactReview.create({ data: { ...account, id, revision: d.revision, actionHash, refs,
        nonce: randomBytes(24).toString("base64url"), expiresAt: new Date(Math.min(until.getTime(), now.getTime() + reviewTtlMs)) } });
      await audit(tx, created, "published");
      return id;
    });
  }

  async function cancel(id: string) {
    return locked(async (tx, now, _key, current) => {
      if (!current || current.id !== id || !await bound(tx, current)) return null;
      await tx.artifactReview.update({ where: { id, tenantId }, data: { decision: "INVALIDATED", closedAt: now } });
      await audit(tx, current, "cancelled");
      return true;
    });
  }

  function payload(row: ArtifactReview) {
    return { ...origin, ...binding, runId, approvalId: row.id, actionId: row.revision,
      actionHash: row.actionHash, nonce: row.nonce, expiresAtMs: row.expiresAt.getTime() };
  }

  // `knowsWords`: this phone can sign version 2. It is asked for words only when the computer that published can show them.
  async function preview(id: string, knowsWords = false) {
    return locked(async (tx, now, key, row) => {
      if (!row || row.id !== id || row.expiresAt <= now) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (row.actionHash !== action(d, key)) return null;
      // The write guard checks DB time after the producer read, even on repeat previews.
      if (!row.reviewedAt) await audit(tx, row, "previewed");
      await tx.artifactReview.update({ where: { id, tenantId }, data: { reviewedAt: row.reviewedAt ?? now } });
      return { version: knowsWords && d.takesWords && reviewWordsEnabled() ? wordsVersion : version, complete: true, kind: d.kind, revision: d.revision, digest: d.digest, text: d.text, signing: payload(row) };
    });
  }

  // `words` were looked at by the route (reviewWords). Their protocol signs nothing but a rejection.
  async function decide(id: string, decision: Decision["decision"], envelope: unknown,
    confirmed: { complete: true; revision: string; digest: string }, words?: string) {
    const withWords = words !== undefined;
    if (withWords && !reviewWordsEnabled()) return null;
    const signed = withWords ? { wordsDigest: createHash("sha256").update(words, "utf8").digest("hex") } : {};
    return locked(async (tx, now, key, row) => {
      if (!row?.reviewedAt || row.id !== id || row.expiresAt <= now) return null;
      const d = draft.parse(await context.currentClearedDraft(tx));
      if (row.actionHash !== action(d, key) || confirmed.complete !== true ||
          confirmed.revision !== d.revision || confirmed.digest !== d.digest || (withWords && !d.takesWords)) return null;
      const references = row.refs as Subjects;
      // #630 catches errors. Require a verified receipt or throw so any
      // partial claim, including a failed audit append, rolls back.
      const receipt = await decisionReceipt<Decision>(withWords ? wordsProtocol : protocol, {
        origin, phone, references, expected: { ...payload(row), decision, ...signed },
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
      // Decided: the stored text has no more use. Its digest stays. The words stand beside it until the computer read them.
      const { count } = await tx.artifactDraft.updateMany({ where: { ...account, revision: d.revision, abortedAt: null },
        data: { abortedAt: now, clearedText: null, ...(withWords ? { words, ...signed } : {}) } });
      if (withWords && count !== 1) throw new Error("Review decision denied");
      return receipt;
    });
  }
  return { publish, cancel, preview, decide };
}

// Owner-side committed readback for the origin that published the review.
// It reports a closed outcome only and never resumes, dispatches or reopens
// work. A decision counts as committed only with its receipt and its single
// decision audit row. Neither this readback nor a preview authorizes execution.
// A pairing session lives five minutes. A later owner session of the same person reads the outcome by naming the draft it
// published (revision, digest, its own work session): only the computer that wrote it knows all three. That ends when the
// publishing session was revoked (sign-out, password change); a session that merely ran out does not count as revoked.
export type DraftProof = { revision: string; digest: string; sessionId: string };
export async function artifactReviewOutcome(transaction: AuthorityTransaction, origin: Scope, approvalId: string, proof?: DraftProof,
  knowsWords = false) {
  const { tenantId, userId, sessionId } = scopeSchema.parse(origin);
  const id = z.string().uuid().parse(approvalId);
  if (process.env.ARTIFACT_REVIEW !== "true" || currentTenantId() !== tenantId) return null;
  return transaction(async tx => {
    const row = await tx.artifactReview.findFirst({ where: { id, tenantId, userId, closedAt: { not: null } } });
    if (!row?.closedAt || !row.decision) return null;
    const refs = row.refs as Subjects;
    let publisher = sessionId;
    if (proof) {
      const own = await tx.artifactDraft.findFirst({ select: { sessionId: true }, where: { tenantId, userId, runId: row.runId,
        revision: row.revision, digest: proof.digest, draftSessionId: proof.sessionId } });
      if (!own || proof.revision !== row.revision ||
          !await tx.pairingSession.count({ where: { id: own.sessionId, tenantId, userId, side: "owner", revokedAt: null } })) return null;
      publisher = own.sessionId;
    }
    if (await tx.reviewSubject.count({ where: {
      tenantId, userId, domain: "session", subject: publisher, ref: refs.sessionRef,
    } }) !== 1) return null;
    const base = { version, approvalId: id, revision: row.revision, executes: false as const };
    if (row.decision === "INVALIDATED") return { ...base, decision: "INVALIDATED" as const, committed: false as const };
    if ((row.decision !== "APPROVED" && row.decision !== "REJECTED") || !row.receiptRef || !row.reviewedAt ||
        !(await tx.$queryRaw<{ ok: boolean }[]>`SELECT artifact_decision_audited(${tenantId}, ${userId}, ${refs.scope.approvalRef}) AS ok`)[0]?.ok) return null;
    const outcome = { ...base, decision: row.decision as Decision["decision"], committed: true as const,
      receiptRef: row.receiptRef, decidedAtMs: row.closedAt.getTime() };
    const said = knowsWords && reviewWordsEnabled() && row.decision === "REJECTED" ? await takeWords(tx, row) : null;
    return said ? { ...outcome, version: wordsVersion, ...said } : outcome;
  });
}

/** The words of this rejection, once: the transaction that gives them erases them. null: none were signed. */
async function takeWords(tx: Prisma.TransactionClient, { tenantId, userId, runId, revision }: ArtifactReview) {
  const draft = await tx.artifactDraft.findFirst({ select: { id: true, words: true, wordsDigest: true, abortedAt: true },
    where: { tenantId, userId, runId, revision, wordsDigest: { not: null } } });
  if (!draft?.wordsDigest) return null;
  const fresh = draft.abortedAt! > await wordsCutoff(tx);
  // Of two readers at once only one finds them: the row is locked by the first.
  const { count } = draft.words === null ? { count: 0 }
    : await tx.artifactDraft.updateMany({ where: { id: draft.id, tenantId, words: { not: null } }, data: { words: null } });
  return { words: count === 1 && fresh ? draft.words : null, wordsDigest: draft.wordsDigest };
}

const wordsCutoff = async (tx: Prisma.TransactionClient) => new Date((await grantClockIn(tx)).getTime() - reviewTtlMs);

/** Words the computer never asked for, or too late. Reads first: where none were ever kept, no right to erase them is needed. */
export async function eraseLeftWords(tx: Prisma.TransactionClient, { tenantId, userId }: Pick<Scope, "tenantId" | "userId">) {
  const left = { tenantId, userId, words: { not: null }, abortedAt: { lte: await wordsCutoff(tx) } };
  if (await tx.artifactDraft.count({ where: left })) await tx.artifactDraft.updateMany({ where: left, data: { words: null } });
}
