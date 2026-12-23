import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { sessionsEnabled } from "../../lib/work-session";
import { AppError } from "../../middleware/error";
import { scoped } from "./execution-assignment";
import { executionGrantsRequired } from "./execution-gate";
import { uuidSchema, type Actor } from "./executor-contract";
import { computerTaskInput, computerWork, type Pipe } from "./computer-task";
import { audit, eligibleOwner, executorContractEnabled, guarded } from "./executor-dispatch";

// BRA-447 KOD-02 / BRA-442 MOB-06: a run started for one named computer of its
// owner (computer-target.md). This file adds no authority: what the computer
// does still needs the claim, the dispatch and the phone's execution grant.

/** OFF by default. Without a work session nobody could claim the step, and without
 * grants the effect would reach the computer with no yes from the phone. */
export const computerTargetEnabled = () => process.env.COMPUTER_TARGET === "true" && executorContractEnabled() &&
  sessionsEnabled() && executionGrantsRequired();

/** `computerTask: true` tells the phone to ask for a computer; `computerWork` is what will run there. No field while the switch is off. */
export const computerTaskField = (pipeline: Pipe) =>
  computerTargetEnabled() ? { computerTask: computerTaskInput(pipeline) !== null, computerWork: computerWork(pipeline) } : {};

/** The chosen computer, for the owner of the run only. No field otherwise. */
export const targetField = (actor: Actor, run: { targetComputerId?: string | null; ownerUserId?: string | null }) =>
  computerTargetEnabled() && run.targetComputerId && run.ownerUserId === actor.userId
    ? { targetComputerId: run.targetComputerId } : {};

export type LaunchTarget = { computerId: string; input: Prisma.InputJsonObject; workHash: string };

const changed = () => new AppError(409, "The work of this task was changed. Read it again before starting it.", undefined, "COMPUTER_TASK_CHANGED");

/** What can be told before a quota unit or a transaction is taken. */
export function launchTarget(body: unknown, pipeline: Pipe & { company: { status: string } }): LaunchTarget {
  const { targetComputerId, input: sent, workHash } = (body ?? {}) as { targetComputerId?: unknown; input?: unknown; workHash?: unknown };
  const id = uuidSchema.safeParse(targetComputerId);
  if (!id.success) throw new AppError(400, "Choose the computer for this task.", undefined, "COMPUTER_REQUIRED");
  if (sent !== undefined) throw new AppError(400, "A computer task takes no input: its work is stored in the pipeline.", undefined, "COMPUTER_TASK_INPUT");
  const input = computerTaskInput(pipeline);
  if (!input) throw new AppError(409, "This pipeline is not a computer task.", undefined, "COMPUTER_TASK_REQUIRED");
  if (pipeline.company.status !== "ACTIVE") throw new AppError(409, "The company is not active.", undefined, "COMPANY_NOT_ACTIVE");
  const { hash } = computerWork(pipeline)!;
  if (workHash !== hash) throw changed();
  return { computerId: id.data, input, workHash: hash };
}

/** Inside the launch transaction, with the pipeline row locked: the work is still the one the person read. */
export async function sameWork(tx: Prisma.TransactionClient, actor: Actor, pipeline: { id: string; companyId: string }, target: LaunchTarget) {
  const now = await tx.pipeline.findFirst({ select: { pipelineType: true, steps: true },
    where: { id: pipeline.id, companyId: pipeline.companyId, company: { tenantId: actor.tenantId, status: "ACTIVE" } } });
  if (computerWork(now)?.hash !== target.workHash) throw changed();
}

/** Inside the launch transaction, right before the insert: the computer cannot be revoked until it commits. */
export async function holdTarget(tx: Prisma.TransactionClient, actor: Actor, computerId: string): Promise<void> {
  if (!await eligibleOwner(tx, actor)) {
    throw new AppError(403, "Only an owner or admin with a verified email can start work on a computer.", undefined, "COMPUTER_OWNER_REQUIRED");
  }
  const [row] = await tx.$queryRaw<{ id: string }[]>`
    SELECT computer_id::text AS id FROM executor_credentials
    WHERE computer_id = ${computerId}::uuid AND tenant_id = ${actor.tenantId} AND user_id = ${actor.userId}
      AND revoked_at IS NULL FOR SHARE`;
  // One answer for a revoked, a foreign and an unknown computer.
  if (!row) throw new AppError(409, "This computer is not available.", undefined, "COMPUTER_UNAVAILABLE");
}

const listMax = 100;
const shown = { computerId: true, name: true, app: true, enrolledAt: true } as const;
type Row = { computerId: string; name: string | null; app: string | null; enrolledAt: Date };
const listed = (row: Row) => ({ ...row, enrolledAt: row.enrolledAt.toISOString(), revoked: false as const });

/** The caller's own computers that are not revoked, newest first. Nobody else's, not even for an admin. */
export async function listComputers(actor: Actor) {
  const rows = await scoped(actor.tenantId, tx => tx.executorCredential.findMany({
    where: { tenantId: actor.tenantId, userId: actor.userId, revokedAt: null },
    select: shown, orderBy: [{ enrolledAt: "desc" }, { computerId: "asc" }], take: listMax + 1 }));
  return { computers: rows.slice(0, listMax).map(listed), truncated: rows.length > listMax };
}

// The database allows 1 to 64 characters without control characters or spaces around them. Marks that
// reorder or hide text are refused here as well: the name is what a person chooses by.
const nameBody = z.strictObject({ name: z.string().trim().min(1).refine(n => [...n].length <= 64 &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Surrogate}]/u.test(n) && /[\p{L}\p{N}]/u.test(n)).nullable() });

export async function renameComputer(actor: Actor, computerId: string, body: unknown) {
  const parsed = nameBody.safeParse(body);
  if (!parsed.success || !uuidSchema.safeParse(computerId).success) return null;
  // A second rename or a revoke at the same moment: the answer is "refused", not a fault.
  return guarded(actor.tenantId, async tx => {
    if (!await eligibleOwner(tx, actor)) return null;
    const where = { computerId, tenantId: actor.tenantId, userId: actor.userId, revokedAt: null };
    const done = await tx.executorCredential.updateMany({ where, data: { name: parsed.data.name } });
    if (done.count !== 1) return null;
    await audit(tx, actor, "rename", computerId);
    const row = await tx.executorCredential.findFirst({ where, select: shown });
    return row && listed(row);
  });
}
