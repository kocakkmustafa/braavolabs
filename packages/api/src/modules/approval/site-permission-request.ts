// BRA-474 ONY-06 d. The question behind a site permission: the user's own
// computer asks for one, the user answers on that computer (decide route with
// the client proof) or on the paired phone (phone-permission.ts), and the
// computer claims the answer. Routes: site-permission-router.ts.
// The caller names only the site, the duration and where it wants to be asked.
// Every authority value is read here from server state, and the exact question
// is kept beside its approval, bound by the approval's action hash. Asking and
// claiming grant nothing by themselves: without a stamped decision of the same
// user claimPermission refuses.
// The question never decides over the run: a refusal or an expiry does not
// cancel it, an approval does not start it, an open one does not hold it
// (open-gate.ts).
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { Request } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { pairingAuthority } from "../../lib/device-credential-store";
import { logger } from "../../lib/logger";
import { roleCan } from "../../lib/rbac";
import { bindPairingRequest } from "../auth/pairing-sessions";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { executionAnchorPrefix } from "../run/anchor-run";
import { lockApproval } from "../run/lock";
import { buildApprovalStamp, canonicalize, computeActionHash } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { endQuestions, isPermissionQuestion } from "./open-gate";
import { applyPhonePermission, phonePermissionEnabled, requestPhonePermission } from "./phone-permission";
import {
  PERMISSION_QUESTION, claimPermission, currentPolicyRevision, observePermissionRole, permissionAction,
  permissionAuthority, permissionChoice, scopedPolicy,
} from "./scoped-policy";
import { approvalsWait, waitingColumns } from "./wait-switch";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

/** Time to answer and to claim the answer. */
export const QUESTION_TTL_MS = 10 * 60_000;
/** The phone's own grant lives at most 5 minutes, so its question does too. */
export const PHONE_QUESTION_TTL_MS = 5 * 60_000;
/** How long the permission itself lasts. "once" ends with its question. */
export const LASTS_MS = { task: 24 * 60 * 60_000, always: 30 * 24 * 60 * 60_000 };
/** The sites the phone app can show exactly as signed (mobile lib/sitePermission.ts). */
const PHONE_ORIGIN = /^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[1-9][0-9]{0,4})?$/;

const id = z.string().regex(/^[a-zA-Z0-9_:-]{1,200}$/);
export const permissionContext = z.strictObject({
  companyId: id, agentId: id, runId: id, planVersion: z.number().int().positive().max(2147483647),
});
export const permissionRequest = z.strictObject({
  context: permissionContext,
  origin: permissionAuthority.shape.origin,
  duration: z.enum(["once", "task", "always"]),
  surface: z.enum(["desktop", "cli", "phone"]),
  // Only for surface "phone": the live host and the one phone of this owner.
  phone: z.strictObject({
    relaySessionId: scopeSchema.shape.sessionId,
    host: z.enum(["desktop", "cli"]),
    deviceId: z.string().min(1).max(200),
    keyId: z.string().min(1).max(200),
    challengeHash: z.string().regex(/^[0-9a-f]{64}$/),
  }).optional(),
}).refine(b => (b.surface === "phone") === (b.phone !== undefined) && !(b.surface === "phone" && b.duration === "always"));

// anchorRunId: the run the phone's copy waits on, known before the phone is asked.
const question = z.object({ authority: permissionAuthority, choice: permissionChoice, anchorRunId: id.optional(), phoneApprovalId: id.optional() });

/** The stored question, "invalid" when the key is there but unreadable, null for every other approval. */
export function permissionQuestion(approval: { type: string; metadata: unknown }): z.infer<typeof question> | "invalid" | null {
  if (!isPermissionQuestion(approval)) return null;
  const parsed = question.safeParse((approval.metadata as Record<string, unknown>)[PERMISSION_QUESTION]);
  return parsed.success ? parsed.data : "invalid";
}

export type PermissionQuestion = z.infer<typeof question>;

