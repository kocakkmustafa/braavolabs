/**
 * OTO-03: a person's own control of a connected automation (web and phone), with the checks an agent's request has.
 *
 * An action that needs a pinned approval (needsPinnedApproval) takes two requests of the same person:
 *   review   the server says what would happen and binds it: the person's role and membership, the exact
 *            configuration of the connection, the target, and for RETRY and STOP the execution in its state and
 *            the policy epoch of the tenant (n8n-authority.ts, targetIn);
 *   control  the same person sends that review back within five minutes. Everything is read again; any change
 *            refuses it. Then it is spent once and the request leaves.
 * Both are rows of the activity log. The id of the "sent" row is derived from the review, so the primary key makes the
 * use single. A RETRY starts work again, so an execution is repeated only once per connection, by whichever review or
 * run (person-retry.ts; a run that was deleted since is forgotten): a second attempt is possible only after the platform refused the first or was not reached.
 * Switch EXTERNAL_PERSON_CONTROL together with the authority switch of the platform (runAuthorityEnabled). OFF: these actions are not offered and answer 403, as before.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { roleCan, type AppRole } from "../../lib/rbac";
import { runEffectKey } from "../../lib/task-effects";
import { AppError } from "../../middleware/error";
import { grantClockIn } from "../approval/grant-clock";
import { needsPinnedApproval, runAuthorityEnabled, type ExternalActionType } from "./adapters/types";
import { capabilitiesFor, controlFailureOf, runControlAction } from "./control";
import { issuePermit } from "./control-permit";
import { configuration, controlledColumns, targetIn } from "./n8n-authority";
import { REVIEW_WINDOW_MS } from "./n8n-approval";
import { lockExecution, NOT_DONE, notDoneId, personRetried, SENT, sentId } from "./person-retry";
import { allowedTarget, controlBinding, makeScenario } from "./webhook";

export interface PersonActor { tenantId: string; userId: string; role: string }
interface Wanted { type: ExternalActionType; targetId: string }
type Confirmed = Wanted & { reviewId: string; reason?: string };
type Shown = { platform: string; enabled: boolean };

/** Rollout switch: the literal "true" only, read at call time. */
export const personControlEnabled = () => process.env.EXTERNAL_PERSON_CONTROL === "true";

/**
 * What this person can really do on this connection now: "direct" is one request, "review" the two above. An action
 * that is missing would be refused, so no button is drawn for it.
 */
export function personControls(conn: Shown, role: string): Partial<Record<ExternalActionType, "direct" | "review">> {
  if (!conn.enabled || !roleCan(role as AppRole, "integration:credentials-manage")) return {};
  const can = capabilitiesFor(conn.platform);
  const able: Array<[ExternalActionType, boolean | undefined]> = [
    ["TRIGGER", can.trigger], ["PAUSE", can.pauseResume], ["RESUME", can.pauseResume], ["RETRY", can.retryExecution], ["STOP", can.stopExecution],
  ];
  const controls: ReturnType<typeof personControls> = {};
  for (const [type, yes] of able) {
    if (!yes) continue;
    if (!needsPinnedApproval(conn.platform, type)) controls[type] = "direct";
    else if (personControlEnabled() && runAuthorityEnabled(conn.platform)) controls[type] = "review";
  }
  return controls;
}

/** Which of RETRY and STOP this person can use on one mirrored execution, by the rules of targetIn. */
export function executionActions(conn: Shown & { baseUrl: string }, role: string, run: { externalId: string; status: string; workflowId: string | null }) {
  const controls = personControls(conn, role);
  const known = conn.platform === "MAKE" ? !!run.workflowId && run.workflowId === makeScenario(conn.baseUrl) : !!run.workflowId;
  const target = /^[a-zA-Z0-9_-]{1,128}$/.test(run.externalId);
  return (["RETRY", "STOP"] as const).filter(type => controls[type] === "review" && target &&
    (type === "RETRY" ? run.status === "FAILED" && known : run.status === "RUNNING" && (known || conn.platform === "N8N")));
}

const refused = (message: string, code = "CONTROL_REFUSED") => new AppError(409, message, undefined, code);
const alreadySent = () => refused("This was already sent once. Check the platform", "CONTROL_ALREADY_SENT");

/** The person's authority over exactly this action now, or null. */
async function authorityOf(tx: Prisma.TransactionClient, actor: PersonActor, connectionId: string, { type, targetId }: Wanted) {
  const { tenantId, userId } = actor;
  const user = await tx.user.findFirst({ where: { id: userId, tenantId, role: { in: ["ADMIN", "OWNER"] } }, select: { role: true } });
  const conn = await tx.externalConnection.findFirst({ where: { id: connectionId, tenantId, enabled: true }, select: controlledColumns });
  if (!user || !conn || personControls(conn, user.role)[type] !== "review" || !allowedTarget(conn, type, targetId)) return null;
  // A connection of one company is only for its members, while that company is active; a tenant-wide one for every administrator.
  const member = conn.companyId ? await tx.companyMember.findFirst({
    where: { tenantId, companyId: conn.companyId, userId, company: { tenantId, status: "ACTIVE" } }, select: { id: true },
  }) : null;
  if (conn.companyId && !member) return null;
  const about = await targetIn(tx, conn, type, targetId);
  if (!about) return null;
  const revision = createHash("sha256").update(JSON.stringify([
    "person-control.v1", tenantId, userId, user.role, member?.id ?? null, ...configuration(conn), type, targetId, ...about,
  ])).digest("hex");
  return { conn, revision };
}

