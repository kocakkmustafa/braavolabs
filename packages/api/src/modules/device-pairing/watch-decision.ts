/**
 * MOB-12 (BRA-435): Watch decisions on the schema batch 2 tables (#809).
 *
 * A Watch key is enrolled through the user's live, enrolled phone key and its
 * live phone pairing session; the phone asks for one short single-use grant per
 * paired approval and Watch key; the Watch signs the exact input below with its
 * own key; the server verifies ES256 over that input rebuilt from its own rows
 * and spends the grant once through consume_watch_grant, which records an
 * immutable Watch decision (wr1_ receipt).
 *
 *   ["braavo.watch-decision",1,"ES256",tenantId,userId,watchDeviceId,watchKeyId,
 *    grantId,approvalId,actionHash,nonce,expiresAtMs,decision]
 *
 * NOT done here: applying the recorded decision to the approval. Only the
 * signed phone-decision definer can decide a paired approval today, so every
 * receipt says committed:false (the mobile committedWatchDecision check then
 * fails closed) until a follow-up definer exists (MOB-12-schema-request.md).
 *
 * Everything runs in the pairing executor's transaction (aicos_pairing, tenant
 * bound). Every refusal is null; callers answer one generic 404.
 * Flag WATCH_DECISIONS (literal "true"), OFF by default.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { roleCan } from "../../lib/rbac";
import { grantClockIn } from "../approval/grant-clock";
import type { Scope } from "./contract";

export const WATCH_FLAG = "WATCH_DECISIONS";
export const watchDecisionsEnabled = (env: NodeJS.ProcessEnv = process.env) => env[WATCH_FLAG] === "true";

export const WATCH_PROTOCOL = "braavo.watch-decision";
/** Grant lifetime asked of the issuer; the table and the phone allow at most 120 s (20 s for phone clock skew). */
export const WATCH_GRANT_MS = 100_000;
/** A grant shorter than this is not worth issuing (the Watch needs a user gesture). */
export const MIN_GRANT_MS = 10_000;
/** Watch key validity: the table allows at most 30 days after enrolment. */
export const MAX_WATCH_VALID_SEC = 30 * 24 * 3600 - 300;

const x963 = z.string().regex(/^04[0-9a-f]{128}$/);
const watchDeviceId = z.string().regex(/^watch:[a-f0-9]{32}$/);
const watchKeyId = z.string().regex(/^wkey:[a-f0-9]{32}$/);
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const approvalId = z.string().regex(new RegExp("^p16_" + uuid + "$"));
const grantId = z.string().regex(new RegExp("^wg1_" + uuid + "$"));
const decision = z.enum(["APPROVED", "REJECTED"]);
/** Tenant and user ids the phone accepts in a grant (mobile scopeIdSource): never a device namespace. */
const scopeId = /^(?!(phone|key|watch|wkey):)[A-Za-z0-9_:-]{1,200}$/;

export const enrollSchema = z.strictObject({
  publicKey: x963,
  phonePublicKey: x963,
  watchDeviceId,
  watchKeyId,
  validForSec: z.number().int().min(3600).max(MAX_WATCH_VALID_SEC),
});
export const revokeSchema = z.strictObject({ watchKeyId, confirmed: z.literal(true) });
export const grantSchema = z.strictObject({ approvalId, watchKeyId });
export const envelopeSchema = z.strictObject({
  protocol: z.literal(WATCH_PROTOCOL),
  version: z.literal(1),
  algorithm: z.literal("ES256"),
  payload: z.strictObject({
    grantId,
    approvalId,
    tenantId: z.string().min(1).max(200),
    userId: z.string().min(1).max(200),
    watchDeviceId,
    watchKeyId,
    actionHash: z.string().regex(/^v1:[a-f0-9]{64}$/),
    nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
    expiresAtMs: z.number().int().positive(),
    decision,
  }),
  signature: z.string().regex(/^[A-Za-z0-9_-]{85}[AQgw]$/),
});
export const decideSchema = z.strictObject({ approvalId, envelope: envelopeSchema });
export const receiptSchema = z.strictObject({ approvalId });

