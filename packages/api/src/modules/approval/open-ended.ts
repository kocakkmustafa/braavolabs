/**
 * OTO-02, switch APPROVALS_WAIT (default OFF, wait-switch.ts): a card waits until a person decides, and a yes is for what is true now.
 *
 * A marked row (`approvals.open_ended`) has no end of its own. The person opens it (`POST /approvals/:id/open`): the state is read
 * again and they get the card as it stands, with a five-minute window signed over exactly that. A yes carries the window back and is
 * checked under the locks against the state read there; whatever differs asks the person to read again. A no needs no window.
 * Without one (an older client) a yes is taken only inside the limit such a card always had.
 *
 * The window is no row: the card is decided once, so it is used once. Lock order as everywhere: approval, then run.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { env } from "../../config/env";
import { memberCompany } from "../../lib/company-scope";
import { roleCan } from "../../lib/rbac";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { matchesN8n, REVIEW_WINDOW_MS, reviewFor } from "../external/n8n-approval";
import { OUTSIDE_ASK, outsideAskOf } from "../external/outside-ask-text";
import { boundTarget, companyScope, controlBinding } from "../external/webhook";
import { nonExecutableRun } from "../run/anchor-run";
import { lockApproval, lockRun } from "../run/lock";
import { canonicalize, computeActionHash, GRANT_USE_WINDOW_MS } from "./exact-action";
import { grantClockIn } from "./grant-clock";
import { APPROVAL_LIST_SELECT, askedAgainOf } from "./list-select";
import { computerOwner, isPermissionQuestion } from "./open-gate";
import { permissionStands } from "./ordered-card";
import { presentApprovals } from "./present";
import { cardNow, stepAgentsNow } from "./step-card";
import { approvalsWait } from "./wait-switch";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };

export const OPEN_WINDOW_MS = 5 * 60_000;
const OLD_LIMIT_MS = 24 * 60 * 60_000;

/** Why only a no is possible now. The clients have their own words for each. */
export type Blocked = "run_over" | "workspace_gone" | "connection_gone" | "connection_changed" | "not_yours" |
  "step_gone" | "plan_changed" | "takeover_gone" | "asks_off" | "other_device" | "owner_gone" | "permission_over";

const refused = (code: string, message: string) => new AppError(409, message, undefined, code);
export const changedNow = () => refused("APPROVAL_CHANGED", "This changed since it was opened; read it again");
export const windowOver = () => refused("APPROVAL_WINDOW_OVER", "The time to answer this opening is over; open it again");
export const openAgain = () => refused("APPROVAL_OPEN_AGAIN", "This has waited for a while; open it again to approve it");

const meta = (row: { metadata: unknown }) =>
  row.metadata && typeof row.metadata === "object" && !Array.isArray(row.metadata) ? row.metadata as Record<string, unknown> : {};

/** The cards that may wait: not the grant of a phone, not a site question, not what hangs on a run that never executes. */
export const mayWait = (row: { id: string; runId: string; type: string; metadata: unknown }): boolean =>
  !row.id.startsWith("p16_") && !nonExecutableRun(row.runId) && !isPermissionQuestion(row);

const STATE_SELECT = {
  id: true, runId: true, type: true, status: true, description: true, amountUsd: true, metadata: true, nonce: true, actionHash: true,
  createdAt: true, expiresAt: true, openEnded: true,
  run: { select: { status: true, planVersion: true, pipeline: { select: { steps: true, company: { select: { id: true, status: true } } } } } },
} as const;
export type WaitingRow = Prisma.ApprovalGetPayload<{ select: typeof STATE_SELECT }>;

export const readWaiting = (tx: Tx, tenantId: string, id: string): Promise<WaitingRow | null> =>
  tx.approval.findFirst({ where: { id, run: { pipeline: { company: { tenantId } } } }, select: STATE_SELECT });

/** What makes a yes impossible for everybody. The sweep closes such a card (expiry-cron.ts). Hold both locks. */
export async function goneReason(tx: Tx, tenantId: string, row: WaitingRow): Promise<Blocked | null> {
  const m = meta(row);
  const { status, pipeline: { company } } = row.run;
  if (company.status === "ARCHIVED") return "workspace_gone";
  if (row.type === "HANDOFF") {
    const ledger = status === "FAILED" && typeof m.handoffId === "string"
      ? await tx.handoffLedger.findFirst({ where: { id: m.handoffId, tenantId, runId: row.runId, status: "OPEN" }, select: { id: true } }) : null;
    return ledger ? null : "takeover_gone";
  }
  if (["CANCELLED", "COMPLETED", "FAILED"].includes(status)) return "run_over";
  const connectionId = row.type === "EXTERNAL_CONTROL" ? m.connectionId : row.type === OUTSIDE_ASK ? outsideAskOf(m)?.connectionId : undefined;
  if (row.type === "EXTERNAL_CONTROL" || row.type === OUTSIDE_ASK) {
    const conn = typeof connectionId === "string" && await tx.externalConnection.findFirst({
      where: { id: connectionId, tenantId, OR: companyScope(company.id) }, select: { id: true } });
    if (!conn) return "connection_gone";
  }
  // Only the owner of the computer can answer it. Once they left the company or may not decide any more, nobody can.
  const owner = computerOwner(row);
  if (owner !== undefined) {
    const person = owner && await tx.companyMember.findFirst({ where: { tenantId, companyId: company.id, userId: owner }, select: { user: { select: { role: true } } } });
    if (!person || !roleCan(person.user.role, "approval:decide")) return "owner_gone";
  }
  return (await cardNow(tx, tenantId, row)).gone ? "step_gone" : null;
}

