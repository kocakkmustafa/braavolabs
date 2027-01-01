/**
 * OTO-02: an outside flow asks for an approval and reads the answer (docs/outside-approval-asks.md).
 *
 * One ask is one row in `approvals` (type OUTSIDE_ASK) on a run of its own that waits and never executes: the run's
 * pipeline has no steps, and a yes ends the run without a job. Who may decide, the seat, the reviewers, the signed proof,
 * expiry and Stop are those of every approval (approval/router.ts); this file adds what is asked and what a yes must
 * still find: the switch, the connection and the credential.
 *
 * OUTSIDE_APPROVAL_ASKS (default OFF): nothing is asked, read or approved. What was asked before can still be refused.
 */
import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { askedAgainMark, closeFallen, deciderStands, yesFell } from "../approval/decider-right";
import { computeActionHash, generateNonce, type ExactAction } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait, waitingColumns } from "../approval/wait-switch";
import { checkScopeLatch } from "../governance/scope-stop";
import { OUTSIDE_TRIGGER } from "../run/anchor-run";
import { lockApproval } from "../run/lock";
import { assertTransitioned, resumeToRunning } from "../run/resume";
import { isJobStateDualWriteEnabled, transitionRun } from "../run/transition";
import { GRANTS_KEY } from "../webhook/intake-source";
import { credentialView } from "../webhook/credential-store";
import { controlBinding } from "./webhook";
import { OUTSIDE_ASK, describeAsk, outsideAskOf, shownLabel, shownText, type StoredAsk, WITHDRAWN } from "./outside-ask-text";
import { wakeAfterClose } from "../../lib/lock-wake";

type Tx = Prisma.TransactionClient;

export const outsideAsksEnabled = (): boolean => process.env.OUTSIDE_APPROVAL_ASKS === "true";

export const MAX_OPEN = 20;
export const MAX_PER_HOUR = 60;
export const MIN_SECONDS = 300;
export const MAX_SECONDS = 24 * 60 * 60;
export const DEFAULT_SECONDS = 60 * 60;

/** The slot of a connection's credential in webhook_credentials. No intake source and no provider has a name with a colon and "flow". */
export const flowSlot = (connectionId: string): string => `flow:${connectionId}`;

/** The credential of one connection in a company whose stored values are in place (credential-store.ts), if one is active. */
export function flowSecret(config: unknown, connectionId: string): string | undefined {
  const grants = config && typeof config === "object" ? (config as Record<string, unknown>)[GRANTS_KEY] : undefined;
  const entry = grants && typeof grants === "object" ? (grants as Record<string, unknown>)[flowSlot(connectionId)] : undefined;
  if (!entry || typeof entry !== "object") return undefined;
  const { secret, revokedAt } = entry as { secret?: unknown; revokedAt?: unknown };
  return revokedAt === undefined && typeof secret === "string" && /^[0-9a-f]{64}$/.test(secret) ? secret : undefined;
}

/** The connection and the company its credential was verified for. */
export type Flow = { tenantId: string; companyId: string; connectionId: string };
export type AskState = {
  request: string;
  status: "waiting" | "approved" | "refused" | "expired" | "withdrawn";
  expiresAt: string | null;
  decidedAt: string | null;
};

const sha = (text: string) => crypto.createHash("sha256").update(text).digest("hex");
const runKey = (f: Flow, request: string) => `outside-ask:${f.connectionId}:${f.companyId}:${sha(request)}`;

/** What the hash of the approval is over: the ask as it is shown and whom it came from. */
const askAction = (tenantId: string, companyId: string, runId: string, ask: StoredAsk): ExactAction => ({
  tenantId, runId, type: OUTSIDE_ASK, toolName: "outside_ask", input: { companyId, ...ask }, amountUsd: null,
});

const ASK_SELECT = { id: true, runId: true, status: true, metadata: true, expiresAt: true, decidedAt: true, openEnded: true,
  description: true, consumedAt: true, decidedBy: true, decidedChannel: true, decidedClientId: true } as const;
