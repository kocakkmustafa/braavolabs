/**
 * OTO-02, switch APPROVALS_WAIT (default OFF): a site question waits until the person answers. It holds nothing meanwhile.
 *
 * The choice, the hash and the number are made when the question is OPENED, on the computer that asked (openSiteQuestion) or on the
 * phone (askPhoneSite), from the authority of that moment. A signature is over exactly that hash, so a yes never counts for an
 * earlier or a later opening; its minutes are those of the signature, and an opening that ran out is opened again. "once" ends with
 * its opening; "task" and "always" count from it. The question ends with its run, when the computer takes it back, or when that
 * computer was away for a week (askerLeft): a yes would reach nobody.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { pairingAuthority } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "../device-pairing/contract";
import { takePairingHandle } from "../device-pairing/handle";
import { executionAnchorPrefix } from "../run/anchor-run";
import { closeExpiredAnchors, closeGrantAnchor } from "../run/execution-grant-request";
import { lockApproval } from "../run/lock";
import { grantClockIn } from "./grant-clock";
import { endQuestions, PERMISSION_QUESTION } from "./open-gate";
import { liveHost } from "./phone-control";
import { phonePermissionEnabled, requestPhonePermission } from "./phone-permission";
import {
  askerLeft, askerListens, authorityNow, closeQuestion, openingOf, permissionQuestion, PHONE_QUESTION_TTL_MS, questionOver, QUESTION_TTL_MS,
  sawAsker, siteAnchorKey, type PermissionQuestion,
} from "./site-permission-request";
import { approvalsWait } from "./wait-switch";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
/** What the computer still has after a signature in the last second of the phone's five minutes: to take the answer and read once. */
const AFTER_SIGNATURE_MS = 60_000;

/** `later`: the run waits for something else now, the question stays. `over`: it cannot be answered any more and is closed. */
export type Opened = { state: "open"; origin: string; duration: "once" | "task" | "always"; actionHash: string; expiresAt: number; shown: string }
  | { state: "later" } | { state: "over" };

async function mine(tx: Tx, { tenantId, userId }: Actor, decisionId: string) {
  const row = await tx.approval.findFirst({ where: { id: decisionId, tenantId, status: "PENDING", openEnded: true, run: { tenantId } },
    select: { id: true, runId: true, type: true, metadata: true, run: { select: { pipelineId: true, status: true } } } });
  const asked = row && permissionQuestion(row);
  return row && asked && asked !== "invalid" && asked.authority.userId === userId && asked.authority.tenantId === tenantId ? { row, asked } : null;
}

/** Writes the question anew from what is true now. Hold the lock of its row. */
async function renew(tx: Tx, actor: Actor, decisionId: string, asked: PermissionQuestion, ttl: number, anchorRunId?: string) {
  const { companyId, agentId, runId, planVersion, origin } = asked.authority;
  const now = await authorityNow(tx, actor, { companyId, agentId, runId, planVersion }, origin, asked.choice.duration);
  if (!now) return null;
  const { choice, stamp } = openingOf(now.authority, asked.choice, await grantClockIn(tx), ttl);
  const { count } = await tx.approval.updateMany({ where: { id: decisionId, tenantId: actor.tenantId, runId, status: "PENDING", openEnded: true },
    data: { ...stamp, metadata: { toolName: "browser.read",
      [PERMISSION_QUESTION]: { authority: now.authority, choice, ...(anchorRunId ? { anchorRunId } : {}) } } } });
  return count === 1 ? { authority: now.authority, choice, stamp, shown: now.shown } : null;
}

