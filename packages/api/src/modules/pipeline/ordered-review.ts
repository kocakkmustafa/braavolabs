import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { roleCan, type AppRole } from "../../lib/rbac";
import { canonicalize } from "../approval/exact-action";
import { verifyOrderedSigner } from "./ordered-review-signer";

// Private evidence only. Caller owns a tenant transaction and must authenticate
// the actor. Every decision must carry the named reviewer's own ES256 signature
// (EKP-08); the step cursor is rederived from recorded execution. The runner
// issues and consumes reviews in ordered-review-gate.ts, reviewers sign over
// ordered-review-router.ts; both are behind ORDERED_REVIEW_GATE (OFF).
type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
const id = z.string().min(1).max(128);
const scope = z.strictObject({
  runId: id, stepIndex: z.number().int().nonnegative(), planVersion: z.number().int().positive(),
  companyId: id, actionHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const command = z.discriminatedUnion("kind", [
  scope.extend({ kind: z.literal("select"), reviewers: z.array(id).min(1).max(32) }),
  scope.extend({ kind: z.literal("decide"), position: z.number().int().nonnegative(),
    challenge: z.string().uuid(), decision: z.enum(["APPROVED", "REJECTED"]),
    envelope: z.record(z.string(), z.unknown()) }),
]);
const steps = z.array(z.object({ name: id, agentRole: id, config: z.unknown().optional(), order: z.number().int().optional() }).passthrough());
export class OrderedReviewUnavailable extends Error {
  constructor() { super("Ordered review unavailable"); }
}
export function deny(): never { throw new OrderedReviewUnavailable(); }

export function reviewHash(plan: unknown) {
  return createHash("sha256").update("ordered-review.v1\n").update(canonicalize(plan)).digest("hex");
}

export type ReviewScope = z.infer<typeof scope>;

/** The plan in execution order, as the runner numbers it. */
export function planSteps(plan: unknown) {
  return steps.parse(plan).map((step, i) => ({ ...step, order: step.order ?? i })).sort((a, b) => a.order - b.order);
}

export function sameStep(a: { name: string; agentRole: string; config?: unknown }, b: typeof a) {
  const fields = (s: typeof a) => canonicalize({ name: s.name, agentRole: s.agentRole, config: s.config ?? null });
  return fields(a) === fields(b);
}

/** Refuses when an earlier step was rolled back, rerun or edited after the review was issued: the signed step would get other input. */
export async function requireIssuedInputs(tx: Tx, tenantId: string, { runId, stepIndex }: ReviewScope, inputs: string) {
  const issued = (await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: runId, action: "orderedReview.selected" }, select: { details: true },
  })).map(({ details }) => details as { stepIndex?: unknown; inputs?: unknown } | null).filter(d => d?.stepIndex === stepIndex);
  if (issued.length !== 1 || issued[0]?.inputs !== inputs) deny();
}

/**
 * Locks the run and re-proves the whole review scope: current plan, original
 * requester, recorded step cursor, every named member and the deadline on the
 * database clock. Reviews are written while the run waits and consumed only
 * once it runs again. Any mismatch refuses.
 */
export async function lockReviewScope(tx: Tx, tenantId: string, s: ReviewScope, phase: "waiting" | "running") {
  const { companyId, runId, stepIndex, planVersion, actionHash } = s;
  const [status, state] = phase === "waiting" ? ["WAITING_APPROVAL", "NEEDS_APPROVAL"] : ["RUNNING", "RUNNING"];
  // Serialize selection, decisions, edits and cancellation at the run.
  const [run] = await tx.$queryRaw<Array<{ owner: string; steps: unknown; deadline: Date | null }>>`
    SELECT r.owner_user_id AS owner, p.steps, r.deadline FROM runs r
    JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND c.tenant_id = ${tenantId}
      AND c.id = ${companyId} AND r.workspace_id = c.id AND r.plan_version = ${planVersion}
      AND r.status::text = ${status} AND r.state::text = ${state}
      AND r.resume_cursor = ${stepIndex} AND p.pipeline_type = 'SEQUENTIAL'
    FOR UPDATE OF r FOR SHARE OF p, c`;
  if (!run?.owner || runId.startsWith("pr16_") || reviewHash(run.steps) !== actionHash) deny();
  // The owner is transferable. Require the original authenticated requester
  // and reject reassignment, including transfer away and back.
  const origins = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: runId, action: { in: ["run.start", "run.owner.assign"] } },
    select: { actor: true, action: true }, take: 2,
  });
  if (origins.length !== 1 || origins[0].action !== "run.start" || origins[0].actor !== run.owner) deny();
  const sorted = planSteps(run.steps);
  const step = sorted[stepIndex];
  if (!step || new Set(sorted.map(s => s.order)).size !== sorted.length) deny();
  // Trusted cursor: resume_cursor alone is not proof. Every earlier step must
  // have completed, and this and every later step must not have run or be running.
  const history = await tx.runStep.findMany({ where: { runId, run: { tenantId } },
    select: { id: true, stepIndex: true, status: true, output: true }, orderBy: { id: "asc" } });
  // A row left RUNNING by a crashed worker does not count once a retry completed that earlier step.
  if (history.some(h => h.status === "RUNNING" && (h.stepIndex >= stepIndex ||
      !history.some(o => o.stepIndex === h.stepIndex && o.status === "COMPLETED")))) deny();
  for (let i = 0; i < sorted.length; i++) {
    const done = history.some(h => h.stepIndex === i && h.status === "COMPLETED");
    if (i < stepIndex ? !done : done) deny();
  }
  if (history.some(h => h.stepIndex < 0 || h.stepIndex >= sorted.length)) deny();
  const inputs = createHash("sha256").update(JSON.stringify(history.filter(h => h.stepIndex < stepIndex))).digest("hex");
  const { orderedApprovers } = z.object({ orderedApprovers: z.array(id).min(1).max(32) }).parse(step.config);
  const users = [run.owner, ...orderedApprovers];
  if (new Set(users).size !== users.length) deny();

  // Recheck the entire roster, including prior signers. Rejoining creates a
  // new membership and cannot revive an old challenge.
  const roster = await tx.$queryRaw<Array<{ id: string; userId: string; role: AppRole }>>`
    SELECT m.id, u.id AS "userId", u.role FROM company_members m
    JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId}
      AND u.id = ANY(${users}::text[]) AND u.email_verified_at IS NOT NULL
    ORDER BY u.id FOR SHARE OF m, u`;
  const memberships = users.map((uid, i) => {
    const member = roster.find(row => row.userId === uid);
    if (!member || (i > 0 && !roleCan(member.role, "approval:decide"))) deny();
    return member.id;
  });
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`
    SELECT clock_timestamp() AS now FROM runs WHERE id = ${runId} AND tenant_id = ${tenantId}
      AND deadline > (clock_timestamp() AT TIME ZONE 'UTC')`;
  if (!clock || !run.deadline) deny();
  return { owner: run.owner, deadline: run.deadline, step, orderedApprovers, memberships, inputs, now: clock.now };
}