/** `waits` (APPROVALS_WAIT): it stays open until the person answers; `expiresAt` is then only the end of this opening (site-question-open.ts). */
export interface AskedPermission {
  decisionId: string; actionHash: string; expiresAt: number; phoneApprovalId?: string; waits?: true; shown?: string;
}

/**
 * The authority a yes of this person would be given under now, and `shown`, one value for what the question means to them:
 * the site, the duration, their role and the agent as it is. The tenant's policy epoch is not in it: it moves with every
 * change of anybody. Null: this cannot be asked now. Lock order of every check: authority rows, then the tenant epoch.
 */
export async function authorityNow(tx: Tx, actor: Actor, context: z.infer<typeof permissionContext>, origin: string,
  duration: z.infer<typeof permissionChoice>["duration"]) {
  const { tenantId, userId } = actor;
  const { companyId, agentId } = context;
  const authorizationRevision = await observePermissionRole(tx, { ...actor, ...context });
  if (!authorizationRevision) return null;
  const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
  const agent = await tx.agent.findFirst({ where: { id: agentId, companyId, company: { tenantId } },
    select: { name: true, role: true, systemPrompt: true, autonomy: true, tools: true, model: true } });
  const member = await tx.companyMember.findFirst({ where: { tenantId, companyId, userId }, select: { id: true, role: true } });
  const policyRevision = await currentPolicyRevision(tx, tenantId);
  // Both decision routes ask for this role: never ask a person who cannot answer.
  if (!user || !agent || !member || !policyRevision || !roleCan(user.role, "approval:decide")) return null;
  const authority = permissionAuthority.parse({ ...actor, ...context, role: user.role, authorizationRevision, policyRevision,
    toolName: "browser.read", origin, baseline: "inherit", restriction: "inherit",
    // A supervised agent is asked about every single read.
    mode: agent.autonomy === "SUPERVISED" ? "ask" : "auto", costMicros: 0, thresholdMicros: 1 });
  if (scopedPolicy(authority) !== "eligible" && duration !== "once") return null;
  const plain: unknown = JSON.parse(JSON.stringify(["site-question.v1", context, origin, duration, user.role, member, agent]));
  return { authority, shown: createHash("sha256").update(canonicalize(plain)).digest("hex") };
}

/** The choice, the hash and the number of one opening, counted from now. */
export function openingOf(authority: PermissionQuestion["authority"], { duration, surface }: Pick<PermissionQuestion["choice"], "duration" | "surface">,
  now: Date, ttl: number) {
  const { tenantId, runId, origin } = authority;
  const choice = permissionChoice.parse({ duration, surface, expiresAt: now.getTime() + (duration === "once" ? ttl : LASTS_MS[duration]),
    actionHash: computeActionHash({ tenantId, runId, type: "browser.read", toolName: "browser.read", input: { origin }, amountUsd: null }) });
  return { choice, stamp: buildApprovalStamp(permissionAction(authority, choice), now, ttl) };
}

