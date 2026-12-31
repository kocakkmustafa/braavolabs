import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { issuePairedGrant, type TaskAttestation } from "../../lib/paired-outbox";
import { pairedSender } from "../../lib/paired-sender";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { currentTenantId } from "../../lib/tenant-context";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { canonicalAction, computeActionHash, type ExactAction } from "../approval/exact-action";
import { grantClockIn } from "../approval/grant-clock";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { effectReviewedIn, grantShows } from "./effect-input";
import { grantReviewSchema, type GrantReview } from "./effect-review";
import { executorContractEnabled, readAssignedWork, readSettlement } from "./executor-dispatch";
import { uuidSchema } from "./executor-contract";

// BRA-235 MOB-02 execution grant (G16 x G21). Internal, unmounted, OFF.
// A phone decision that may let ONE dispatched executor effect run. It is
// a separate tool from every review: `pipeline.step.review.v1` (paired
// step review) and `computer.click.v1` (supervised click) never verify as
// this tool and this tool never verifies as either. Delivery goes only to
// the single verified phone of the authenticated owner session; the
// paired_approvals row is the sender record (owner session, live relay host,
// surface) and the paired_outbox row is the target record (that phone's
// device and key). Consumption is once-only in the database
// (consume_execution_grant, keyed by the effect); consumeExecutionGrant below
// is its only caller.
export const executionTool = "run.executor.effect.v1";
export const executionGrantEnabled = () => executorContractEnabled() &&
  process.env.PAIRED_APPROVAL_OUTBOX === "true" && process.env.PAIRED_PHONE_DECISIONS === "true" &&
  process.env.EXECUTION_GRANTS === "true";

type Tx = Prisma.TransactionClient;
const id = scopeSchema.shape.sessionId;
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const ms = z.number().int().safe().positive();

// Every effect field comes from the server readback (readSettlement while
// the effect is unknown), never from the host, the phone or the executor.
export const effectSchema = z.strictObject({
  effectId: uuidSchema, effectHash: hex64, assignmentId: uuidSchema, computerId: uuidSchema,
  runId: id, stepId: id, attemptMs: ms, sessionId: uuidSchema,
});
export const executionInput = z.strictObject({
  op: z.literal("execute"),
  relaySessionId: id,
  localTaskId: uuidSchema,
  localActionId: id,
  effect: effectSchema,
  // BIL-02: what the person reads before the computer types, presses keys or
  // scrolls, or runs one remote command (EK2-04). Its content is matched with the server's step at every use (grantShows).
  review: grantReviewSchema.optional(),
}).refine(i => i.localTaskId === i.effect.assignmentId);
export type ExecutionInput = z.infer<typeof executionInput>;
export type Effect = z.infer<typeof effectSchema>;

// SPEND is only the paired review envelope (the database accepts no other
// paired type). No amount: an execution grant authorizes no spend.
export function executionAction(tenantId: string, approvalRunId: string, input: unknown): ExactAction {
  return { tenantId, runId: approvalRunId, type: "SPEND", toolName: executionTool, amountUsd: null,
    input: Object.freeze(executionInput.parse(input)) };
}

type Readback = NonNullable<Awaited<ReturnType<typeof readSettlement>>>;
function effectOf(r: Readback): Effect | null {
  if (r.status !== "unknown") return null;
  const parsed = effectSchema.safeParse({ effectId: r.effectId, effectHash: r.effectHash, assignmentId: r.assignmentId,
    computerId: r.computerId, runId: r.runId, stepId: r.stepId, attemptMs: Date.parse(r.attempt), sessionId: r.sessionId });
  return parsed.success ? parsed.data : null;
}

// Pure consumer check for the stored canonical review. True only for this
// exact tool, tenant, approval run and the still-unknown effect as read back
// from the server. A review grant, a click grant, a settled effect or any
// changed field is false. Never permission on its own: the grant must also
// be APPROVED by the phone and consumed once in the database.
export function executionGrantAuthorizes(review: string, expected: {
  tenantId: string; approvalRunId: string; actionHash: string; readback: Readback | null;
}): boolean {
  try {
    const effect = expected.readback && effectOf(expected.readback);
    if (!effect) return false;
    const body = JSON.parse(review) as Record<string, unknown>;
    if (body.toolName !== executionTool || body.type !== "SPEND" || body.amountUsd !== null) return false;
    const input = executionInput.parse(body.input);
    // Rebuild with the server effect: any differing effect field changes the bytes.
    const action = executionAction(expected.tenantId, expected.approvalRunId, { ...input, effect });
    return canonicalAction(action) === review && computeActionHash(action) === expected.actionHash;
  } catch {
    return false;
  }
}