type AskRow = Prisma.ApprovalGetPayload<{ select: typeof ASK_SELECT }>;

async function findAsk(tx: Tx, f: Flow, request: string): Promise<{ row: AskRow; ask: StoredAsk } | null> {
  const row = await tx.approval.findFirst({
    where: { tenantId: f.tenantId, type: OUTSIDE_ASK, run: { tenantId: f.tenantId, idempotencyKey: runKey(f, request),
      trigger: OUTSIDE_TRIGGER, pipeline: { company: { id: f.companyId, tenantId: f.tenantId } } } },
    select: ASK_SELECT,
  });
  const ask = row && outsideAskOf(row.metadata);
  return row && ask && ask.connectionId === f.connectionId && ask.request === request ? { row, ask } : null;
}

function stateOf(row: AskRow, request: string, now: Date): AskState {
  const closedBy = (row.metadata as { closedBy?: unknown } | null)?.closedBy;
  const over = row.status === "PENDING" && ended(row, now); // the sweep has not closed it yet
  const status = row.status === "APPROVED" ? "approved"
    : over || row.status === "EXPIRED" || closedBy === "system:expiry" ? "expired"
      : row.status === "PENDING" ? "waiting"
        : closedBy === WITHDRAWN ? "withdrawn" : "refused";
  return {
    request, status, expiresAt: row.expiresAt?.toISOString() ?? null,
    decidedAt: status === "waiting" || status === "expired" ? null : row.decidedAt?.toISOString() ?? null,
  };
}

/** The pipeline the asks of one connection hang on in one company. It has no steps and is switched off. */
async function container(tx: Tx, f: Flow, label: string): Promise<string> {
  const found = await tx.pipeline.findFirst({
    where: { companyId: f.companyId, company: { tenantId: f.tenantId }, enabled: false, trigger: "MANUAL", steps: { equals: [] },
      config: { path: ["outsideAsks"], equals: f.connectionId } },
    orderBy: { createdAt: "asc" }, select: { id: true },
  });
  if (found) return found.id;
  const made = await tx.pipeline.create({
    data: { companyId: f.companyId, name: `Outside asks: ${label}`, trigger: "MANUAL", enabled: false, steps: [], config: { outsideAsks: f.connectionId } },
    select: { id: true },
  });
  return made.id;
}

/** False while a Stop holds the company or the workspace, or when that cannot be read. */
export const mayAsk = async (tenantId: string, companyId: string): Promise<boolean> =>
  (await checkScopeLatch({ pipeline: { pipelineType: "SEQUENTIAL", managerAgentId: null, steps: [] }, steps: [] }, tenantId, companyId)).allowed;

/** The run that holds one ask. It waits and never executes. */
async function waitingRun(tx: Tx, f: Flow, ask: StoredAsk, now: Date): Promise<{ id: string }> {
  const pipelineId = await container(tx, f, ask.program);
  return tx.run.create({
    data: {
      pipelineId, status: "WAITING_APPROVAL", ...(isJobStateDualWriteEnabled() ? { state: "NEEDS_APPROVAL" as const } : {}),
      trigger: OUTSIDE_TRIGGER, input: { source: "outside_ask" }, tenantId: f.tenantId, workspaceId: f.companyId,
      idempotencyKey: runKey(f, ask.request), startedAt: now,
    },
    select: { id: true },
  });
}

/** Past the end the program set. One without a time of its own (APPROVALS_WAIT) waits until a person decides. */
const ended = (row: AskRow, now: Date): boolean => (row.expiresAt ? row.expiresAt <= now : !row.openEnded);

async function handOut(tx: Tx, row: AskRow, own: { tenantId: string; runId: string }, now: Date): Promise<void> {
  const { count } = await tx.approval.updateMany({ where: { id: row.id, ...own, status: "APPROVED", consumedAt: null }, data: { consumedAt: now } });
  if (count !== 1) throw new AppError(409, "The ask changed, try again");
}

