import { createHash, randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import type { Prisma } from "@prisma/client";
import { signedApproval } from "@braavo/core";
import { z } from "zod";
import { artifactReview, auditReview, eraseLeftWords, reviewTtlMs, reviewWordsEnabled } from "../../lib/artifact-review";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { pairingAuthority, type AuthorityTransaction } from "../../lib/device-credential-store";
import { logger } from "../../lib/logger";
import { currentTenantId, runWithTenant } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { requirePermission } from "../../middleware/require-permission";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { draftAnchorPrefix } from "../run/anchor-run";
import { artifactReviewRouter, knows } from "./artifact-review-router";
import { artifactReviewTransport, type ClearedDraftProducer } from "./artifact-review-transport";
import { grantClockIn } from "./grant-clock";
import { approvalsWait } from "./wait-switch";

// KOD-07 (BRA-434), mounted at /api/v1/artifact-review/v1. Contract: artifact-review.md.
// The CLI (owner side) publishes a plan or spec, the linked phone reads and signs it, the CLI reads the outcome.
// No route here starts, resumes or continues anything, and none ever will: the run row is only an anchor.
type Tx = Prisma.TransactionClient;
type Run = Parameters<ClearedDraftProducer>[1];

export const artifactReviewEnabled = () => process.env.ARTIFACT_REVIEW === "true" && pairingAuthority() !== undefined;

const uuid = z.string().uuid();
/** Published drafts of one person in 24 hours, whatever became of them. Requests at the same moment may pass it by their number. */
export const dailyDrafts = 200;
/** APPROVALS_WAIT: a draft that nobody signed in time is published again when the person comes back. That is the same draft, so it
 * counts once; what is published in a day, repeats included, has this ceiling. */
export const dailyPublishings = 2_000;
// The phone shows no text with half pairs or signs that turn the writing direction: such a draft could never be signed.
const unshowable = /[\uD800-\uDFFF\u0000\u202A-\u202E\u2066-\u2069]/u;
const publishBody = z.strictObject({
  pipelineId: z.string().min(1).max(200), replaces: uuid.nullable(), version: knows,
  draft: z.strictObject({ kind: z.enum(["PLAN", "SPEC"]), sessionId: z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/), revision: uuid,
    digest: z.string().regex(/^[0-9a-f]{64}$/), text: z.string().min(1).max(32768).refine(text => !!text.trim() && !unshowable.test(text)) })
    .refine(({ digest, text }) => digest === createHash("sha256").update(text, "utf8").digest("hex")), // before a run is made for it
});
const abortBody = z.strictObject({ revision: uuid, approvalId: uuid.optional() });

const transaction: AuthorityTransaction = work => {
  const authority = pairingAuthority();
  if (!authority) throw new Error("Pairing executor required");
  return authority(work);
};

const erase = () => ({ abortedAt: new Date(), clearedText: null }); // the database writes its own time

/** The live draft of this run, held against a replacement until the caller's transaction ends. */
const storedDraft: ClearedDraftProducer = async (tx, run) => {
  const [row] = await tx.$queryRaw<unknown[]>`
    SELECT kind, draft_session_id AS "sessionId", revision::text AS revision, digest, cleared_text AS text, takes_words AS "takesWords" FROM artifact_drafts
    WHERE run_id = ${run.runId} AND tenant_id = ${run.tenantId} AND user_id = ${run.userId} AND session_id = ${run.sessionId}
      AND aborted_at IS NULL FOR SHARE`;
  return row;
};

// Any member may pause a run; a paused anchor ends like an open one.
const openAnchor: Prisma.RunWhereInput = { status: { in: ["WAITING_APPROVAL", "PAUSED"] }, completedAt: null };

/** Closes the anchor. `freed`: nothing was published, so the same revision may be sent again. */
const closeAnchor = ({ tenantId, userId }: Scope, runId: string, freed = false) => tenantTx(async tx => {
  if (!runId.startsWith(draftAnchorPrefix)) return;
  await tx.run.updateMany({
    where: { id: runId, tenantId, ownerUserId: userId, ...openAnchor },
    data: { status: "CANCELLED", state: "CANCELLED", completedAt: await grantClockIn(tx), ...(freed ? { idempotencyKey: null } : {}) },
  });
});

