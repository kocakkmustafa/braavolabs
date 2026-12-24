import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { readWorkSession } from "../../lib/work-session";
import { liveProposal } from "./proposal-run";

type Actor = { tenantId: string; userId: string };
type Attempt = Actor & { runId: string; stepId: string; attempt: Date; sessionId: string; revision: number };
// Internal dispatcher boundary only. A future authenticated execution transport
// must supply BOTH host identifiers independently of any message body. Neither
// pairing nor a review is such a transport. No public assignment/ack route.
type Channel = Actor & { computerId: string; connectionId: string };
type Tx = Prisma.TransactionClient;
const uuid = z.string().uuid();
const validChannel = (c: Channel) => Boolean(c?.tenantId && c.userId && uuid.safeParse(c.computerId).success &&
  uuid.safeParse(c.connectionId).success);
export const enabled = () => process.env.RUN_EXECUTION_HOST === "true" && process.env.COMPUTER_ASSIGNMENTS === "true";

export async function current(tx: Tx, a: Attempt, renew = false) {
  const { tenantId, userId, runId, stepId, attempt, sessionId, revision } = a;
  const membership = await readWorkSession(tx, { tenantId, userId }, runId);
  if (!membership || membership.closed || membership.sessionId !== sessionId ||
      (renew ? membership.revision < revision : membership.revision !== revision) ||
      !Number.isSafeInteger(membership.revision)) return false;
  const rows = await tx.$queryRaw<{ id: string; started_at: Date }[]>`
    SELECT s.id, s.started_at FROM run_steps s
    JOIN runs r ON r.id = s.run_id
    JOIN work_sessions w ON w.id = ${sessionId}::uuid AND w.tenant_id = r.tenant_id
    JOIN companies c ON c.id = r.workspace_id AND c.tenant_id = r.tenant_id
    WHERE r.tenant_id = ${tenantId} AND r.owner_user_id = ${userId}
      AND r.id = ${runId} AND r.status = 'RUNNING' AND r.completed_at IS NULL
      AND (r.state IS NULL OR r.state = 'RUNNING') AND c.status = 'ACTIVE'
      AND w.revision = ${membership.revision} AND NOT w.closed
      AND s.status = 'RUNNING' AND s.completed_at IS NULL
    FOR SHARE OF r,s,w`;
  // BIL-02: an action an agent asked for ends with the step that asked for it.
  if (!await liveProposal(tx, { tenantId, userId }, runId)) return false;
  return rows.length === 1 && rows[0].id === stepId && rows[0].started_at?.getTime() === attempt.getTime()
    ? membership.revision : false;
}

export function scoped<T>(tenantId: string, work: (tx: Tx) => Promise<T>) {
  return runWithTenant(tenantId, () => tenantTx(work, { isolationLevel: "RepeatableRead" }));
}

// Reservation alone never yields a visible computer. No reassignment, even
// after timeout or ambiguous dispatch. This records location, not permission.
export async function reserveComputer(a: Attempt, channel: Channel) {
  if (!enabled() || !validChannel(channel) || a.tenantId !== channel.tenantId || a.userId !== channel.userId) return null;
  return scoped(a.tenantId, tx => reserveIn(tx, a, channel));
}