/**
 * The state the program gets. An approved ask is used when the program is told: from then on it stays approved, the
 * program may have acted on it. Until then the yes falls with the right of the person who gave it (approval/decider-right.ts)
 * and the same question is a new card, with the end the first one had. While a Stop holds the company the fallen yes is
 * closed at once and nothing is asked: the first call after the Stop asks.
 */
async function tell(tx: Tx, f: Flow, request: string, known: { row: AskRow; ask: StoredAsk }, now: Date, mayAskNow: boolean): Promise<Asked> {
  const as = (row: AskRow, created: Asked["created"] = null): Asked => ({ state: stateOf(row, request, now), created });
  const settled = (row: AskRow) => !yesFell(row) && (row.status !== "APPROVED" || row.consumedAt !== null);
  if (settled(known.row)) return as(known.row);
  await lockApproval(tx, known.row.id, f.tenantId);
  // Read again behind the lock: another call may have told it, or asked again.
  const { row, ask } = await findAsk(tx, f, request) ?? known;
  if (row.id !== known.row.id) return tell(tx, f, request, { row, ask }, now, mayAskNow); // another card by now: its own lock
  if (settled(row)) return as(row);
  const own = { tenantId: f.tenantId, runId: row.runId };
  if (!yesFell(row)) {
    if (await deciderStands(tx, row, own)) {
      await handOut(tx, row, own, now);
      return as(row);
    }
    await closeFallen(tx, own, [row.id]); // for good, also when nothing can be asked now: the right may come back, this yes does not
  }
  if (ended(row, now)) return as({ ...row, status: "EXPIRED" });
  if (!mayAskNow) return { state: { ...stateOf(row, request, now), status: "waiting", decidedAt: null }, created: null };
  // The request finds its run by this key: the old run gives it up, the new one takes it.
  await tx.run.updateMany({ where: { id: row.runId, tenantId: f.tenantId }, data: { idempotencyKey: `${runKey(f, request)}:${row.id}` } });
  const run = await waitingRun(tx, f, ask, now);
  const card = await tx.approval.create({
    data: {
      runId: run.id, type: OUTSIDE_ASK, status: "PENDING", description: row.description,
      // Only what was asked: a note of the first person stays on the first card.
      metadata: { outsideAsk: (row.metadata as Prisma.JsonObject).outsideAsk!, ...("binding" in (row.metadata as object) ? { binding: (row.metadata as Prisma.JsonObject).binding! } : {}), ...askedAgainMark([row.id]) },
      tenantId: f.tenantId, nonce: generateNonce(), actionHash: computeActionHash(askAction(f.tenantId, f.companyId, run.id, ask)),
      expiresAt: row.expiresAt, openEnded: row.openEnded,
    },
    select: ASK_SELECT,
  });
  await tx.activityLog.create({ data: {
    tenantId: f.tenantId, actor: "system", action: "approval.requested", resource: "approval", resourceId: card.id,
    details: { runId: run.id, companyId: f.companyId, outside: true, connectionId: f.connectionId, insteadOf: row.id },
  } });
  return as(card, { approvalId: card.id, label: ask.program });
}

export type Asked = { state: AskState; created: null | { approvalId: string; label: string } };