/** Text nobody can sign any more, and its anchors: the review ran out and the CLI did not come back to end it. */
async function sweep({ tenantId, userId }: Pick<Scope, "tenantId" | "userId">) {
  try {
    await transaction(async tx => {
      const now = await grantClockIn(tx);
      await tx.artifactDraft.updateMany({ data: erase(),
        where: { tenantId, userId, abortedAt: null, clearedAt: { lte: new Date(now.getTime() - reviewTtlMs) } } });
      await eraseLeftWords(tx, { tenantId, userId });
      // Closed, so that the computer reads "nobody signed" and not "unknown" for ever.
      for (const row of await tx.artifactReview.findMany({ where: { tenantId, userId, closedAt: null, expiresAt: { lte: now } } })) {
        const { count } = await tx.artifactReview.updateMany({ where: { id: row.id, tenantId, closedAt: null }, data: { decision: "INVALIDATED", closedAt: now } });
        if (count) await auditReview(tx, row, "expired");
      }
    });
  } finally {
    await tenantTx(async tx => {
      const now = await grantClockIn(tx);
      await tx.run.updateMany({ where: { id: { startsWith: draftAnchorPrefix }, tenantId, ownerUserId: userId,
        ...openAnchor, deadline: { lte: now } },
      data: { status: "CANCELLED", state: "CANCELLED", completedAt: now } });
    });
  }
}

/** Hourly, from the approval expiry cron: everyone who sent a draft in the last two days, or whose anchor is still open, or whose
 * rejection left words, however old: the answer closed that anchor, so only the draft tells. */
export async function sweepLeftDrafts() {
  const anchor = { id: { startsWith: draftAnchorPrefix } };
  const people = await prisma.run.findMany({ distinct: ["tenantId", "ownerUserId"], select: { tenantId: true, ownerUserId: true },
    where: { ...anchor, OR: [{ createdAt: { gte: new Date(Date.now() - 48 * 3_600_000) } }, openAnchor] } });
  for (const { tenantId, ownerUserId: userId } of people) {
    if (!tenantId || !userId) continue;
    try { await runWithTenant(tenantId, () => sweep({ tenantId, userId })); }
    catch (err) { logger.error({ tenantId, err }, "Erasing left drafts failed"); }
  }
  // The app's own role cannot read drafts: the pairing executor looks, one tenant at a time.
  for (const { tenantId } of await prisma.run.groupBy({ by: ["tenantId"], where: anchor })) {
    if (!tenantId) continue;
    try {
      await runWithTenant(tenantId, () => transaction(async tx => {
        // Grouped by the database, from the index of the drafts that hold words (artifact_drafts_left_words_idx).
        for (const { userId } of await tx.artifactDraft.groupBy({ by: ["userId"], where: { tenantId, words: { not: null } } }))
          await eraseLeftWords(tx, { tenantId, userId });
      }));
    } catch (err) { logger.error({ tenantId, err }, "Erasing left words failed"); }
  }
}

function sweepLater(scope: Scope) {
  // Best effort in this process; the hourly sweep and the person's next publish do the same after a restart.
  setTimeout(() => { void runWithTenant(scope.tenantId, () => sweep(scope)).catch(() => undefined); }, reviewTtlMs + 5_000).unref();
}

/** The one enrolled phone key of an owner session (or of a phone session). Two are as good as none. */
async function linked(tx: Tx, { tenantId, userId }: Scope, side: { sessionId: string } | { phoneSession: string }) {
  const keys = await tx.deviceCredential.findMany({ take: 2,
    where: { tenantId, userId, ...side, revokedAt: null, enrolledAt: { not: null }, delegationId: { not: null } },
    select: { sessionId: true, phoneSession: true, deviceId: true, keyId: true } });
  return keys.length === 1 && keys[0].phoneSession ? { ...keys[0], phoneSession: keys[0].phoneSession } : null;
}

