import { createHash, timingSafeEqual } from "node:crypto";
import { signedApproval } from "@braavo/core";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { roleCan, type AppRole } from "../../lib/rbac";
import { getTool, isMoneyTouching, type ToolDefinition, type ToolMeta } from "../agent/registry";
import { isDeployMergeTool } from "../../lib/outbound-gates";
import { canonicalize } from "./exact-action";
import { grantClockIn } from "./grant-clock";

// EKP-09: a guest (someone without an account) may answer one approval card
// only when the card is a low-risk tool action, inside a short window, once.
// A grant exists only when an approver of that company signs it with their own
// enrolled phone key (the EKP-08 signing condition, AJS-08 ES256 contract).
// Private evidence only: no route, no approval status change and no execution
// authority. The guest answer is recorded on the card for a later decide path.
// Flag GUEST_APPROVAL (OFF): every call refuses while it is off.
// A refusal throws GuestApprovalUnavailable; after a database error the
// surrounding transaction is aborted, so callers must not keep using it.
// Today the executor opens no card for a low-risk tool (autonomy pauses only on
// medium/high risk or money), so no live card qualifies yet: closed by design.
type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
type Lookup = (name: string) => { meta?: ToolMeta; unavailableReason?: string } | undefined;

export const GUEST_WINDOW_MAX_MS = 15 * 60_000;
const DOMAIN = "guest-approval.v1\n";
// Same implicit ceiling as the decide path and the expiry cron.
const CARD_MAX_AGE_MS = 24 * 60 * 60_000;

export function isGuestApprovalEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.GUEST_APPROVAL === "true";
}

export class GuestApprovalUnavailable extends Error {
  constructor() { super("Guest approval unavailable"); }
}
function deny(): never { throw new GuestApprovalUnavailable(); }

/** Hash the guest token the issuer's phone made. The server never sees the token before redemption. */
export function guestTokenHash(token: string): string {
  return createHash("sha256").update(DOMAIN).update(token).digest("hex");
}

type Card = { id: string; runId: string; type: string; description: string; amountUsd: unknown; metadata: unknown };

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

const defaultLookup: Lookup = name => getTool(name) as Pick<ToolDefinition, "meta" | "unavailableReason"> | undefined;

/**
 * Low risk only, decided from the tool registry, never from card metadata.
 * Money, paid provider calls, cost estimates, external control, always-gated
 * tools, questions, MCP tools, hierarchical delegations and paired phone
 * deliveries are never eligible. Unknown shapes fail closed.
 */
export function guestEligible(card: Card & { paired: boolean }, lookup: Lookup = defaultLookup): boolean {
  if (card.type !== "SPEND" || card.paired || card.id.startsWith("p16_")) return false;
  if (card.amountUsd !== null && card.amountUsd !== undefined && Number(card.amountUsd) !== 0) return false;
  const meta = record(card.metadata);
  if (!meta || typeof meta.toolName !== "string" || meta.toolName.startsWith("mcp_")) return false;
  if ("mcpAskScope" in meta || "runStepId" in meta || meta.moneyTouching === true || meta.reversible === false) return false;
  // The executor raises deploy/merge names to high risk at call time: the card's
  // own stamp must agree and the name classifier applies here too.
  if (meta.riskLevel !== "low" || isDeployMergeTool(meta.toolName)) return false;
  if (guestState(meta.guestApproval) === "invalid") return false;
  const tool = lookup(meta.toolName);
  const m = tool?.meta;
  if (!tool || !m || tool.unavailableReason) return false;
  return m.riskLevel === "low" && !m.requiresApproval && !isMoneyTouching(m) && !m.paidExternalCall &&
    !m.estimateCostUsd && !m.externalControl && !m.alwaysRequiresApproval && !m.interrupt;
}

/** Binds the exact card the issuer saw and the guest token hash. */
export function guestScopeHash(card: Card, tokenHash: string): string {
  const meta = record(card.metadata) ?? {};
  return createHash("sha256").update(DOMAIN).update(canonicalize({
    approvalId: card.id, runId: card.runId, type: card.type, description: card.description,
    toolName: meta.toolName ?? null, input: meta.input ?? null, tokenHash,
  })).digest("hex");
}

type Key = { deviceId: string; keyId: string; sessionId: string };
/** Domain-separated from paired spend approvals and ordered-review decisions. */
export function guestSigningFields(s: { tenantId: string; userId: string; runId: string; approvalId: string;
  scopeHash: string; tokenHash: string; expiresAtMs: number }, key: Key): signedApproval.Decision {
  return {
    tenantId: s.tenantId, userId: s.userId, deviceId: key.deviceId, keyId: key.keyId, sessionId: key.sessionId,
    runId: s.runId, approvalId: "guest-approval:" + s.approvalId, actionId: "guest-issue",
    actionHash: "v1:" + s.scopeHash, nonce: s.tokenHash.slice(0, 32), expiresAtMs: s.expiresAtMs, decision: "APPROVED",
  };
}