/** Opens the caller's own question on the computer that asked. Decides nothing. Null: not theirs, not open, or not for a computer. */
export async function openSiteQuestion(actor: Actor, decisionId: string): Promise<Opened | null> {
  if (!approvalsWait()) return null;
  return tenantTx(async (tx): Promise<Opened | null> => {
    await lockApproval(tx, decisionId, actor.tenantId);
    const found = await mine(tx, actor, decisionId);
    if (!found || found.asked.choice.surface === "phone") return null;
    sawAsker(decisionId);
    const { asked } = found;
    const next = await renew(tx, actor, decisionId, asked, QUESTION_TTL_MS);
    if (next) {
      const { origin } = next.authority;
      return { state: "open", origin, duration: next.choice.duration, actionHash: next.stamp.actionHash, expiresAt: next.stamp.expiresAt.getTime(), shown: next.shown };
    }
    const gone = await questionOver(tx, asked) ?? (await parked(tx, asked) ? null : "not_allowed");
    if (!gone) return { state: "later" };
    await closeQuestion(tx, actor, decisionId, asked.authority.runId, "system", "system:gone", gone);
    return { state: "over" };
  });
}

/** The run is not at work now but may go on, or its workspace is paused: nothing was refused for good. */
async function parked(tx: Tx, { authority: { tenantId, runId, companyId } }: PermissionQuestion): Promise<boolean> {
  const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { status: true, state: true } });
  const company = await tx.company.findFirst({ where: { id: companyId, tenantId }, select: { status: true } });
  return !!run && (run.status !== "RUNNING" || (run.state !== null && run.state !== "RUNNING") || company?.status !== "ACTIVE");
}

/** The computer that asked takes its question back (cancelled there, or the program ends). False: it was not open any more. */
export async function withdrawSiteQuestion(actor: Actor, decisionId: string): Promise<boolean> {
  if (!approvalsWait()) return false;
  const closed = await tenantTx(async tx => {
    await lockApproval(tx, decisionId, actor.tenantId);
    const found = await mine(tx, actor, decisionId);
    return found && await closeQuestion(tx, actor, decisionId, found.row.runId, actor.userId, "system:withdrawn") ? found.row : null;
  });
  if (closed) await endQuestions(actor.tenantId, [closed]);
  return !!closed;
}

/** The hourly look at a question of a run that still lives: closed once the computer that asked was away for a week. */
export async function closeLeftQuestion(tenantId: string, decisionId: string): Promise<boolean> {
  return await closeGoneQuestion(tenantId, decisionId) || (await askerLeft(decisionId) && await closeGoneQuestion(tenantId, decisionId, "asker_gone"));
}

/** The hourly look (gone-sweep.ts): a question whose run is over and whose computer went away before it could be told. */
export async function closeGoneQuestion(tenantId: string, decisionId: string, left?: "asker_gone"): Promise<boolean> {
  const closed = await tenantTx(async tx => {
    await lockApproval(tx, decisionId, tenantId);
    const row = await tx.approval.findFirst({ where: { id: decisionId, tenantId, status: "PENDING" }, select: { runId: true, type: true, metadata: true } });
    const asked = row && permissionQuestion(row);
    if (!row || !asked || asked === "invalid") return null;
    const gone = await questionOver(tx, asked) ?? left;
    return gone && await closeQuestion(tx, { tenantId, userId: asked.authority.userId }, decisionId, row.runId, "system", "system:gone", gone) ? row : null;
  });
  if (closed) await endQuestions(tenantId, [closed]);
  return !!closed;
}

/**
 * The phone opens a question that waits for it: the id of its own grant, or null for every refusal (nothing is left open then).
 * Asked again while the first one can still be signed, it gets the same id. Only while the computer still waits for the answer, so
 * that a yes reaches somebody. No push: the phone that asked is in hand.
 */