/** `audit` adds server-written facts to the activity record, never authority. */
export async function recordOrderedReview(tx: Tx, actor: Actor, raw: unknown, audit: Record<string, string | null> = {}) {
  const cmd = command.parse(raw);
  const { tenantId, userId } = actor;
  const { companyId, runId, stepIndex, planVersion, actionHash } = cmd;
  const key = { tenantId, runId, stepIndex };
  const { owner, deadline, orderedApprovers, memberships, inputs, now } =
    await lockReviewScope(tx, tenantId, { companyId, runId, stepIndex, planVersion, actionHash }, "waiting");
  const challenge = randomUUID();
  let closed = false;
  let position = 0;
  if (cmd.kind === "select") {
    if (userId !== owner || canonicalize(cmd.reviewers) !== canonicalize(orderedApprovers)) deny();
    await tx.orderedStepReview.create({ data: { ...key, planVersion, companyId, actionHash,
      ownerId: owner, memberships, challenge } });
  } else {
    await requireIssuedInputs(tx, tenantId, cmd, inputs);
    const row = await tx.orderedStepReview.findFirst({ where: { ...key, planVersion, companyId,
      actionHash, ownerId: owner, memberships: { equals: memberships }, closed: false,
      position: cmd.position, challenge: cmd.challenge } });
    if (!row || orderedApprovers[row.position] !== userId ||
        !Array.isArray(row.decisions) || row.decisions.length !== row.position) deny();
    const signer = await verifyOrderedSigner(tx, { tenantId, userId, runId, stepIndex, position: row.position,
      challenge: row.challenge, actionHash, expiresAt: deadline, decision: cmd.decision }, cmd.envelope, now);
    if (!signer) deny();
    position = row.position + 1;
    closed = cmd.decision === "REJECTED" || position === orderedApprovers.length;
    const receipt = { userId, position: row.position, decision: cmd.decision,
      challenge: row.challenge, at: now.toISOString(), deviceId: signer.deviceId, keyId: signer.keyId };
    const result = await tx.orderedStepReview.updateMany({
      where: { ...key, challenge: row.challenge, position: row.position, closed: false },
      data: { decisions: [...row.decisions, receipt], position, closed, challenge },
    });
    if (result.count !== 1) deny();
  }
  await tx.activityLog.create({ data: { tenantId, actor: userId, resource: "run", resourceId: runId,
    action: "orderedReview." + (cmd.kind === "select" ? "selected" : cmd.decision),
    details: { ...audit, stepIndex, planVersion, actionHash, position, inputs } } });
  return closed ? { closed } : { closed, position, challenge, reviewer: orderedApprovers[position] };
}

const approvals = z.array(z.object({ userId: id, position: z.number().int(), decision: z.literal("APPROVED") }).passthrough());

/**
 * Spends a fully approved review, once, for the step the run is about to
 * execute (`executing`). The consumption is appended to the decision list, so a rejected,
 * unfinished or already spent review never matches again.
 */
export async function consumeOrderedReview(tx: Tx, tenantId: string, s: ReviewScope,
  executing: { name: string; agentRole: string; config: unknown }): Promise<void> {
  const { companyId, runId, stepIndex, planVersion, actionHash } = s;
  const { owner, step, orderedApprovers, memberships, inputs, now } = await lockReviewScope(tx, tenantId, s, "running");
  // The caller holds its own copy of the plan: it must be the step that was reviewed.
  if (!sameStep(executing, step)) deny();
  await requireIssuedInputs(tx, tenantId, s, inputs);
  const row = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex, planVersion, companyId,
    actionHash, ownerId: owner, memberships: { equals: memberships }, closed: true, position: orderedApprovers.length } });
  const signed = approvals.safeParse(row?.decisions);
  if (!row || !signed.success || signed.data.length !== orderedApprovers.length ||
      signed.data.some((d, i) => d.userId !== orderedApprovers[i] || d.position !== i)) deny();
  const spent = await tx.orderedStepReview.updateMany({
    where: { tenantId, runId, stepIndex, challenge: row.challenge, closed: true },
    data: { challenge: randomUUID(), decisions: [...(row.decisions as Prisma.InputJsonArray), { consumedAt: now.toISOString() }] },
  });
  if (spent.count !== 1) deny();
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.consumed", details: { stepIndex, planVersion, actionHash } } });
}