/** Writes the ask, or finds the one this request already made. Call it bound to the tenant. */
export async function ask(f: Flow, input: { request: string; text: string; expiresInSeconds?: number }): Promise<Asked> {
  const text = shownText(input.text);
  if (text === null) throw new AppError(400, "text is empty or too long to be shown whole");
  const open = await mayAsk(f.tenantId, f.companyId);
  return tenantTx(async (tx) => {
    // One writer per connection from here on: the limits below count what is committed. The row is also read again.
    const held = await tx.externalConnection.updateMany({
      where: { id: f.connectionId, tenantId: f.tenantId, enabled: true, OR: [{ companyId: null }, { companyId: f.companyId }] },
      data: { updatedAt: new Date() },
    });
    if (held.count !== 1) throw new AppError(401, "Invalid webhook signature");
    const now = await grantClockIn(tx);
    const textHash = sha(input.text);
    const known = await findAsk(tx, f, input.request);
    if (known) {
      if (known.ask.textHash !== textHash) throw new AppError(409, "This request was already asked with another text");
      return tell(tx, f, input.request, known, now, open);
    }
    // An ask that slips in beside a new Stop gets no yes: the decision looks again (approval/router.ts).
    if (!open) throw new AppError(409, "Work of this company is stopped");
    const mine = { tenantId: f.tenantId, type: OUTSIDE_ASK, metadata: { path: ["outsideAsk", "connectionId"], equals: f.connectionId } } as const;
    if (await tx.approval.count({ where: { ...mine, status: "PENDING", OR: [{ expiresAt: { gt: now } }, { expiresAt: null, openEnded: true }] } }) >= MAX_OPEN) {
      throw new AppError(429, "Too many open asks for this connection");
    }
    if (await tx.approval.count({ where: { ...mine, createdAt: { gt: new Date(now.getTime() - 60 * 60_000) } } }) >= MAX_PER_HOUR) {
      throw new AppError(429, "Too many asks for this connection in one hour");
    }
    const conn = await tx.externalConnection.findFirstOrThrow({ where: { id: f.connectionId, tenantId: f.tenantId } });
    const stored: StoredAsk = {
      connectionId: f.connectionId, request: input.request, program: shownLabel(conn.label), platform: conn.platform, text, textHash,
    };
    const run = await waitingRun(tx, f, stored, now);
    const row = await tx.approval.create({
      data: {
        runId: run.id, type: OUTSIDE_ASK, status: "PENDING", description: describeAsk(stored), // How the connection stood when it asked: a card that waits for days outlives an edit of it.
        metadata: { outsideAsk: stored, ...(approvalsWait() ? { binding: controlBinding(conn) } : {}) },
        tenantId: f.tenantId, nonce: generateNonce(), actionHash: computeActionHash(askAction(f.tenantId, f.companyId, run.id, stored)),
        expiresAt: approvalsWait() && input.expiresInSeconds === undefined ? null
          : new Date(now.getTime() + (input.expiresInSeconds ?? DEFAULT_SECONDS) * 1000),
        ...waitingColumns(),
      },
      select: ASK_SELECT,
    });
    await tx.activityLog.create({ data: {
      tenantId: f.tenantId, actor: "system", action: "approval.requested", resource: "approval", resourceId: row.id,
      details: { runId: run.id, companyId: f.companyId, outside: true, connectionId: f.connectionId },
    } });
    return { state: stateOf(row, input.request, now), created: { approvalId: row.id, label: stored.program } };
  });
}

/** The state of an ask. Reading it again gives the same (see `tell`). */
export async function answer(f: Flow, request: string): Promise<Asked> {
  const open = await mayAsk(f.tenantId, f.companyId);
  return tenantTx(async (tx) => {
    const found = await findAsk(tx, f, request);
    if (!found) throw new AppError(404, "Unknown request");
    return tell(tx, f, request, found, await grantClockIn(tx), open);
  });
}