export async function askPhoneSite(req: Request): Promise<string | null> {
  const secret = takePairingHandle(req);
  const transaction = pairingAuthority();
  const decisionId = String(req.params.id);
  if (!approvalsWait() || !phonePermissionEnabled() || !transaction || !secret || !req.auth || currentTenantId() !== req.auth.tenantId ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(decisionId) || !req.is("application/json") || !z.strictObject({}).safeParse(req.body).success) return null;
  const verified = new WeakMap<Request, Scope>();
  if (!await bindPairingRequest(verified, req, "phone", secret)) return null;
  const phone = verified.get(req);
  if (!phone || phone.userId !== req.auth.userId || phone.tenantId !== req.auth.tenantId) return null;
  const actor = { tenantId: phone.tenantId, userId: phone.userId };
  const { tenantId, userId } = actor;

  const found = await tenantTx(tx => mine(tx, actor, decisionId));
  if (!found || found.asked.choice.surface !== "phone") return null;
  // Its run is over: closed here, so it does not stand in the list as something to answer.
  if (await closeGoneQuestion(tenantId, decisionId) || !await askerListens(decisionId)) return null;
  // A grant that can still be signed is for the hash the question has now: nothing is written anew beside it.
  const live = async () => transaction(async tx => tx.pairedApproval.findFirst({
    where: { tenantId, recipientUserId: userId, localTaskId: decisionId, revokedAt: null, claimedAt: { not: null },
      expiresAt: { gt: await grantClockIn(tx) }, approval: { tenantId, status: "PENDING" } },
    select: { approvalId: true, phoneSessionId: true }, orderBy: { expiresAt: "desc" } }));
  const ours = (row: Awaited<ReturnType<typeof live>>) => row && row.phoneSessionId === phone.sessionId ? row.approvalId : null;
  const same = await live();
  if (same) return ours(same);
  const keys = await transaction(async tx => tx.deviceCredential.findMany({ where: { ...actor, phoneSession: phone.sessionId, revokedAt: null,
    enrolledAt: { lte: await grantClockIn(tx) }, delegationId: { not: null } },
  select: { sessionId: true, deviceId: true, keyId: true, challengeHash: true }, take: 2 }));
  const host = await liveHost(actor);
  if (keys.length !== 1 || !host) return null;
  const { sessionId, ...key } = keys[0];

  const anchor = executionAnchorPrefix + randomUUID();
  await closeExpiredAnchors(actor);
  const { companyId } = found.asked.authority;
  const { pipelineId } = found.row.run;
  let opened: Awaited<ReturnType<typeof renew>>;
  try {
    opened = await tenantTx(async tx => {
      await lockApproval(tx, decisionId, tenantId);
      const again = await mine(tx, actor, decisionId);
      if (!again) return null;
      const next = await renew(tx, actor, decisionId, again.asked, PHONE_QUESTION_TTL_MS + AFTER_SIGNATURE_MS, anchor);
      if (!next) return null;
      const now = await grantClockIn(tx);
      // What is left of an earlier asking lets go of the question. One that still waits keeps its key: then this one gives way (P2002).
      await tx.run.updateMany({ where: { tenantId, idempotencyKey: siteAnchorKey(decisionId), id: { startsWith: executionAnchorPrefix },
        status: { not: "WAITING_APPROVAL" } }, data: { idempotencyKey: null } });
      await tx.run.create({ select: { id: true }, data: { id: anchor, tenantId, workspaceId: companyId, pipelineId, ownerUserId: userId,
        trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {}, idempotencyKey: siteAnchorKey(decisionId),
        deadline: new Date(now.getTime() + PHONE_QUESTION_TTL_MS) } });
      return next;
    });
  } catch (err) {
    // Opened twice at the same moment: the other one goes first.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return ours(await live());
    throw err;
  }
  if (!opened) return null;
  const { authority, choice } = opened;
  const granted = await requestPhonePermission(transaction, { owner: { ...actor, sessionId }, approvalId: decisionId, authority, choice, phone: key,
    attest: async () => ({ runId: anchor, companyId, pipelineId, ...host, localActionId: randomUUID() }) }, { quiet: true });
  if (!granted) {
    await closeGrantAnchor(actor, anchor, true);
    return null;
  }
  // Kept, so that a copy that was lost after the signature is repeated when the computer asks for the answer.
  await tenantTx(tx => tx.approval.updateMany({ where: { id: decisionId, tenantId, runId: authority.runId, actionHash: opened!.stamp.actionHash,
    status: { in: ["PENDING", "APPROVED"] } }, data: { metadata: { toolName: "browser.read",
    [PERMISSION_QUESTION]: { authority, choice, anchorRunId: anchor, phoneApprovalId: granted } } } }));
  return granted;
}