/** The state a yes of this person would be about, as one value, and what stands in its way. Hold both locks. */
async function stateNow(tx: Tx, actor: Actor, row: WaitingRow): Promise<{ digest: string; blocked: Blocked | null }> {
  const { tenantId, userId } = actor;
  const companyId = row.run.pipeline.company.id;
  const m = meta(row);
  let blocked = await goneReason(tx, tenantId, row);
  let binding: string | null = null;
  if (!blocked && row.type === "EXTERNAL_CONTROL") {
    const conn = await tx.externalConnection.findFirst({ where: { id: String(m.connectionId), tenantId, OR: companyScope(companyId) } });
    binding = conn && controlBinding(conn);
    if (!conn || !boundTarget(conn, m)) blocked = "connection_changed";
    else if (m.n8n) {
      const review = reviewFor(row, userId);
      if (!review) blocked = "not_yours";
      else if (!await matchesN8n(row, actor, companyId, conn, review, tx)) blocked = "connection_changed";
    }
  }
  if (!blocked && row.type === OUTSIDE_ASK) {
    const { asAsked, outsideAsksEnabled } = await import("../external/outside-ask");
    const conn = await tx.externalConnection.findFirst({ where: { id: String(outsideAskOf(m)?.connectionId), tenantId, OR: companyScope(companyId) } });
    binding = conn && controlBinding(conn);
    blocked = !outsideAsksEnabled() ? "asks_off" : !conn || !asAsked(conn, m) ? "connection_changed" : null;
  }
  // The words go to a step that works on this one person's computer: nobody else's may.
  const owner = computerOwner(row);
  if (!blocked && owner !== undefined && owner !== userId) blocked = "not_yours";
  const step = blocked ? null : await cardNow(tx, tenantId, row);
  if (step?.planChanged) blocked = "plan_changed";
  // The card stays and takes a no: the run waits for it and goes on without the call.
  if (!blocked && !await permissionStands(tx, tenantId, row)) blocked = "permission_over";
  // The person as they are now: a changed role or a new membership is another person to this window.
  const person = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
  const member = await tx.companyMember.findFirst({ where: { tenantId, companyId, userId }, select: { id: true, role: true } });
  if (!person || !member) throw new AppError(404, "Approval not found");
  const plain: unknown = JSON.parse(JSON.stringify([
    "approval-state.v1", row.id, row.runId, row.type, row.description, row.amountUsd, row.metadata, row.nonce, row.actionHash,
    row.run.planVersion, row.run.pipeline.steps, binding, step?.action ? computeActionHash(step.action) : null, person.role, member,
    ...(await stepAgentsNow(tx, tenantId, [row])).values(),
  ]));
  return { digest: createHash("sha256").update(canonicalize(plain)).digest("hex"), blocked };
}

const sign = (body: string, actor: Actor, id: string, shown: string, digest: string) => createHmac("sha256", env.JWT_SECRET)
  .update(JSON.stringify(["approval-window.v1", body, actor.tenantId, actor.userId, id, shown, digest])).digest("base64url");

function issueWindow(until: number, actor: Actor, id: string, shown: string, digest: string): string {
  const body = Buffer.from(JSON.stringify({ expMs: until, random: randomBytes(16).toString("base64url") })).toString("base64url");
  return `${body}.${sign(body, actor, id, shown, digest)}`;
}

/** What the list shows of this card, read after the transaction that may have rewritten it. */
async function cardAsShown(actor: Actor, id: string) {
  const row = await prisma.approval.findFirst({ where: { id, status: "PENDING", run: { pipeline: { company: memberCompany(actor) } } }, select: APPROVAL_LIST_SELECT });
  return row ? (await presentApprovals([row], actor))[0]! : null;
}

/** The value of the card this person would see now; a yes with a window compares it. */
export async function shownNow(actor: Actor, id: string): Promise<string> {
  const shown = (await cardAsShown(actor, id) as { shown?: unknown } | null)?.shown;
  if (typeof shown !== "string") throw changedNow();
  return shown;
}