export interface WatchGrant {
  grantId: string;
  approvalId: string;
  tenantId: string;
  userId: string;
  watchDeviceId: string;
  watchKeyId: string;
  actionHash: string;
  nonce: string;
  expiresAtMs: number;
}

export interface WatchReceipt {
  receiptId: string;
  grantId: string;
  approvalId: string;
  actionHash: string;
  watchKeyId: string;
  decision: "APPROVED" | "REJECTED";
  decidedAtMs: number;
  /** The approval itself is not decided by a Watch decision yet (see header). */
  committed: false;
}

/** The exact bytes the Watch signs (mobile lib/watchDecision.ts watchInput). */
export function watchInput(g: WatchGrant, choice: "APPROVED" | "REJECTED"): string {
  return JSON.stringify([WATCH_PROTOCOL, 1, "ES256", g.tenantId, g.userId, g.watchDeviceId, g.watchKeyId,
    g.grantId, g.approvalId, g.actionHash, g.nonce, g.expiresAtMs, choice]);
}

async function importKey(hex: string) {
  try {
    return await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(hex, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  } catch {
    return null;
  }
}

/** ES256 raw r||s (64 bytes, base64url) over the UTF-8 input. */
export async function verifyWatchSignature(publicKeyHex: string, input: string, signature: string): Promise<boolean> {
  const key = await importKey(publicKeyHex);
  const sig = Buffer.from(signature, "base64url");
  if (!key || sig.length !== 64 || sig.toString("base64url") !== signature) return false;
  return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, new Uint8Array(sig),
    new TextEncoder().encode(input));
}

type Tx = Prisma.TransactionClient;
type PairedFacts = { approvalId: string; actionHash: string; runId: string; companyId: string; pipelineId: string;
  ownerSessionId: string };

/**
 * The same live prerequisites the signed phone decision requires
 * (paired-approval.ts active()): a verified member who may decide approvals in
 * the company, both pairing sessions live, and a pending, unexpired approval of
 * a run that waits for it. Returns the approval expiry or null.
 */
async function decidable(tx: Tx, actor: Scope, b: PairedFacts, now: Date): Promise<Date | null> {
  const { tenantId, userId } = actor;
  const user = await tx.user.findFirst({
    where: { id: userId, tenantId, emailVerifiedAt: { not: null },
      companyMemberships: { some: { tenantId, companyId: b.companyId } } },
    select: { role: true },
  });
  if (!user || !roleCan(user.role, "approval:decide")) return null;
  const sessions = await tx.pairingSession.count({ where: {
    tenantId, userId, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
    OR: [{ id: b.ownerSessionId, side: "owner" }, { id: actor.sessionId, side: "phone" }],
  } });
  if (sessions !== 2 || b.ownerSessionId === actor.sessionId) return null;
  const approval = await tx.approval.findFirst({
    where: { id: b.approvalId, tenantId, runId: b.runId, actionHash: b.actionHash, status: "PENDING",
      consumedAt: null, decidedAt: null, decidedBy: null, expiresAt: { gt: now }, createdAt: { lte: now },
      run: { tenantId, ownerUserId: userId, workspaceId: b.companyId, pipelineId: b.pipelineId,
        status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", completedAt: null,
        OR: [{ deadline: null }, { deadline: { gt: now } }],
        pipeline: { companyId: b.companyId, company: { tenantId } } } },
    select: { expiresAt: true },
  });
  return approval?.expiresAt ?? null;
}

const pairedSelect = { approvalId: true, actionHash: true, expiresAt: true, runId: true, companyId: true,
  pipelineId: true, ownerSessionId: true } as const;

/** A failed statement aborts the executor transaction: refuse outside it. */
async function refuseOnError<T>(work: () => Promise<T | null>): Promise<T | null> {
  try {
    return await work();
  } catch {
    return null;
  }
}