async function anchorFor({ tenantId, userId }: Scope, pipelineId: string, revision: string) {
  return tenantTx(async tx => {
    const pipeline = await tx.pipeline.findFirst({ select: { companyId: true },
      where: { id: pipelineId, company: { ...memberCompany({ tenantId, userId }), status: "ACTIVE" } } });
    if (!pipeline) return null;
    const now = await grantClockIn(tx);
    // Runs of refused drafts count too: they stay in the table.
    if (await tx.run.count({ where: { id: { startsWith: draftAnchorPrefix }, tenantId, ownerUserId: userId,
      createdAt: { gte: new Date(now.getTime() - 24 * 3_600_000) } } }) >= (approvalsWait() ? dailyPublishings : dailyDrafts)) return null;
    return (await tx.run.create({ select: { id: true }, data: { id: draftAnchorPrefix + randomUUID(), tenantId, workspaceId: pipeline.companyId,
      pipelineId, ownerUserId: userId, trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {},
      deadline: new Date(now.getTime() + reviewTtlMs), idempotencyKey: "artifact-draft:" + userId + ":" + revision } })).id;
  });
}

/** Has this person room for this draft today? */
async function roomFor(tx: Tx, { tenantId, userId }: Scope, { kind, sessionId: draftSessionId, digest }: z.infer<typeof publishBody>["draft"]) {
  const since = { gte: new Date((await grantClockIn(tx)).getTime() - 24 * 3_600_000) };
  const published = await tx.artifactDraft.count({ where: { tenantId, userId, clearedAt: since } });
  if (published < dailyDrafts) return true;
  if (!approvalsWait() || published >= dailyPublishings) return false;
  const drafts = await tx.artifactDraft.groupBy({ by: ["draftSessionId", "kind", "digest"], where: { tenantId, userId, clearedAt: since } });
  return drafts.length < dailyDrafts || drafts.some(d => d.draftSessionId === draftSessionId && d.kind === kind && d.digest === digest);
}

async function publish(origin: Scope, body: unknown) {
  const { pipelineId, replaces, version, draft } = publishBody.parse(body);
  const { tenantId, userId, sessionId } = origin;
  await sweep(origin);
  const phone = await transaction(async tx => await roomFor(tx, origin, draft) ? linked(tx, origin, { sessionId }) : null);
  if (!phone) return null;
  // A replacement stays on the run of the review it names; the lock compares person, session and phone again.
  const runId = replaces === null ? await anchorFor(origin, pipelineId, draft.revision)
    : (await transaction(tx => tx.artifactReview.findFirst({ where: { id: replaces, tenantId, userId, closedAt: null }, select: { runId: true } })))?.runId;
  if (!runId || !runId.startsWith(draftAnchorPrefix)) return null;
  const run: Run = { tenantId, userId, runId, sessionId };
  const { sessionId: draftSessionId, text: clearedText, ...rest } = draft;
  let approvalId: string | null = null;
  sweepLater(origin); // before the write: its answer may be lost
  try {
    approvalId = await artifactReview(transaction, signedApproval, {
      origin, phone: { tenantId, userId, sessionId: phone.phoneSession }, binding: { deviceId: phone.deviceId, keyId: phone.keyId }, runId,
      // Runs under the run lock, in the transaction that writes the review: both are stored, or neither.
      async currentClearedDraft(tx) {
        await tx.artifactDraft.updateMany({ where: { tenantId, userId, runId, sessionId, abortedAt: null }, data: erase() });
        await tx.artifactDraft.create({ select: { id: true }, data: { ...rest, tenantId, userId, runId, sessionId, draftSessionId, clearedText,
          takesWords: version !== undefined && reviewWordsEnabled() } });
        return storedDraft(tx, run);
      },
    }).publish(replaces);
  } finally {
    if (!approvalId && replaces === null) await closeAnchor(origin, runId, true).catch(() => undefined);
  }
  return approvalId && { approvalId };
}