type Original = NonNullable<Awaited<ReturnType<TaskAttestation>>>["original"];
export interface ExecutionGrantRequest {
  // Authenticated owner pairing session (bindPairingRequest "owner"), never a body.
  owner: Scope;
  effectId: string;
  // The phone the owner expects, compared with the one enrolled phone.
  phone: { deviceId: string; keyId: string; challengeHash: string };
  // Built by the server from the step it dispatched and the desktop's target.
  review?: GrantReview;
  // Trusted task source under the pairing transaction: a server-created
  // WAITING_APPROVAL approval run (never the executing run, never pr16_),
  // the live desktop or CLI relay host and fresh local ids. Never a relay
  // event, model output or user-supplied binding.
  attest(tx: Tx): Promise<Pick<Original, "runId" | "companyId" | "pipelineId" | "surface" | "relaySessionId" | "localActionId"> | null>;
}

export type ExecutionGrantRecord = {
  approvalId: string;
  actionHash: string;
  effect: Effect;
  sender: { userId: string; ownerSessionId: string; relaySessionId: string; surface: "desktop" | "cli" };
  target: { phoneSessionId: string; deviceId: string; keyId: string; publicKey: string };
};

const unavailable = (): null => null;

// Exactly one verified phone: a live, delegated credential enrolled for this
// owner session, matching the owner's expected device, key and challenge.
// Zero or two candidates refuse; there is no account-wide fallback.
async function onePhone(tx: Tx, owner: Scope, expected: ExecutionGrantRequest["phone"]) {
  const now = await grantClockIn(tx);
  const phones = await tx.deviceCredential.findMany({
    where: { tenantId: owner.tenantId, userId: owner.userId, sessionId: owner.sessionId, revokedAt: null,
      enrolledAt: { lte: now }, delegationId: { not: null } },
    select: { publicKey: true, phoneSession: true, deviceId: true, keyId: true, challengeHash: true }, take: 2,
  });
  if (phones.length !== 1) return null;
  const [p] = phones;
  if (p.deviceId !== expected.deviceId || p.keyId !== expected.keyId ||
      p.challengeHash !== expected.challengeHash) return null;
  return p;
}

// An approval for this assignment that a phone may still answer, or that was used.
export async function liveApprovalFor(tx: Tx, tenantId: string, assignmentId: string) {
  const at = await grantClockIn(tx);
  return tx.pairedApproval.findFirst({ where: { tenantId, localTaskId: assignmentId, revokedAt: null,
    approval: { tenantId, status: { not: "REJECTED" } },
    OR: [{ expiresAt: { gt: at } }, { approval: { consumedAt: { not: null } } }] },
    select: { approvalId: true } });
}

type Phone = NonNullable<Awaited<ReturnType<typeof onePhone>>>;
// One approval, issued, claimed and queued for the one verified phone in one
// transaction, or nothing at all. `build` runs inside it, under its locks.
type Sent = { approvalId: string; original: Original; target: ExecutionGrantRecord["target"] };
export async function sendToPhone<T>(transaction: AuthorityTransaction, owner: Scope, expected: ExecutionGrantRequest["phone"],
  build: (tx: Tx, phone: Phone) => Promise<{ original: Original; action: ExactAction; description: string } | null>,
  result: (sent: Sent) => T): Promise<T | null> {
  // Claimed inside the source's own transaction: the phone is woken after that commit.
  const source = pairedSender(transaction);
  const { tenantId } = owner;
  try {
    return await source.transaction(async tx => {
      const box: { bound?: { original: Original; phone: Phone } } = {};
      const approvalId = await issuePairedGrant(work => work(tx), async inner => {
        const phone = await onePhone(inner, owner, expected);
        const built = phone && await build(inner, phone);
        if (!phone || !built) return null;
        box.bound = { original: built.original, phone };
        return built;
      });
      const issued = box.bound;
      if (!approvalId || !issued) throw new Error("unavailable");
      // Claim under the same locks and enqueue to that one phone, or roll back.
      const row = await source.lock(tx, owner, { side: "owner", relaySessionId: issued.original.relaySessionId,
        localActionId: issued.original.localActionId });
      const again = await onePhone(tx, owner, expected);
      if (!row || row.approvalId !== approvalId || !again || again.publicKey !== issued.phone.publicKey ||
          again.phoneSession !== issued.phone.phoneSession ||
          !await source.claimAndEnqueue(tx, row, { kind: "approval", id: approvalId })) throw new Error("unavailable");
      const queued = await tx.pairedOutbox.findFirst({ where: { approvalId, tenantId }, select: { deviceId: true, keyId: true } });
      if (!queued || queued.deviceId !== again.deviceId || queued.keyId !== again.keyId) throw new Error("unavailable");
      return result({ approvalId, original: issued.original,
        target: { phoneSessionId: again.phoneSession, deviceId: queued.deviceId, keyId: queued.keyId, publicKey: again.publicKey } });
    });
  } catch {
    return null;
  }
}

