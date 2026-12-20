import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { roleCan, type AppRole } from "../../lib/rbac";
import { canonicalize } from "../approval/exact-action";
import { verifyOrderedSigner } from "./ordered-review-signer";

// Private evidence only. Caller owns a tenant transaction and must authenticate
// the actor. Every decision must carry the named reviewer's own ES256 signature
// (EKP-08); the step cursor is rederived from recorded execution. No HTTP or
// phone adapter and no execution authority: ordered steps still never run.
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
const steps = z.array(z.object({ name: id, agentRole: id, config: z.unknown(), order: z.number().int().optional() }).passthrough());
function deny(): never { throw new Error("Ordered review unavailable"); }

export function reviewHash(plan: unknown) {
  return createHash("sha256").update("ordered-review.v1\n").update(canonicalize(plan)).digest("hex");
}

export async function recordOrderedReview(tx: Tx, actor: Actor, raw: unknown) {
  const cmd = command.parse(raw);
  const { tenantId, userId } = actor;
  const { companyId, runId, stepIndex, planVersion, actionHash } = cmd;
  const key = { tenantId, runId, stepIndex };
  // Serialize selection, decisions, edits and cancellation at the run.
  const [run] = await tx.$queryRaw<Array<{ owner: string; steps: unknown; deadline: Date }>>`
    SELECT r.owner_user_id AS owner, p.steps, r.deadline FROM runs r
    JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND c.tenant_id = ${tenantId}
      AND c.id = ${companyId} AND r.workspace_id = c.id AND r.plan_version = ${planVersion}
      AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL'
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
  const sorted = steps.parse(run.steps).map((step, i) => ({ ...step, order: step.order ?? i }))
    .sort((a, b) => a.order - b.order);
  const step = sorted[stepIndex];
  if (!step || new Set(sorted.map(s => s.order)).size !== sorted.length) deny();
  // Trusted cursor: resume_cursor alone is not proof. Every earlier step must
  // have completed, and this and every later step must not have run or be running.
  const history = await tx.$queryRaw<Array<{ stepIndex: number; status: string }>>`
    SELECT s.step_index AS "stepIndex", s.status::text AS status FROM run_steps s
    JOIN runs r ON r.id = s.run_id WHERE s.run_id = ${runId} AND r.tenant_id = ${tenantId}`;
  for (let i = 0; i < sorted.length; i++) {
    const rows = history.filter(h => h.stepIndex === i);
    const progressed = rows.some(h => h.status === "COMPLETED" || h.status === "RUNNING");
    if (i < stepIndex ? !rows.some(h => h.status === "COMPLETED") : progressed) deny();
  }
  if (history.some(h => h.stepIndex < 0 || h.stepIndex >= sorted.length)) deny();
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
  if (!clock) deny();
  const challenge = randomUUID();
  let closed = false;
  let position = 0;
  if (cmd.kind === "select") {
    if (userId !== run.owner || canonicalize(cmd.reviewers) !== canonicalize(orderedApprovers)) deny();
    await tx.orderedStepReview.create({ data: { ...key, planVersion, companyId, actionHash,
      ownerId: run.owner, memberships, challenge } });
  } else {
    const row = await tx.orderedStepReview.findFirst({ where: { ...key, planVersion, companyId,
      actionHash, ownerId: run.owner, memberships: { equals: memberships }, closed: false,
      position: cmd.position, challenge: cmd.challenge } });
    if (!row || orderedApprovers[row.position] !== userId ||
        !Array.isArray(row.decisions) || row.decisions.length !== row.position) deny();
    const signer = await verifyOrderedSigner(tx, { tenantId, userId, runId, stepIndex, position: row.position,
      challenge: row.challenge, actionHash, expiresAt: run.deadline, decision: cmd.decision }, cmd.envelope, clock.now);
    if (!signer) deny();
    position = row.position + 1;
    closed = cmd.decision === "REJECTED" || position === orderedApprovers.length;
    const receipt = { userId, position: row.position, decision: cmd.decision,
      challenge: row.challenge, at: clock.now.toISOString(), deviceId: signer.deviceId, keyId: signer.keyId };
    const result = await tx.orderedStepReview.updateMany({
      where: { ...key, challenge: row.challenge, position: row.position, closed: false },
      data: { decisions: [...row.decisions, receipt], position, closed, challenge },
    });
    if (result.count !== 1) deny();
  }
  await tx.activityLog.create({ data: { tenantId, actor: userId, resource: "run", resourceId: runId,
    action: "orderedReview." + (cmd.kind === "select" ? "selected" : cmd.decision),
    details: { stepIndex, planVersion, actionHash, position } } });
  return closed ? { closed } : { closed, position, challenge };
}