// Works without the phone, also after it was unlinked. The draft row is the lock: a decision holds it to its commit, so either the
// decision was first and stays, or it finds no draft and is refused.
async function abort(origin: Scope, body: unknown) {
  const { revision, approvalId } = abortBody.parse(body);
  const { tenantId, userId, sessionId } = origin;
  const runId = await transaction(async tx => {
    const mine = { tenantId, userId, sessionId, revision };
    const draft = await tx.artifactDraft.findFirst({ where: mine, select: { runId: true } });
    if (!draft || (approvalId && !await tx.artifactReview.count({ where: { id: approvalId, tenantId, userId, revision } }))) return null;
    await tx.artifactDraft.updateMany({ where: { ...mine, abortedAt: null }, data: erase() });
    // Too late: the answer stands, and "withdrawn" would be untrue.
    if (await tx.artifactReview.count({ where: { tenantId, userId, revision, decision: { in: ["APPROVED", "REJECTED"] } } })) return null;
    const open = await tx.artifactReview.findFirst({ where: { tenantId, userId, runId: draft.runId, revision, closedAt: null } });
    if (open) {
      await tx.artifactReview.update({ where: { id: open.id, tenantId }, data: { decision: "INVALIDATED", closedAt: new Date() } });
      await auditReview(tx, open, "cancelled");
    }
    // A newer review on the same run keeps its anchor.
    return await tx.artifactReview.count({ where: { tenantId, userId, runId: draft.runId, closedAt: null } }) ? "" : draft.runId;
  });
  if (runId === null) return null;
  if (runId) await closeAnchor(origin, runId);
  return { aborted: true };
}

/** What waits for this phone: only the fields it will sign, never the text. The text comes with the preview. */
async function pending(phone: Scope, body: unknown) {
  z.strictObject({}).parse(body);
  const { tenantId, userId, sessionId } = phone;
  return transaction(async tx => {
    const key = await linked(tx, phone, { phoneSession: sessionId });
    if (!key || key.sessionId === sessionId) return null;
    const now = await grantClockIn(tx);
    const drafts = await tx.artifactDraft.findMany({ where: { tenantId, userId, sessionId: key.sessionId, abortedAt: null },
      orderBy: { clearedAt: "desc" }, take: 5, select: { runId: true, revision: true, kind: true, digest: true } });
    for (const { runId, revision, kind, digest } of drafts) {
      const row = await tx.artifactReview.findFirst({ where: { tenantId, userId, runId, revision, closedAt: null, expiresAt: { gt: now } } });
      if (!row) continue;
      const { scope, ...refs } = row.refs as { scope: Record<string, string> } & Record<string, unknown>;
      return { serverNowMs: now.getTime(), review: { approvalId: row.id, runId, sessionId: key.sessionId, kind, revision, digest,
        actionHash: row.actionHash, nonce: row.nonce, expiresAtMs: row.expiresAt.getTime(), references: { ...refs, ...scope } } };
    }
    return { serverNowMs: now.getTime(), review: null };
  });
}

export function artifactReviewMount() {
  const r = Router();
  const denied = (res: Response) => { res.status(403).json({ error: "denied" }); };
  r.use((_req, res, next) => { if (artifactReviewEnabled()) next(); else res.status(404).json({ error: "Not found" }); });
  r.use(authMiddleware, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    rateLimit({ keyPrefix: "rl:artifact-review", windowMs: 60_000, maxRequests: 120, identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  const route = (path: string, side: "owner" | "phone", op: (scope: Scope, body: unknown) => Promise<unknown>) =>
    r.post(path, requirePermission("approval:decide"), (req: Request, res: Response) => {
      (async () => {
        const secret = takePairingHandle(req);
        const scopes = new WeakMap<Request, Scope>();
        if (!secret || !req.auth || !req.is("application/json") || currentTenantId() !== req.auth.tenantId ||
            !await bindPairingRequest(scopes, req, side, secret)) return null;
        const scope = scopes.get(req);
        return scope && scope.tenantId === req.auth.tenantId && scope.userId === req.auth.userId ? op(scope, req.body) : null;
      })().then(out => { if (out) res.json(out); else denied(res); }, () => denied(res)); // never echo the text or a database error
    });
  route("/publish", "owner", publish);
  route("/abort", "owner", abort);
  route("/pending", "phone", pending);

  const transport = artifactReviewTransport(transaction, storedDraft);
  r.use(artifactReviewRouter(transaction, signedApproval, transport.verified, transport, (scope, runId) => {
    sweepLater(scope); // words with this answer end like a text nobody read
    return closeAnchor(scope, runId);
  }));
  return r;
}
