/**
 * AJS-09 (BRA-416): a person's approval as one kind of gate between work stages.
 *
 * A step whose `config.approveBefore` is set asks a person before its whole stage starts (steps with the same `order`
 * start together, one approval opens them all). On the first stage it approves the plan, on the last one the delivery:
 * the stage that sends, publishes or hands over runs only after somebody has seen what came before it.
 *
 * It is the approval of step-approval.ts and nothing beside it: one row in `approvals` (SPEND, gate "step"), decided in
 * the same inbox through POST /approvals/:id/decide (who may decide, seat, membership, expiry, Stop, two decisions at
 * once), spent by `consumeGrant`. A refusal ends the run, as for every other approval.
 *
 * The approval is bound to the whole stored plan, the run and its input, the attempt (each /retry), every result of
 * the earlier stages and the agents of this stage and the later ones. A change of one of them makes it worthless: a
 * changed plan ends the run (the pin of milestone-evidence.ts), anything else asks again.
 *
 * Only the runner asks, once per job and stage, before any step of the stage. A spent approval keeps its stage open for
 * the same content until it expires, so a job that is delivered again or a step that waited for a tool approval does not
 * ask twice; a retry is another attempt and asks again.
 *
 * MILESTONE_EVIDENCE_GATE (default OFF) switches it together with the milestones. OFF: nothing is read or written.
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { notifyTenantUsers } from "../../services/push";
import { canonicalize, computeActionHash, consumeGrant, isExactActionApprovalEnabled, waitingStamp, type ExactAction } from "../approval/exact-action";
import { askedAgainMark, closeFallen } from "../approval/decider-right";
import { grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { nonExecutableRun } from "../run/anchor-run";
import { AppError } from "../../middleware/error";
import { lockRun } from "../run/lock";
import { transitionRun } from "../run/transition";
import { inRunnerOrder, isApproveBeforeStep, isMilestoneEvidenceGateEnabled, milestonePlanSha256 } from "./milestone-evidence";
import { reviewedAgent, type ReviewedAgent } from "./ordered-review";
import { stepAgent } from "./step-agent";

type Agent = ReviewedAgent & { role: string; name: string };
type Stored = ReturnType<typeof inRunnerOrder>;

export const STAGE_NOT_APPROVED = "A person approves this stage before it starts, and only its run can ask for that; start a new run.";

/** Is the step at this position in a stage that a person approves first? Switch OFF: never. A plan that cannot be read: yes. */
export function stageNeedsApproval(steps: unknown, stepIndex: number): boolean {
  if (!isMilestoneEvidenceGateEnabled()) return false;
  if (!Array.isArray(steps)) return true;
  const stored = inRunnerOrder(steps);
  const order = stored[stepIndex]?.order;
  return stored.some((s) => s.order === order && isApproveBeforeStep(s.def?.config));
}

/**
 * What a person saves is what the runner reads: a gate is `true` or `false`, and only in a plan whose stages can wait.
 * Switch OFF: everything is taken as before. A value that came another way still counts as set (milestone-evidence.ts).
 */
export function assertGatesCanBeKept(steps: ReadonlyArray<{ name: string; config?: Record<string, unknown> }> | undefined, pipelineType: string): void {
  if (!isMilestoneEvidenceGateEnabled() || !steps) return;
  for (const step of steps) {
    const { name, config } = step ?? {};
    for (const key of ["milestone", "approveBefore"] as const) {
      const value = config && typeof config === "object" && !Array.isArray(config) ? config[key] : undefined;
      if (value === undefined || value === false) continue;
      if (value !== true) throw new AppError(422, `Step "${String(name).slice(0, 80)}": ${key} must be true or false.`, undefined, "stage_gate_invalid");
      if (pipelineType === "HIERARCHICAL") {
        throw new AppError(422, "Milestones and approvals before a stage work only in a pipeline that runs its steps in order.", undefined, "stage_gate_needs_order");
      }
    }
  }
}

export type StageApprovalResult =
  | { kind: "open" }
  /** The card is there and the run waits for it. */
  | { kind: "waiting"; reason: string }
  /** Stopped or paused meanwhile: the run keeps that state. */
  | { kind: "stopped" }
  | { kind: "refused"; message: string };