/** Enrol a Watch key through this phone session's own live phone key. */
export function enrollWatchKey(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = enrollSchema.safeParse(body).data;
  if (!input || input.publicKey === input.phonePublicKey) return Promise.resolve(null);
  return refuseOnError(async () => {
    if (!await importKey(input.publicKey)) return null;
    return transaction(async tx => {
      const now = await grantClockIn(tx);
      const phone = await tx.deviceCredential.findFirst({
        where: { publicKey: input.phonePublicKey, tenantId: actor.tenantId, userId: actor.userId,
          phoneSession: actor.sessionId, enrolledAt: { lte: now }, revokedAt: null },
        select: { publicKey: true },
      });
      if (!phone) return null;
      // The guard trigger re-checks the phone key and live phone session and stamps enrolled_at.
      const row = await tx.watchCredential.create({
        data: { publicKey: input.publicKey, tenantId: actor.tenantId, userId: actor.userId,
          phonePublicKey: phone.publicKey, phoneSession: actor.sessionId, deviceId: input.watchDeviceId,
          keyId: input.watchKeyId, validUntil: new Date(now.getTime() + input.validForSec * 1000) },
        select: { deviceId: true, keyId: true, validUntil: true },
      });
      return { watchDeviceId: row.deviceId, watchKeyId: row.keyId, validUntilMs: row.validUntil.getTime() };
    });
  });
}