/** Null: refused, nothing is left open. */
export async function askSitePermission(req: Request, actor: Actor, input: z.infer<typeof permissionRequest>):
  Promise<AskedPermission | null> {
  const { context, origin, duration, surface, phone } = input;
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  let owner: Scope | undefined;
  if (phone) {
    if (!phonePermissionEnabled() || !transaction || !secret || !PHONE_ORIGIN.test(origin)) return null;
    const verified = new WeakMap<Request, Scope>();
    if (!await bindPairingRequest(verified, req, "owner", secret)) return null;
    owner = verified.get(req);
    if (!owner || owner.tenantId !== actor.tenantId || owner.userId !== actor.userId) return null;
  }
  const { tenantId, userId } = actor;
  const { runId, companyId, agentId } = context;
  // The separate waiting run the phone grant needs (never the executing run).
  const anchor = phone ? executionAnchorPrefix + randomUUID() : undefined;
  const asked = await tenantTx(async tx => {
    // Two questions of one person for one run come one after the other, so the later one sees the earlier.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('site-question'), hashtext(${`${tenantId}:${userId}:${runId}`}))`;
    const open = { tenantId, runId, type: "INPUT" as const, status: "PENDING" as const,
      metadata: { path: [PERMISSION_QUESTION, "authority", "userId"], equals: userId } };
    // The open question before the run, as in stop and claim. Changes nothing yet.
    await tx.approval.updateMany({ where: open, data: { tenantId } });
    const allowed = await authorityNow(tx, actor, context, origin, duration);
    if (!allowed) return null;
    const { authority, shown } = allowed;
    const now = await grantClockIn(tx);
    // One open question per person and run: a new one replaces it, so a client that
    // was restarted and lost its question can ask again.
    const replaced = await tx.approval.findMany({ where: open, select: { id: true, type: true, metadata: true } });
    for (const old of replaced) {
      const closed = await tx.approval.updateMany({ where: { id: old.id, tenantId, runId, status: "PENDING" },
        data: { status: "REJECTED", decidedAt: now } });
      if (closed.count === 1) await logClosed(tx, actor, userId, old.id, runId, "system:replaced");
    }
    const ttl = phone ? PHONE_QUESTION_TTL_MS : QUESTION_TTL_MS;
    const { choice, stamp } = openingOf(authority, { duration, surface }, now, ttl);
    const waits = waitingColumns();
    const row = await tx.approval.create({ data: { ...stamp, ...waits, runId, type: "INPUT", status: "PENDING",
      description: "Site permission", createdAt: now,
      metadata: { toolName: "browser.read", [PERMISSION_QUESTION]: { authority, choice, ...(anchor ? { anchorRunId: anchor } : {}) } } },
    select: { id: true, createdAt: true } });
    const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { pipelineId: true } });
    await tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: userId, action: "site_permission.request",
      // Not "approval": the site is this person's matter, the team's activity list does not show it.
      resource: "scoped_permission", resourceId: row.id, details: { runId, origin, duration, surface } } });
    return run && { row, authority, choice, stamp, shown, waits: !!waits.openEnded, pipelineId: run.pipelineId, replaced };
  });
  if (!asked) return null;
  const { row, authority, choice, stamp, shown, waits, pipelineId, replaced } = asked;
  await endQuestions(tenantId, replaced);
  if (waits) sawAsker(row.id);
  const out: AskedPermission = { decisionId: row.id, actionHash: stamp.actionHash, expiresAt: stamp.expiresAt.getTime(),
    ...(waits ? { waits: true, shown } : {}) };
  if (!phone || !anchor) return out;

  let phoneApprovalId: string | null = null;
  try {
    await tenantTx(async tx => tx.run.create({ select: { id: true }, data: { id: anchor, tenantId, workspaceId: companyId, pipelineId,
      ownerUserId: userId, trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {},
      ...(waits ? { idempotencyKey: siteAnchorKey(row.id) } : {}),
      deadline: new Date((await grantClockIn(tx)).getTime() + PHONE_QUESTION_TTL_MS) } }));
    phoneApprovalId = await requestPhonePermission(transaction!, { owner: owner!, approvalId: row.id, authority, choice,
      phone: { deviceId: phone.deviceId, keyId: phone.keyId, challengeHash: phone.challengeHash },
      attest: async () => ({ runId: anchor, companyId, pipelineId, surface: phone.host,
        relaySessionId: phone.relaySessionId, localActionId: randomUUID() }) });
    if (phoneApprovalId) {
      // Kept so that a copy that was lost after the signature can be repeated at claim.
      // Replaced or stopped while it was being sent: withdrawn below. The phone may have allowed it already.
      const kept = await tenantTx(tx => tx.approval.updateMany({ where: { id: row.id, tenantId, runId,
        status: { in: ["PENDING", "APPROVED"] } }, data: { metadata: {
        toolName: "browser.read", [PERMISSION_QUESTION]: { authority, choice, anchorRunId: anchor, phoneApprovalId } } } }));
      if (kept.count === 1) return { ...out, phoneApprovalId };
    }
  } catch (err) {
    logger.warn({ approvalId: row.id, err: err instanceof Error ? err.name : "error" }, "phone site permission not sent");
    // Sent, but the link was not kept: the phone can still decide it.
    if (phoneApprovalId) return { ...out, phoneApprovalId };
  }
  // Nobody was asked: close the question again. It stays marked as a question, so it never counts as a refused gate.
  try {
    await tenantTx(async tx => {
      const closed = await tx.approval.updateMany({ where: { id: row.id, tenantId, runId, status: "PENDING" },
        data: { status: "REJECTED", decidedAt: await grantClockIn(tx), metadata: { toolName: "browser.read",
          closedBy: "system:not-sent", [PERMISSION_QUESTION]: { authority, choice, anchorRunId: anchor } } } });
      if (closed.count === 1) await logClosed(tx, actor, "system", row.id, runId, "system:not-sent");
    });
  } finally {
    await closeAnchor(actor, anchor);
  }
  return null;
}