/** Of these executions the ones already repeated, or perhaps repeated: by a run of an agent or by a person. */
export async function alreadyRetried(tx: Pick<Prisma.TransactionClient, "taskEffect" | "activityLog">, tenantId: string, connectionId: string, targetIds: string[]) {
  const keys = new Map(targetIds.map(targetId => [runEffectKey("external_control", { connectionId, action: "RETRY", targetId }), targetId]));
  const byRun = keys.size ? await tx.taskEffect.findMany({ where: { tenantId, effectKey: { in: [...keys.keys()] } }, select: { effectKey: true } }) : [];
  return new Set([...byRun.map(row => keys.get(row.effectKey)!), ...await personRetried(tx, tenantId, connectionId, targetIds)]);
}

/** First request: what would happen, bound to the present state. Nothing is sent to the platform. */
export async function reviewPersonControl(actor: PersonActor, connectionId: string, wanted: Wanted) {
  const { tenantId, userId } = actor;
  const { type, targetId } = wanted;
  return tenantTx(async tx => {
    const grant = await authorityOf(tx, actor, connectionId, wanted);
    if (!grant) throw refused("This is not possible now");
    if (type === "RETRY" && (await alreadyRetried(tx, tenantId, connectionId, [targetId])).size) throw alreadySent();
    const execution = type === "RETRY" || type === "STOP" ? await tx.externalRun.findFirst({
      where: { connectionId, externalId: targetId, connection: { tenantId } },
      select: { workflowName: true, status: true, startedAt: true },
    }) : null;
    const expiresAt = new Date((await grantClockIn(tx)).getTime() + REVIEW_WINDOW_MS);
    const reviewId = `xcr_${randomUUID()}`;
    await tx.activityLog.create({ data: {
      id: reviewId, tenantId, actor: userId, action: "external.control.review", resource: "external_connection", resourceId: connectionId,
      details: { type, targetId, revision: grant.revision, expiresAt: expiresAt.toISOString() },
    } });
    return {
      reviewId, type, targetId, expiresAt, platform: grant.conn.platform, label: grant.conn.label,
      execution, reasonRequired: type === "STOP",
    };
  }, { isolationLevel: "RepeatableRead" });
}

/**
 * Second request, directly before the platform is called (`beforeSend` of runControlAction). `conn` is the connection
 * whose credential and destination were checked. A refusal leaves nothing behind and nothing was sent.
 */
async function spendPersonControl(actor: PersonActor, conn: Parameters<typeof controlBinding>[0], wanted: Confirmed): Promise<object> {
  const { tenantId, userId } = actor;
  const { type, targetId, reviewId, reason } = wanted;
  await tenantTx(async tx => {
    const review = await tx.activityLog.findFirst({
      where: { id: reviewId, tenantId, actor: userId, action: "external.control.review", resource: "external_connection", resourceId: conn.id },
      select: { details: true },
    });
    const asked = review?.details as { type?: unknown; targetId?: unknown; revision?: unknown; expiresAt?: unknown } | undefined;
    if (!asked || asked.type !== type || asked.targetId !== targetId || typeof asked.expiresAt !== "string") throw refused("Control changed");
    if (type === "RETRY" && (!await lockExecution(tx, tenantId, conn.id, targetId) || (await alreadyRetried(tx, tenantId, conn.id, [targetId])).size)) {
      throw alreadySent();
    }
    const { count } = await tx.activityLog.createMany({ skipDuplicates: true, data: [{
      id: sentId(reviewId), tenantId, actor: userId, action: SENT, resource: "external_connection", resourceId: conn.id,
      details: { type, targetId, reviewId, ...(reason ? { reason } : {}) },
    }] });
    if (count !== 1) throw alreadySent();
    const grant = await authorityOf(tx, actor, conn.id, wanted);
    if (!grant || grant.revision !== asked.revision || controlBinding(grant.conn) !== controlBinding(conn)) throw refused("Control changed");
    // Last, on the clock of the database: a lock above may have waited for another transaction.
    if (!(new Date(asked.expiresAt) > await grantClockIn(tx))) throw refused("The confirmation expired", "CONTROL_EXPIRED");
  });
  return issuePermit(conn, { userId, action: type, targetId });
}

/** Sends one confirmed control. When it certainly had no effect, that is noted, so that a retry may be asked for again. */
export async function sendPersonControl(actor: PersonActor, conn: Parameters<typeof runControlAction>[0]["conn"], wanted: Confirmed) {
  const { tenantId, userId } = actor;
  const { type, targetId, reviewId } = wanted;
  let spent = false;
  try {
    return await runControlAction({ conn, actor: userId, type, targetId, beforeSend: async () => {
      const permit = await spendPersonControl(actor, conn, wanted);
      spent = true;
      return permit;
    } });
  } catch (err) {
    if (spent && controlFailureOf(err) !== "UNKNOWN") {
      await prisma.activityLog.create({ data: {
        id: notDoneId(reviewId), tenantId, actor: userId, action: NOT_DONE, resource: "external_connection", resourceId: conn.id,
        details: { type, targetId, reviewId },
      } }).catch(() => logger.warn({ tenantId, connectionId: conn.id }, "The end of a control could not be noted; it is not offered again"));
    }
    throw err;
  }
}