/** Revoke one of this user's Watch keys enrolled through this phone session (one way). */
export function revokeWatchKey(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = revokeSchema.safeParse(body).data;
  if (!input) return Promise.resolve(null);
  return refuseOnError(() => transaction(async tx => {
    const { count } = await tx.watchCredential.updateMany({
      where: { tenantId: actor.tenantId, userId: actor.userId, keyId: input.watchKeyId,
        phoneSession: actor.sessionId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return count === 1 ? { revoked: true as const } : null;
  }));
}

/**
 * Issue one grant for a paired approval delivered to this phone session and one
 * live Watch key enrolled through the same phone key. A previous live grant for
 * the same approval and Watch is revoked first.
 */
export function issueWatchGrant(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = grantSchema.safeParse(body).data;
  if (!input || !scopeId.test(actor.tenantId) || !scopeId.test(actor.userId)) return Promise.resolve(null);
  return refuseOnError(() => transaction(async (tx): Promise<WatchGrant | null> => {
    const now = await grantClockIn(tx);
    const watch = await tx.watchCredential.findFirst({
      where: { tenantId: actor.tenantId, userId: actor.userId, keyId: input.watchKeyId,
        phoneSession: actor.sessionId, revokedAt: null, validUntil: { gt: now } },
      select: { publicKey: true, phonePublicKey: true, deviceId: true, keyId: true },
    });
    if (!watch) return null;
    const paired = await tx.pairedApproval.findFirst({
      where: { approvalId: input.approvalId, tenantId: actor.tenantId, recipientUserId: actor.userId,
        phoneSessionId: actor.sessionId, publicKey: watch.phonePublicKey, revokedAt: null,
        claimedAt: { not: null, lte: now }, expiresAt: { gt: now } },
      select: pairedSelect,
    });
    if (!paired) return null;
    const approvalExpiry = await decidable(tx, actor, paired, now);
    if (!approvalExpiry) return null;
    const expiresAt = new Date(Math.min(now.getTime() + WATCH_GRANT_MS, paired.expiresAt.getTime(),
      approvalExpiry.getTime()));
    if (expiresAt.getTime() - now.getTime() < MIN_GRANT_MS) return null;
    await tx.watchDecisionGrant.updateMany({
      where: { approvalId: paired.approvalId, watchPublicKey: watch.publicKey, tenantId: actor.tenantId,
        consumedAt: null, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    const grant = await tx.watchDecisionGrant.create({
      data: { grantId: "wg1_" + randomUUID(), tenantId: actor.tenantId, approvalId: paired.approvalId,
        watchPublicKey: watch.publicKey, actionHash: paired.actionHash,
        nonce: randomBytes(24).toString("base64url"), expiresAt },
      select: { grantId: true, approvalId: true, actionHash: true, nonce: true, expiresAt: true },
    });
    return { grantId: grant.grantId, approvalId: grant.approvalId, tenantId: actor.tenantId, userId: actor.userId,
      watchDeviceId: watch.deviceId, watchKeyId: watch.keyId, actionHash: grant.actionHash, nonce: grant.nonce,
      expiresAtMs: grant.expiresAt.getTime() };
  }));
}

/**
 * Verify the Watch's signature over the input rebuilt from the server's own
 * grant and key rows (every relayed field must match them), then spend the
 * grant once. Returns the recorded receipt, read back in a fresh transaction.
 */
export async function decideWithWatch(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = decideSchema.safeParse(body).data;
  if (!input) return null;
  const { payload: p, signature } = input.envelope;
  if (p.approvalId !== input.approvalId || p.tenantId !== actor.tenantId || p.userId !== actor.userId) return null;
  const receiptId = await refuseOnError(() => transaction(async tx => {
    const now = await grantClockIn(tx);
    const grant = await tx.watchDecisionGrant.findFirst({
      where: { grantId: p.grantId, tenantId: actor.tenantId, approvalId: input.approvalId,
        consumedAt: null, revokedAt: null, expiresAt: { gt: now },
        watch: { tenantId: actor.tenantId, userId: actor.userId, phoneSession: actor.sessionId,
          keyId: p.watchKeyId, deviceId: p.watchDeviceId, revokedAt: null, validUntil: { gt: now } } },
      select: { grantId: true, approvalId: true, actionHash: true, nonce: true, expiresAt: true, watchPublicKey: true,
        watch: { select: { deviceId: true, keyId: true } } },
    });
    if (!grant) return null;
    const expected: WatchGrant = { grantId: grant.grantId, approvalId: grant.approvalId, tenantId: actor.tenantId,
      userId: actor.userId, watchDeviceId: grant.watch.deviceId, watchKeyId: grant.watch.keyId,
      actionHash: grant.actionHash, nonce: grant.nonce, expiresAtMs: grant.expiresAt.getTime() };
    if (p.actionHash !== expected.actionHash || p.nonce !== expected.nonce || p.expiresAtMs !== expected.expiresAtMs) {
      return null;
    }
    if (!await verifyWatchSignature(grant.watchPublicKey, watchInput(expected, p.decision), signature)) return null;
    const paired = await tx.pairedApproval.findFirst({
      where: { approvalId: grant.approvalId, tenantId: actor.tenantId, recipientUserId: actor.userId,
        phoneSessionId: actor.sessionId, actionHash: grant.actionHash, revokedAt: null, expiresAt: { gt: now } },
      select: pairedSelect,
    });
    if (!paired || !await decidable(tx, actor, paired, now)) return null;
    const [row] = await tx.$queryRaw<{ receipt: string | null }[]>`
      SELECT public.consume_watch_grant(${grant.grantId}, ${actor.tenantId}, ${grant.watchPublicKey},
        ${p.decision}, ${signature}) AS receipt`;
    return row?.receipt ?? null;
  }));
  if (!receiptId) return null;
  const receipt = await readWatchReceipt(transaction, actor, { approvalId: input.approvalId });
  return receipt?.receiptId === receiptId ? receipt : null;
}

/** The recorded Watch decision for an approval of this user, via this phone session's Watch. */
export function readWatchReceipt(transaction: AuthorityTransaction, actor: Scope, body: unknown) {
  const input = receiptSchema.safeParse(body).data;
  if (!input) return Promise.resolve(null);
  return refuseOnError(() => transaction(async (tx): Promise<WatchReceipt | null> => {
    const row = await tx.watchDecision.findFirst({
      where: { approvalId: input.approvalId, tenantId: actor.tenantId,
        grant: { tenantId: actor.tenantId, watch: { tenantId: actor.tenantId, userId: actor.userId,
          phoneSession: actor.sessionId } } },
      select: { receiptId: true, grantId: true, approvalId: true, actionHash: true, watchKeyId: true,
        decision: true, decidedAt: true },
    });
    if (!row || (row.decision !== "APPROVED" && row.decision !== "REJECTED")) return null;
    return { receiptId: row.receiptId, grantId: row.grantId, approvalId: row.approvalId, actionHash: row.actionHash,
      watchKeyId: row.watchKeyId, decision: row.decision, decidedAtMs: row.decidedAt.getTime(), committed: false };
  }));
}