/** A question closed without an answer. Like the question itself not shown in the team's activity list; no site in it. */
export const logClosed = (tx: Tx, { tenantId }: Actor, by: string, decisionId: string, runId: string, closedBy: string) =>
  tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: by, action: "site_permission.closed",
    resource: "scoped_permission", resourceId: decisionId, details: { runId, closedBy } } });

/** The one waiting run of a question on the phone (unique per tenant). Only a question that waits is asked there again. */
export const siteAnchorKey = (decisionId: string) => "phone-site:" + decisionId;

/**
 * APPROVALS_WAIT: why a question can never be answered with yes any more: its run is over or another plan runs in it, or the
 * workspace, the agent or the person is gone from it. Null: it can, now or when the run goes on. Reads only.
 */
export async function questionOver(tx: Tx, { authority: a }: PermissionQuestion): Promise<"run_over" | "workspace_gone" | "not_allowed" | null> {
  const { tenantId, userId, companyId, agentId, runId, planVersion } = a;
  const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { status: true, planVersion: true, completedAt: true } });
  if (!run || run.completedAt || ["CANCELLED", "COMPLETED", "FAILED"].includes(run.status) || run.planVersion !== planVersion) return "run_over";
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { status: true } });
  if (!company || company.status === "ARCHIVED") return "workspace_gone";
  const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
  const inside = await tx.companyMember.count({ where: { tenantId, companyId, userId } }) &&
    await tx.agent.count({ where: { id: agentId, companyId, company: { tenantId } } });
  return user && inside && roleCan(user.role, "approval:decide") ? null : "not_allowed";
}

/** Ends an open question without an answer, with the reason, in the caller's transaction. Its run on the phone: `endQuestions` after the commit. */
export async function closeQuestion(tx: Tx, actor: Actor, decisionId: string, runId: string, by: string, closedBy: string, gone?: string): Promise<boolean> {
  const { tenantId } = actor;
  const row = await tx.approval.findFirst({ where: { id: decisionId, tenantId, runId, status: "PENDING" }, select: { metadata: true } });
  if (!row) return false;
  const { count } = await tx.approval.updateMany({ where: { id: decisionId, tenantId, runId, status: "PENDING" },
    data: { status: "REJECTED", decidedAt: await grantClockIn(tx),
      metadata: { ...row.metadata as Prisma.InputJsonObject, closedBy, ...(gone ? { gone } : {}) } } });
  if (count !== 1) return false;
  await logClosed(tx, actor, by, decisionId, runId, closedBy);
  return true;
}

/** Whether the computer that asked still waits for the answer: it asks for it again and again. Kept for a minute, nowhere else. */
const heardKey = (decisionId: string) => "site-question:heard:" + decisionId;
const HEARD_S = 60;
export async function askerListens(decisionId: string): Promise<boolean> {
  const { redis } = await import("../../lib/redis");
  return await redis.get(heardKey(decisionId)).catch(() => null) !== null;
}
async function heardAsker(decisionId: string) {
  const { redis } = await import("../../lib/redis");
  await redis.set(heardKey(decisionId), "1", "EX", HEARD_S).catch(() => undefined);
}