const digest = (label: string, value: unknown) =>
  createHash("sha256").update(`stage-approval.${label}.v1\n`).update(canonicalize(value ?? null)).digest("hex");

const nameOf = (s: Stored[number] | undefined) => (typeof s?.def?.name === "string" ? s.def.name : "?");

/** Everything the approval is bound to. */
export function buildStageAction(i: {
  tenantId: string; runId: string; attempt: number; planVersion: number; runInput: unknown;
  stored: Stored; firstIndex: number; earlier: Array<{ stepIndex: number; output: unknown }>; agents: Agent[];
}): ExactAction {
  const order = i.stored[i.firstIndex]!.order;
  const agents = i.stored.filter((s) => s.order >= order).map((s) => {
    const agent = typeof s.def?.agentRole === "string" ? stepAgent(i.agents, s.def.agentRole) : undefined;
    return agent ? reviewedAgent(agent) : null;
  });
  return {
    tenantId: i.tenantId, runId: i.runId, type: "STEP", toolName: `stage:${i.firstIndex}`, amountUsd: null,
    input: {
      gate: "stage", firstIndex: i.firstIndex, attempt: i.attempt, planVersion: i.planVersion,
      plan: milestonePlanSha256(i.stored.map((s) => s.def ?? null)),
      runInput: digest("input", i.runInput),
      earlier: digest("earlier", i.earlier.map((r) => [r.stepIndex, r.output ?? null])),
      agents: digest("agents", agents),
    },
  };
}