export async function requestExecutionGrant(transaction: AuthorityTransaction, request: ExecutionGrantRequest):
  Promise<ExecutionGrantRecord | null> {
  if (!executionGrantEnabled()) return unavailable();
  const owner = scopeSchema.safeParse(request.owner);
  if (!owner.success || owner.data.tenantId !== currentTenantId() || !uuidSchema.safeParse(request.effectId).success)
    return unavailable();
  const { tenantId, userId, sessionId } = owner.data;
  // Server readback by the application role. The pairing role cannot read
  // executor tables; the database consume re-checks every field atomically.
  const readback = await readSettlement({ tenantId, userId }, request.effectId);
  const effect = readback && effectOf(readback);
  if (!effect || effect.effectId !== request.effectId) return unavailable();
  // The approval run must belong to the executing run's company and pipeline.
  const executing = await prisma.run.findFirst({ where: { id: effect.runId, tenantId, ownerUserId: userId },
    select: { workspaceId: true, pipelineId: true } });
  if (!executing) return unavailable();

  const record = await sendToPhone(transaction, owner.data, request.phone, async (inner, phone) => {
    const task = await request.attest(inner);
    if (!task || (task.surface !== "desktop" && task.surface !== "cli") ||
        task.runId.startsWith("pr16_") || task.runId === effect.runId ||
        task.companyId !== executing.workspaceId || task.pipelineId !== executing.pipelineId) return null;
    // One live grant per assignment (and so per effect): an earlier grant
    // must be revoked, rejected or expired (MOB-04 c: an undecided grant
    // whose phone never answered must not block the assignment for good)
    // before another is sent. A consumed grant always blocks.
    if (await liveApprovalFor(inner, tenantId, effect.assignmentId)) return null;
    const input = { op: "execute", relaySessionId: task.relaySessionId, localTaskId: effect.assignmentId,
      localActionId: task.localActionId, effect, ...(request.review ? { review: request.review } : {}) };
    const action = executionAction(tenantId, task.runId, input);
    const original: Original = {
      tenantId, recipientUserId: userId, ownerSessionId: sessionId, phoneSessionId: phone.phoneSession,
      publicKey: phone.publicKey, relaySessionId: task.relaySessionId, surface: task.surface,
      companyId: task.companyId, pipelineId: task.pipelineId, runId: task.runId,
      localTaskId: effect.assignmentId, localActionId: task.localActionId, actionHash: computeActionHash(action),
    };
    return { original, action, description: "Executor effect execution" };
  }, ({ approvalId, original, target }): ExecutionGrantRecord => ({
    approvalId, actionHash: original.actionHash, effect,
    sender: { userId, ownerSessionId: sessionId, relaySessionId: original.relaySessionId,
      surface: original.surface as "desktop" | "cli" },
    target,
  }));
  if (!record) return unavailable();
  // The grant is committed and on its way to the phone from here on. A failed
  // log entry must not turn that into "refused": the caller would close the
  // approval's run and the host would ask, and the phone prompt, a second time.
  // It is tried twice and then reported as an error, never dropped silently.
  const entry = { data: { tenantId, actor: "system", action: "approval.requested",
    resource: "approval", resourceId: record.approvalId,
    details: { gate: "execution-grant", effectId: effect.effectId, assignmentId: effect.assignmentId } } };
  await prisma.activityLog.create(entry).catch(() => prisma.activityLog.create(entry)).catch((err: unknown) =>
    logger.error({ err, approvalId: record.approvalId, effectId: effect.effectId },
      "[execution-grant] grant sent, but its activity log entry failed"));
  return record;
}