/** Opens one waiting card. `seen`: the value of the card as the person has it on the screen. */
export async function openCard(actor: Actor, id: string, seen?: string) {
  const { tenantId } = actor;
  const missing = () => new AppError(404, "Approval not found");
  if (!approvalsWait()) throw missing();
  const mine = await prisma.approval.findFirst({ where: { id, run: { pipeline: { company: memberCompany(actor) } } },
    select: { id: true, runId: true, type: true, metadata: true, openEnded: true } });
  if (mine?.openEnded && isPermissionQuestion(mine)) {
    // Allowed only on the computer or phone it was asked on (site-question-open.ts); here it can be refused.
    const card = await cardAsShown(actor, id);
    if (!card) throw new AppError(409, "Approval already decided");
    return { card, shown: (card as { shown?: string }).shown, changed: false, window: null, until: null, blocked: "other_device" as const };
  }
  if (!mine || !mayWait(mine)) throw missing();
  const { state, now, refreshed } = await tenantTx(async (tx) => {
    await lockApproval(tx, id, tenantId);
    await lockRun(tx, mine.runId, tenantId);
    const now = await grantClockIn(tx);
    let row = await readWaiting(tx, tenantId, id);
    if (!row) throw missing();
    if (row.status !== "PENDING") throw new AppError(409, "Approval already decided");
    if (row.type === OUTSIDE_ASK && row.expiresAt && row.expiresAt <= now) throw new AppError(409, "Approval expired");
    const log = (action: string) => tx.activityLog.create({ data: { tenantId, actor: actor.userId, action, resource: "approval", resourceId: id, details: { runId: mine.runId } } });
    const mark = { id, status: "PENDING" as const, run: { pipeline: { company: { tenantId } } } };
    if (!row.openEnded) {
      await tx.approval.updateMany({ where: mark, data: takenOver(row) });
      await log("approval.waits");
    }
    const { action, card, gone, planChanged } = await cardNow(tx, tenantId, row);
    // The runner will ask about the step as it is now, so the card says that. The old hash and number are gone with the old text.
    const refreshed = !!action && !!card && !gone && !planChanged && computeActionHash(action) !== row.actionHash &&
      !["CANCELLED", "COMPLETED", "FAILED"].includes(row.run.status);
    if (refreshed) {
      const { waitingStamp } = await import("./exact-action");
      const metadata = { ...card.metadata as Prisma.InputJsonObject, ...askedAgainOf(row), [ANEW]: true };
      await tx.approval.updateMany({ where: mark, data: { ...card, metadata, ...waitingStamp(action) } });
      await log("approval.refreshed");
    }
    if (refreshed || !row.openEnded) row = (await readWaiting(tx, tenantId, id))!;
    return { state: await stateNow(tx, actor, row), now, refreshed };
  });
  const card = await cardAsShown(actor, id);
  const shown = (card as { shown?: string } | null)?.shown;
  if (!card || !shown) throw new AppError(409, "Approval already decided");
  const changed = refreshed || (seen !== undefined && seen !== shown);
  const until = now.getTime() + OPEN_WINDOW_MS;
  const open = !changed && !state.blocked;
  return {
    card, shown, changed, window: open ? issueWindow(until, actor, id, shown, state.digest) : null,
    until: open ? new Date(until).toISOString() : null, ...(state.blocked ? { blocked: state.blocked } : {}),
  };
}

/** What a waiting row without the mark gets: no end, unless its own program set one (nobody can tell a chosen hour from the usual one). */
export const takenOver = (row: { type: string }) => ({ openEnded: true, ...(row.type === OUTSIDE_ASK ? {} : { expiresAt: null }) });

/** Under the locks of /decide: is this window for this person, this card and this state, and not over? Throws what the person is told. */
export async function checkWindow(tx: Tx, actor: Actor, id: string, window: string, shown: string, now: Date): Promise<void> {
  const [body, mac, more] = window.split(".");
  const row = await readWaiting(tx, actor.tenantId, id);
  if (!body || !mac || more !== undefined || !row) throw changedNow();
  const { digest, blocked } = await stateNow(tx, actor, row);
  const right = Buffer.from(sign(body, actor, id, shown, digest));
  const given = Buffer.from(mac);
  if (blocked || given.length !== right.length || !timingSafeEqual(given, right)) throw changedNow();
  // Signed by us, so it can be read.
  const { expMs } = JSON.parse(Buffer.from(body, "base64url").toString()) as { expMs: number };
  if (expMs <= now.getTime()) throw windowOver();
}

/** In the metadata of a card that was written anew: whoever read it before saw something else. Not in the list (list-select.ts). */
const ANEW = "writtenAnew";

/** The end of a yes without a window: the limit such a card had before it could wait; none for a card that was written anew. */
export const oldLimit = (row: { createdAt: Date; type: string; metadata: unknown }): number => meta(row)[ANEW] === true ? 0 :
  row.createdAt.getTime() + (row.type === "EXTERNAL_CONTROL" && meta(row).n8n ? REVIEW_WINDOW_MS : OLD_LIMIT_MS);

/** How long a yes can be used, from the decision. Steps and stages keep a day (a spent stage is read by its date); evaluateGrant holds them to the use window. */
export function useUntil(row: { type: string; metadata: unknown }, decidedAt: Date): { expiresAt?: Date } {
  if (row.type === "INPUT" || row.type === "HANDOFF" || row.type === OUTSIDE_ASK) return {};
  return { expiresAt: new Date(decidedAt.getTime() + (meta(row).gate === "step" ? OLD_LIMIT_MS : GRANT_USE_WINDOW_MS)) };
}