/** Takes an open ask back. One that is decided or over keeps its state. */
export async function withdraw(f: Flow, request: string): Promise<AskState> {
  let closedNow = false;
  const state = await tenantTx(async (tx) => {
    const first = await findAsk(tx, f, request);
    if (!first) throw new AppError(404, "Unknown request");
    // Approval first, then run: the order of the decision and of /stop.
    await lockApproval(tx, first.row.id, f.tenantId);
    const { row } = await findAsk(tx, f, request) ?? first;
    const now = await grantClockIn(tx);
    // A yes nobody was told of: the program hears of it here, unless the person may not give it any more. Then the ask is taken back.
    const unread = row.status === "APPROVED" && !row.consumedAt, own = { tenantId: f.tenantId, runId: row.runId };
    const fell = (yesFell(row) && !ended(row, now)) || (unread && !await deciderStands(tx, row, own));
    if (unread && !fell) await handOut(tx, row, own, now);
    if (!fell && stateOf(row, request, now).status !== "waiting") return stateOf(row, request, now);
    const metadata = { ...(row.metadata as Prisma.JsonObject), closedBy: WITHDRAWN };
    const closed = await tx.approval.updateMany({
      where: { id: row.id, tenantId: f.tenantId, status: row.status, consumedAt: null }, data: { status: "REJECTED", decidedAt: now, metadata },
    });
    if (closed.count !== 1) throw new AppError(409, "The ask changed, try again");
    // One a person paused ends too, nothing is left that it waits for. One that is over stays as it is.
    await transitionRun(tx, row.runId, "CANCELLED", { tenantId: f.tenantId, extra: { completedAt: now }, legacyUnchecked: true, onlyIfStatus: ["WAITING_APPROVAL", "PAUSED"] });
    await tx.activityLog.create({ data: {
      tenantId: f.tenantId, actor: "system", action: "approval.withdrawn", resource: "approval", resourceId: row.id,
      details: { runId: row.runId, outside: true, connectionId: f.connectionId },
    } });
    closedNow = true;
    return stateOf({ ...row, status: "REJECTED", decidedAt: now, metadata }, request, now);
  });
  if (closedNow) wakeAfterClose(f.tenantId);
  return state;
}

/** Is the connection still the one that asked? A row from before the switch does not say how it stood. */
export const asAsked = (conn: Parameters<typeof controlBinding>[0], metadata: unknown): boolean => {
  const { binding } = (metadata ?? {}) as { binding?: unknown };
  return !approvalsWait() || binding === undefined || binding === controlBinding(conn);
};

/**
 * The yes of a person, inside the transaction of the decision (approval/router.ts), after the row was claimed. Whatever is
 * no longer as it was asked throws, and the claim goes back. The run ends here: there is nothing to execute.
 */
export async function completeOutsideAsk(
  tx: Tx, approval: { id: string; runId: string; description: string; metadata: unknown; actionHash: string | null }, tenantId: string, companyId: string,
): Promise<void> {
  const gone = (why: string) => new AppError(409, why);
  if (!outsideAsksEnabled()) throw gone("Outside asks are switched off; this one can only be refused");
  const stored = outsideAskOf(approval.metadata);
  if (!stored || approval.description !== describeAsk(stored) ||
      approval.actionHash !== computeActionHash(askAction(tenantId, companyId, approval.runId, stored))) throw gone("The ask is not what was asked");
  const conn = await tx.externalConnection.findFirst({
    where: { id: stored.connectionId, tenantId, enabled: true, OR: [{ companyId: null }, { companyId }] },
  });
  if (conn && !asAsked(conn, approval.metadata)) throw gone("The outside program was changed since it asked; this can only be refused");
  const company = conn && await tx.company.findFirst({ where: { id: companyId, tenantId, status: "ACTIVE" }, select: { id: true, tenantId: true, config: true } });
  const view = company && await credentialView(company, (where) => tx.webhookCredential.findMany({ where }));
  if (!view || !flowSecret(view.company.config, stored.connectionId)) throw gone("The outside program is no longer connected; this can only be refused");
  const run = await tx.run.findFirst({ where: { id: approval.runId, pipeline: { company: { id: companyId, tenantId } } }, select: { status: true } });
  if (run?.status !== "WAITING_APPROVAL") throw gone("Run is not waiting for this approval");
  await resumeToRunning(tx, approval.runId, tenantId, { rejectIfAlreadyRunning: true });
  assertTransitioned(await transitionRun(tx, approval.runId, "COMPLETED", { tenantId, extra: { completedAt: await grantClockIn(tx) } }),
    { status: 409, message: "Run is not waiting for this approval" });
}