/**
 * APPROVALS_WAIT: when the computer that asked was last there. A run can live for months, so its end alone does not take away the
 * question of a computer that never comes back. Kept in Redis only, longer than the time that counts.
 */
const askerKey = (decisionId: string) => "site-question:asker:" + decisionId;
export const ASKER_AWAY_MS = 7 * 24 * 60 * 60_000;
const ASKER_KEPT_S = 30 * 24 * 60 * 60;
const ANSWER_MS = 2_000;
/** Never waits and never throws: a Redis that is away holds up neither the question nor its answer. */
export function sawAsker(decisionId: string): void {
  void import("../../lib/redis").then(({ redis }) => redis.set(askerKey(decisionId), String(Date.now()), "EX", ASKER_KEPT_S)).catch(() => undefined);
}
/** Not heard for the whole time. A mark that is missing (an older question, a Redis that was emptied) starts the time now; unreadable: no. */
export async function askerLeft(decisionId: string): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ANSWER_MS); });
  const read = (async () => {
    const { redis } = await import("../../lib/redis");
    const seen = await redis.get(askerKey(decisionId));
    if (seen === null) await redis.set(askerKey(decisionId), String(Date.now()), "EX", ASKER_KEPT_S, "NX");
    return seen;
  })().catch(() => undefined);
  try {
    const seen = await Promise.race([read, late]);
    return typeof seen === "string" && Date.now() - Number(seen) >= ASKER_AWAY_MS;
  } finally { clearTimeout(timer); }
}

async function closeAnchor(actor: Actor, runId: string) {
  const { closeGrantAnchor } = await import("../run/execution-grant-request");
  await closeGrantAnchor(actor, runId);
}

/**
 * The question is over (answered elsewhere, stopped, replaced or lapsed): close the
 * run its phone grant waits on. The phone cannot sign it any more, and the pipeline's
 * scheduled ticks are not held by it. When nobody is left to end the question, the
 * run is closed at its deadline (closeLapsedAnchors). Never throws.
 */
export async function withdrawPhoneQuestion({ authority: { tenantId, userId }, anchorRunId }: z.infer<typeof question>) {
  if (anchorRunId) await closeAnchor({ tenantId, userId }, anchorRunId);
}

/**
 * The phone's signed verdict onto its question, then its anchor run is closed.
 * Called right after the signature and again at claim when that copy was lost.
 */
export async function copyPhoneVerdict(actor: Actor, phoneApprovalId: string, input: unknown) {
  const { tenantId } = actor;
  const verdict = await tenantTx(tx => applyPhonePermission(tx, phoneApprovalId, input));
  // Without a verdict too: signed after the question was over, nothing is left to do.
  const signed = await tenantTx(tx => tx.approval.findFirst({ where: { id: phoneApprovalId, tenantId },
    select: { runId: true, status: true } }));
  if (signed && signed.status !== "PENDING") await closeAnchor(actor, signed.runId);
  return verdict;
}

export type ClaimStatus = "pending" | "claimed" | "refused" | "used";
/**
 * Of a question that waits (APPROVALS_WAIT): `over`: nobody refused it, it was closed because it cannot be answered any more.
 * `granted`: what the yes was given for, since its hash and end are those of the last opening.
 */
export interface Claimed {
  status: ClaimStatus; over?: true;
  granted?: { actionHash: string; expiresAt: number; principal: Record<string, string | number> };
}

/**
 * Turns the caller's own answered question into its permission, once. "claimed"
 * is said to one call only: for "once" it is the permission for one read.
 */