// Same reservation inside a caller transaction (executor-dispatch.ts holds
// the executor credential lock in that transaction).
export async function reserveIn(tx: Tx, a: Attempt, channel: Channel) {
  if (!enabled() || !validChannel(channel) || a.tenantId !== channel.tenantId || a.userId !== channel.userId) return null;
  const { computerId, connectionId } = channel;
  {
    if (!await current(tx, a)) return null;
    // BIL-02: a proposed action belongs to the one computer it was written for.
    const proposal = await liveProposal(tx, a, a.runId);
    if (!proposal || (proposal !== "other" && proposal.computerId !== null && proposal.computerId !== computerId)) return null;
    const [row] = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO execution_assignments
        (tenant_id,user_id,run_id,step_id,attempt,session_id,revision,computer_id,connection_id,expires_at)
      VALUES (${a.tenantId},${a.userId},${a.runId},${a.stepId},${a.attempt.toISOString()}::timestamptz,${a.sessionId}::uuid,
        ${a.revision},${computerId}::uuid,${connectionId}::uuid,clock_timestamp()+interval '15 seconds')
      ON CONFLICT DO NOTHING RETURNING id`;
    return row?.id ?? null;
  }
}

export async function reportComputer(channel: Channel, id: string, sequence: number, event: "running" | "end") {
  if (!enabled() || !validChannel(channel) || !uuid.safeParse(id).success || !Number.isSafeInteger(sequence) || sequence < 1 ||
      (event !== "running" && event !== "end")) return false;
  return scoped(channel.tenantId, tx => reportIn(tx, channel, id, sequence, event));
}

export async function reportIn(tx: Tx, channel: Channel, id: string, sequence: number, event: "running" | "end") {
  if (!enabled() || !validChannel(channel) || !uuid.safeParse(id).success || !Number.isSafeInteger(sequence) || sequence < 1 ||
      (event !== "running" && event !== "end")) return false;
  const { tenantId, userId, computerId, connectionId } = channel;
  {
    const a = await tx.executionAssignment.findFirst({ where: { tenantId, userId, computerId, connectionId, id } });
    if (!a || a.ended) return false;
    if (event === "end") {
      return (await tx.executionAssignment.updateMany({ where: { tenantId, id, ended: false }, data: endedBy("computer") })).count === 1;
    }
    if (a.sequence + 1n !== BigInt(sequence)) return false;
    // Progress writes advance the session. Only a new authenticated report
    // can rebind the same live attempt to that newer revision.
    const revision = await current(tx, { ...a, revision: Number(a.revision) }, true);
    if (!revision) return false;
    return (await tx.$executeRaw`
      UPDATE execution_assignments SET revision = ${revision}, sequence = ${sequence}, expires_at = clock_timestamp()+interval '15 seconds'
      WHERE tenant_id = ${tenantId} AND id = ${id}::uuid AND NOT ended
        AND sequence = ${sequence - 1} AND expires_at > clock_timestamp()`) === 1;
  }
}

/** Why an assignment ended. The database triggers write "run" and "step" themselves; null in the
 * table means that it was not recorded. An ended assignment never gets another reason. */
export type EndedReason = "computer" | "settled" | "revoked" | "lease" | "run" | "step";
export const endedBy = (endedReason: EndedReason) => ({ ended: true, endedReason });

/** The runs with an assignment, in any state, for one of these exact step attempts. The value is false once it has
 * ended or its lease has run out: then it cannot prove the computer. Throws when it cannot be read. */
export async function assignedRuns(tenantId: string, attempts: readonly { runId: string; stepId: string; attempt: Date }[]) {
  const found = new Map<string, boolean>();
  if (!attempts.length) return found;
  const id = (a: { runId: string; stepId: string; attempt: Date }) => JSON.stringify([a.runId, a.stepId, a.attempt.getTime()]);
  const asked = new Set(attempts.map(id));
  const rows = await scoped(tenantId, tx => tx.executionAssignment.findMany({
    where: { tenantId, stepId: { in: attempts.map(a => a.stepId) }, attempt: { in: attempts.map(a => a.attempt) } },
    select: { runId: true, stepId: true, attempt: true, ended: true, expiresAt: true },
  }));
  const now = Date.now();
  for (const r of rows.filter(r => asked.has(id(r)))) {
    found.set(r.runId, found.get(r.runId) === true || (!r.ended && now < r.expiresAt.getTime()));
  }
  return found;
}

/** The work session of the actor's own run, without its costs. Null when it cannot be read. */
export async function attemptSession(actor: Actor, runId: string) {
  try {
    return await scoped(actor.tenantId, tx => readWorkSession(tx, actor, runId));
  } catch { return null; }
}

type Snapshot = { id: string; status: string; steps: { id: string; status: string; startedAt: Date | null }[] };
export async function computerLocation(actor: Actor, run: Snapshot, session?: {
  sessionId: string; revision: number; closed: boolean;
} | null) {
  if (!enabled() || !session || session.closed || run.status !== "RUNNING") return null;
  const active = run.steps.filter(s => s.status === "RUNNING");
  const step = active[0];
  if (active.length !== 1 || !step?.startedAt) return null;
  const { tenantId, userId } = actor;
  const { sessionId, revision } = session;
  const runId = run.id, stepId = step.id, attempt = step.startedAt;
  try {
    return await scoped(tenantId, async tx => {
      if (!await current(tx, { tenantId, userId, sessionId, revision, runId, stepId, attempt })) return null;
      const [row] = await tx.$queryRaw<{ computer: string; ttl: number }[]>`
        SELECT right(computer_id::text, 12) AS computer,
          floor(extract(epoch FROM (expires_at-clock_timestamp()))*1000)::int AS ttl
        FROM execution_assignments WHERE tenant_id = ${tenantId} AND user_id = ${userId}
          AND run_id = ${runId} AND step_id = ${stepId} AND attempt = ${attempt.toISOString()}::timestamptz
          AND session_id = ${sessionId}::uuid AND revision = ${revision}
          AND sequence > 0 AND NOT ended AND expires_at > clock_timestamp()`;
      if (!row || row.ttl <= 0 || row.ttl > 15000) return null;
      return { executionHost: "computer", executionAssignment: {
        runId, stepId, startedAt: attempt.toISOString(), sessionId, revision, computer: row.computer, ttlMs: row.ttl,
      } };
    });
  } catch { return null; }
}