// The readable reviews inside stored grants, by approval id (none: no entry).
// Pairing role only. Private text: never log it. A row that cannot be read
// gives null, which no step matches.
export async function grantReviews(tx: Tx, tenantId: string, approvalIds: string[]): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  for (const [id, input] of await signedInputs(tx, tenantId, approvalIds)) {
    const review = input === null ? null : (input as { review?: unknown } | undefined)?.review;
    if (review !== undefined) out.set(id, review);
  }
  return out;
}

/** What the phone signed for each of these approvals (`input` of the stored review); null: it cannot be read. */
export async function signedInputs(tx: Tx, tenantId: string, approvalIds: string[]): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>();
  if (!approvalIds.length) return out;
  const rows = await tx.$queryRaw<{ id: string; review: string | null }[]>`
    SELECT approval_id AS id, review_json AS review FROM paired_approvals
    WHERE tenant_id = ${tenantId} AND approval_id = ANY(${approvalIds})`;
  for (const row of rows) {
    let input: unknown = null;
    try {
      input = (JSON.parse(row.review ?? "") as { input?: unknown }).input;
    } catch { /* null */ }
    out.set(row.id, input);
  }
  return out;
}

export interface ExecutionConsumeRequest {
  // Authenticated owner (recipient) of the grant, never a body.
  owner: { tenantId: string; userId: string };
  approvalId: string;
  effectId: string;
  // Computer and connection of the authenticated executor channel the effect
  // is about to be handed to. The database checks both against the live
  // assignment: the review binds the computer, the assignment the connection.
  computerId: string;
  connectionId: string;
}

// Once-only consumption of an APPROVED execution grant, right before the
// effect is handed to the computer. Returns the horizon (least of grant,
// sessions, assignment and run deadlines) or null; null means do not run the
// effect. The canonical review is rebuilt from the server readback (app role)
// and the sender record; the pairing role's definer then rechecks every row
// under lock and stamps approvals.consumed_at once. A replay, a second grant
// for the same effect, a settled effect or any changed field returns null.
// Use a dedicated committing pairing executor, never a surrounding
// transaction: only a positive commit may reach dispatch.
export async function consumeExecutionGrant(transaction: AuthorityTransaction, request: ExecutionConsumeRequest):
  Promise<Date | null> {
  if (!executionGrantEnabled()) return unavailable();
  const { tenantId, userId } = request.owner ?? {};
  if (!tenantId || !userId || tenantId !== currentTenantId() || !/^p16_[0-9a-f-]{36}$/.test(request.approvalId) ||
      ![request.effectId, request.computerId, request.connectionId].every(v => uuidSchema.safeParse(v).success))
    return unavailable();
  try {
    const readback = await readSettlement({ tenantId, userId }, request.effectId);
    const effect = readback && effectOf(readback);
    if (!effect || effect.effectId !== request.effectId || effect.computerId !== request.computerId) return unavailable();
    const work = await readAssignedWork({ tenantId, userId }, effect.assignmentId, effect.computerId);
    if (!work || work.effectId !== effect.effectId) return unavailable();
    const deadline = await transaction(async tx => {
      const grant = await tx.pairedApproval.findFirst({ where: { approvalId: request.approvalId, tenantId,
        recipientUserId: userId, localTaskId: effect.assignmentId, revokedAt: null },
        select: { runId: true, relaySessionId: true, localActionId: true, actionHash: true } });
      if (!grant) return null;
      const shown = (await grantReviews(tx, tenantId, [request.approvalId])).get(request.approvalId);
      // BIL-02: the grant the person signed must show exactly what this step does.
      if (!grantShows(work.step.input, shown)) return null;
      const action = executionAction(tenantId, grant.runId, { op: "execute", relaySessionId: grant.relaySessionId,
        localTaskId: effect.assignmentId, localActionId: grant.localActionId, effect, ...(shown === undefined ? {} : { review: shown }) });
      const review = canonicalAction(action);
      if (!executionGrantAuthorizes(review, { tenantId, approvalRunId: grant.runId, actionHash: grant.actionHash, readback }))
        return null;
      // BIL-02: the click's own approval, locked until this commits. Revoked since, or used by another effect: no.
      if (!await effectReviewedIn(tx, { tenantId, userId }, effect.computerId, effect.effectId, work.step.input, true)) return null;
      const [row] = await tx.$queryRaw<{ deadline: Date | null }[]>`
        SELECT public.consume_execution_grant(${tenantId},${userId},${request.approvalId},
          ${review},${request.computerId}::uuid,${request.connectionId}::uuid) AS deadline`;
      return row?.deadline ?? null;
    });
    return deadline instanceof Date ? deadline : null;
  } catch {
    return unavailable();
  }
}