const grant = z.strictObject({
  v: z.literal(1), tokenHash: z.string().regex(/^[a-f0-9]{64}$/), scopeHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAt: z.string().datetime(), issuedAt: z.string().datetime(), issuerId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(200), keyId: z.string().min(1).max(200),
  consumedAt: z.string().datetime().optional(), decision: z.enum(["APPROVED", "REJECTED"]).optional(),
});
type Grant = z.infer<typeof grant>;
function guestState(value: unknown): "none" | "live" | "used" | "invalid" {
  if (value === undefined) return "none";
  const parsed = grant.safeParse(value);
  if (!parsed.success || (parsed.data.consumedAt === undefined) !== (parsed.data.decision === undefined)) return "invalid";
  return parsed.data.consumedAt ? "used" : "live";
}

// The issuer's one live enrolled key, with both of their pairing sessions live
// and the APPROVE-claimed intent, as in EKP-08. The restricted runtime role
// cannot read pairing tables, so this fails closed there until the definer
// lookup (lock_ordered_review_signer) is wired with its allowlist entry.
async function liveKey(tx: Tx, account: Actor, deviceId: string, keyId: string, now: Date) {
  try {
    const keys = await tx.deviceCredential.findMany({
      where: { ...account, deviceId, keyId, revokedAt: null, enrolledAt: { lte: now } },
      select: { publicKey: true, sessionId: true, phoneSession: true, delegationId: true, challengeHash: true,
        deviceId: true, keyId: true },
      take: 2,
    });
    if (keys.length !== 1) return null;
    const key = keys[0];
    if (!key.delegationId || key.sessionId === key.phoneSession) return null;
    const sessions = await tx.pairingSession.count({ where: {
      ...account, revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now },
      OR: [{ id: key.sessionId, side: "owner" }, { id: key.phoneSession, side: "phone" }],
    } });
    if (sessions !== 2) return null;
    const intent = await tx.pairingIntent.findFirst({
      where: { ...account, id: key.delegationId, sessionId: key.sessionId, phoneSession: key.phoneSession,
        publicKey: key.publicKey, deviceId: key.deviceId, keyId: key.keyId, challengeHash: key.challengeHash,
        decision: "APPROVE", claimedAt: { lte: now } },
      select: { id: true },
    });
    return intent ? key : null;
  } catch {
    return deny();
  }
}

// Pending card on a run waiting for approval, in the caller's tenant.
async function loadCard(tx: Tx, tenantId: string, approvalId: string, now: Date) {
  const card = await tx.approval.findFirst({
    where: { id: approvalId, tenantId, status: "PENDING", OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
    select: { id: true, runId: true, type: true, description: true, amountUsd: true, metadata: true, expiresAt: true,
      createdAt: true },
  });
  if (!card || card.createdAt.getTime() + CARD_MAX_AGE_MS <= now.getTime()) deny();
  const run = await tx.run.findFirst({
    where: { id: card.runId, tenantId, status: "WAITING_APPROVAL", workspaceId: { not: null } },
    select: { workspaceId: true, deadline: true },
  });
  if (!run?.workspaceId || (run.deadline && run.deadline <= now)) deny();
  // Paired phone deliveries use p16_ ids; the runtime role cannot read
  // paired_approvals (aicos_pairing only), so the id is the signal.
  return { card: { ...card, paired: card.id.startsWith("p16_") }, run: { workspaceId: run.workspaceId, deadline: run.deadline } };
}

// The issuer must still be a verified approver and a member of the run's company.
async function approver(tx: Tx, tenantId: string, userId: string, companyId: string) {
  const user = await tx.user.findFirst({ where: { id: userId, tenantId, emailVerifiedAt: { not: null } },
    select: { role: true } });
  if (!user || !roleCan(user.role as AppRole, "approval:decide")) return false;
  return (await tx.companyMember.count({ where: { tenantId, companyId, userId } })) === 1;
}

const issueInput = z.strictObject({
  approvalId: z.string().min(1).max(128), tokenHash: z.string().regex(/^[a-f0-9]{64}$/),
  expiresAtMs: z.number().int().positive(), envelope: z.record(z.string(), z.unknown()),
});
const claimed = z.object({ payload: z.object({ deviceId: z.string().min(1).max(200), keyId: z.string().min(1).max(200) }) });

/**
 * Issue one guest grant for one pending low-risk card. The caller owns a
 * tenant transaction and authenticates the actor. Time is the database clock
 * unless a caller passes one (tests).
 */
export async function issueGuestApproval(tx: Tx, actor: Actor, raw: unknown, at?: Date,
  lookup: Lookup = defaultLookup) {
  if (!isGuestApprovalEnabled()) deny();
  const input = issueInput.safeParse(raw);
  const hint = claimed.safeParse(record(raw)?.envelope);
  if (!input.success || !hint.success) deny();
  const now = at ?? await grantClockIn(tx);
  const { approvalId, tokenHash, expiresAtMs, envelope } = input.data;
  const { tenantId, userId } = actor;
  const { card, run } = await loadCard(tx, tenantId, approvalId, now);
  const meta = record(card.metadata);
  if (!meta || !guestEligible(card, lookup) || guestState(meta.guestApproval) !== "none") deny();
  // Short window, never past the card's or the run's own expiry.
  const ceiling = Math.min(now.getTime() + GUEST_WINDOW_MAX_MS, card.expiresAt?.getTime() ?? Infinity,
    card.createdAt.getTime() + CARD_MAX_AGE_MS, run.deadline?.getTime() ?? Infinity);
  if (expiresAtMs <= now.getTime() || expiresAtMs > ceiling) deny();
  if (!(await approver(tx, tenantId, userId, run.workspaceId))) deny();
  const key = await liveKey(tx, actor, hint.data.payload.deviceId, hint.data.payload.keyId, now);
  if (!key) deny();
  const scopeHash = guestScopeHash(card, tokenHash);
  let verified: signedApproval.Decision | null = null;
  try {
    const publicKey = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(key.publicKey, "hex")),
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    verified = await signedApproval.verifySignature(envelope, guestSigningFields({ tenantId, userId, runId: card.runId,
      approvalId, scopeHash, tokenHash, expiresAtMs }, key), publicKey, now.getTime());
  } catch {
    verified = null;
  }
  if (!verified) deny();
  const issued: Grant = { v: 1, tokenHash, scopeHash, expiresAt: new Date(expiresAtMs).toISOString(),
    issuedAt: now.toISOString(), issuerId: userId, deviceId: key.deviceId, keyId: key.keyId };
  await swap(tx, tenantId, card, { ...meta, guestApproval: issued });
  await tx.activityLog.create({ data: { tenantId, actor: userId, resource: "approval", resourceId: approvalId,
    action: "approval.guest.issued", details: { runId: card.runId, expiresAt: issued.expiresAt,
      deviceId: key.deviceId, keyId: key.keyId } } });
  return { approvalId, expiresAt: issued.expiresAt };
}