/** The stored plan of the run and the action an approval of this stage would be bound to now. No action: the stage is gone. Hold the run lock. */
export async function stageActionNow(tx: Prisma.TransactionClient, tenantId: string, runId: string, firstIndex: number) {
  const run = await tx.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: { status: true, input: true, planVersion: true,
      pipeline: { select: { steps: true, company: { select: { agents: { orderBy: { id: "asc" } } } } } } },
  });
  if (!run) return null;
  const stored = inRunnerOrder(Array.isArray(run.pipeline.steps) ? run.pipeline.steps : []);
  const plan = milestonePlanSha256(stored.map((s) => s.def ?? null));
  if (!stored[firstIndex]) return { status: run.status, stored, plan, action: null };
  const earlier = await tx.runStep.findMany({
    where: { runId, stepIndex: { lt: firstIndex }, status: "COMPLETED", run: { pipeline: { company: { tenantId } } } },
    orderBy: [{ stepIndex: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    select: { stepIndex: true, output: true },
  });
  // Not run.retryCount: a recovery after a crash counts there too, and nobody is asked twice for that.
  const attempt = await tx.activityLog.count({ where: { tenantId, resource: "run", resourceId: runId, action: "run.retry" } });
  const action = buildStageAction({ tenantId, runId, attempt, planVersion: run.planVersion, runInput: run.input,
    stored, firstIndex, earlier, agents: run.pipeline.company.agents as unknown as Agent[] });
  return { status: run.status, stored, plan, action };
}

/** What the card of a stage says. */
export function stageCard(stored: Stored, firstIndex: number) {
  const order = stored[firstIndex]!.order;
  const orders = [...new Set(stored.map((s) => s.order))];
  const number = orders.indexOf(order) + 1;
  const names = stored.filter((s) => s.order === order).map(nameOf);
  const list = names.join(", ").slice(0, 300);
  const title = number === 1 ? `Plan needs your approval before it starts: ${list}`
    : number === orders.length ? `Delivery needs your approval: ${list}`
    : `Stage ${number} needs your approval before it starts: ${list}`;
  const first = stored[firstIndex]!.def;
  return { number, names, title, metadata: { gate: "step", stepIndex: firstIndex, stepName: names[0],
    agentRole: typeof first?.agentRole === "string" ? first.agentRole : null,
    tool: null, risk: null, needsApproval: true, stage: { number, of: orders.length, steps: names } } as Prisma.InputJsonObject };
}

class CannotWait extends Error {}

/** Called by the runner before a stage that needs it, after the milestones of the earlier stages were checked. */
export async function passStageApproval(i: {
  tenantId: string; runId: string; firstIndex: number;
  /** The plan this job runs. Another stored plan is refused: nobody approves one plan and starts another. */
  steps: unknown;
}): Promise<StageApprovalResult> {
  const { tenantId, runId, firstIndex } = i;
  if (nonExecutableRun(runId) || !Array.isArray(i.steps)) return { kind: "refused", message: "This run cannot ask for an approval of its stages." };
  const planned = milestonePlanSha256(inRunnerOrder(i.steps).map((s) => s.def ?? null));
  let asked: { id: string; title: string } | null = null;
  let result: StageApprovalResult;
  try {
    result = await runWithTenant(tenantId, () => tenantTx(async (tx): Promise<StageApprovalResult> => {
      await lockRun(tx, runId, tenantId);
      const now = await stageActionNow(tx, tenantId, runId, firstIndex);
      if (now?.status !== "RUNNING") return { kind: "stopped" };
      const { stored, action } = now;
      if (!action || now.plan !== planned) {
        return { kind: "refused", message: "This pipeline changed while the run was in progress; later stages stay closed. Start a new run instead." };
      }
      return openOrAsk(tx, action, stored, firstIndex, (card) => { asked = card; });
    }, { isolationLevel: "ReadCommitted" }));
  } catch (err) {
    if (!(err instanceof CannotWait)) throw err;
    logger.warn({ runId, firstIndex }, "Stage approval: run could not wait for it");
    return { kind: "refused", message: "The run could not wait for the approval of this stage; nothing was run." };
  }
  const card = asked as { id: string; title: string } | null;
  if (card) {
    notifyTenantUsers(tenantId, "approval", { title: "Approval needed", body: card.title, data: { kind: "approval", id: card.id } }).catch(() => {});
  }
  return result;
}

async function openOrAsk(tx: Prisma.TransactionClient, action: ExactAction, stored: Stored, firstIndex: number,
  asked: (card: { id: string; title: string }) => void): Promise<StageApprovalResult> {
  const { tenantId, runId } = action;
  const actionHash = computeActionHash(action);
  const mine = { runId, tenantId, actionHash };
  // OTO-02: a card that waited has no end, so its spent yes has none either: a question inside the stage may be answered days later.
  const spent = await tx.approval.findFirst({
    where: { ...mine, status: "APPROVED", consumedAt: { not: null }, OR: [{ expiresAt: { gt: new Date() } }, { openEnded: true }] }, select: { id: true },
  });
  if (spent) return { kind: "open" };

  const { number, names, title, metadata } = stageCard(stored, firstIndex);
  const details = { gate: "step", runId, step: names[0], stepIndex: firstIndex, stage: number };
  // As in step-approval.ts: the 30-minute use window belongs to the exact-action switch.
  const useWindow = isExactActionApprovalEnabled();
  const grant = await consumeGrant(tx, mine, useWindow || approvalsWait() ? () => grantClockIn(tx) : new Date(), { useWindow });
  if (grant.ok) {
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.consumed", resource: "approval", resourceId: grant.approvalId, details } });
    return { kind: "open" };
  }

  await closeFallen(tx, action, grant.lapsed ?? []);
  const open = await tx.approval.findFirst({ where: { ...mine, status: "PENDING" }, select: { id: true } });
  if (!open) {
    const card = await tx.approval.create({ data: {
      runId, type: "SPEND", status: "PENDING", description: title,
      metadata: { ...metadata, ...askedAgainMark(grant.lapsed) },
      ...waitingStamp(action),
    } });
    await tx.activityLog.create({ data: { tenantId, actor: "system", action: "approval.requested", resource: "run_step", details: { ...details, approvalId: card.id } } });
    asked({ id: card.id, title });
  }
  const moved = await transitionRun(tx, runId, "NEEDS_APPROVAL", { tenantId, legacyUnchecked: true, onlyIfStatus: ["RUNNING"] });
  if (!moved.ok) throw new CannotWait(); // takes the card back too
  return { kind: "waiting", reason: title };
}