export async function claimSitePermission(actor: Actor, decisionId: string): Promise<Claimed> {
  const { tenantId, userId } = actor;
  const read = (tx: Tx) => tx.approval.findFirst({ where: { id: decisionId, tenantId, run: { tenantId } },
    select: { id: true, type: true, metadata: true, status: true, expiresAt: true, consumedAt: true, openEnded: true } });
  const first = await tenantTx(async tx => ({ row: await read(tx), now: await grantClockIn(tx) }));
  const asked = first.row && permissionQuestion(first.row);
  if (!first.row || !asked || asked === "invalid" || asked.authority.userId !== userId) return { status: "refused" };
  const { phoneApprovalId } = asked;
  let latest = asked;
  if (first.row.status === "PENDING") {
    const { authority, choice } = asked;
    if (first.row.openEnded) sawAsker(decisionId);
    if (first.row.openEnded && choice.surface === "phone") await heardAsker(decisionId);
    if (phoneApprovalId) await copyPhoneVerdict(actor, phoneApprovalId, { op: "allow-site", approvalId: decisionId, authority, choice });
  }
  const claimed = await tenantTx(async (tx): Promise<Claimed> => {
    // The approval before the run, as in every other writer. Changes nothing.
    await tx.approval.updateMany({ where: { id: decisionId, tenantId, status: "APPROVED", consumedAt: null }, data: { tenantId } });
    const row = await read(tx);
    if (!row) return { status: "refused" };
    // Read again: a question that waits is written anew by each opening.
    const stored = permissionQuestion(row);
    if (!stored || stored === "invalid") return { status: "refused" };
    latest = stored;
    const { authority, choice } = stored;
    const waits = row.openEnded && approvalsWait();
    if (row.status === "PENDING" && waits) {
      if (!await questionOver(tx, stored)) return { status: "pending" };
      // Its run is over: said to who asked and closed with it, not left behind.
      await lockApproval(tx, decisionId, tenantId);
      const why = await questionOver(tx, stored);
      return why && await closeQuestion(tx, actor, decisionId, authority.runId, "system", "system:gone", why)
        ? { status: "refused", over: true } : { status: "pending" };
    }
    if (!row.expiresAt) return { status: "refused" };
    if (row.status === "PENDING") return { status: row.expiresAt > await grantClockIn(tx) ? "pending" : "refused" };
    if (row.status !== "APPROVED") return { status: "refused", ...(closedWithoutAnswer(row.metadata) ? { over: true } : {}) };
    if (row.consumedAt) return { status: "used" };
    if (!await claimPermission(tx, authority, choice, decisionId)) {
      // Answered, but the run waits at another gate or is paused: take it when the run goes on.
      const parked = row.expiresAt > await grantClockIn(tx) && await tx.run.findFirst({ where: { id: authority.runId, tenantId,
        status: { in: ["WAITING_APPROVAL", "PAUSED"] } }, select: { id: true } });
      // Allowed, but its minutes ended before the run went on: nobody refused it, it is asked again.
      return parked ? { status: "pending" } : { status: "refused", ...(waits ? { over: true } : {}) };
    }
    await tx.activityLog.create({ select: { id: true }, data: { tenantId, actor: userId, action: "site_permission.claim",
      resource: "scoped_permission", resourceId: decisionId,
      details: { runId: authority.runId, origin: authority.origin, duration: choice.duration, surface: choice.surface } } });
    const { tenantId: t, userId: u, companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision } = authority;
    return { status: "claimed", ...(waits && row.expiresAt ? { granted: { actionHash: computeActionHash(permissionAction(authority, choice)),
      expiresAt: row.expiresAt.getTime(),
      principal: { tenantId: t, userId: u, companyId, agentId, runId, planVersion, role, authorizationRevision, policyRevision } } } : {}) };
  });
  if (claimed.status === "refused") await withdrawPhoneQuestion(latest);
  return claimed;
}

/** Closed by the server because its matter was gone, not refused by a person. */
const closedWithoutAnswer = (metadata: unknown) =>
  !!metadata && typeof metadata === "object" && (metadata as Record<string, unknown>).closedBy === "system:gone";