const redeemInput = z.strictObject({
  approvalId: z.string().min(1).max(128), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  decision: z.enum(["APPROVED", "REJECTED"]),
});

/**
 * Record the guest's single answer. The tenant comes from the link, the token
 * is the only credential. Eligibility, the card content, the issuer's role and
 * live key are all rechecked; the answer is claimed by compare-and-set.
 */
export async function redeemGuestApproval(tx: Tx, tenantId: string, raw: unknown, at?: Date,
  lookup: Lookup = defaultLookup) {
  if (!isGuestApprovalEnabled()) deny();
  const input = redeemInput.safeParse(raw);
  if (!input.success) deny();
  const now = at ?? await grantClockIn(tx);
  const { approvalId, token, decision } = input.data;
  const { card, run } = await loadCard(tx, tenantId, approvalId, now);
  const meta = record(card.metadata);
  if (!meta || guestState(meta.guestApproval) !== "live" || !guestEligible(card, lookup)) deny();
  const issued = grant.parse(meta.guestApproval);
  const presented = Buffer.from(guestTokenHash(token), "hex");
  if (!timingSafeEqual(presented, Buffer.from(issued.tokenHash, "hex"))) deny();
  if (new Date(issued.expiresAt) <= now || guestScopeHash(card, issued.tokenHash) !== issued.scopeHash) deny();
  if (!(await approver(tx, tenantId, issued.issuerId, run.workspaceId))) deny();
  const key = await liveKey(tx, { tenantId, userId: issued.issuerId }, issued.deviceId, issued.keyId, now);
  if (!key) deny();
  const used: Grant = { ...issued, consumedAt: now.toISOString(), decision };
  await swap(tx, tenantId, card, { ...meta, guestApproval: used });
  await tx.activityLog.create({ data: { tenantId, actor: "guest", resource: "approval", resourceId: approvalId,
    action: "approval.guest." + decision, details: { runId: card.runId, issuerId: issued.issuerId } } });
  return { approvalId, decision };
}

// Compare-and-set on the whole metadata of a still pending card: a concurrent
// issue or redemption changes it, so only one writer ever succeeds.
async function swap(tx: Tx, tenantId: string, card: { id: string; metadata: unknown }, next: Record<string, unknown>) {
  const result = await tx.approval.updateMany({
    where: { id: card.id, tenantId, status: "PENDING", metadata: { equals: card.metadata as Prisma.InputJsonValue } },
    data: { metadata: next as Prisma.InputJsonValue },
  });
  if (result.count !== 1) deny();
}
