import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { AppError } from "../middleware/error";

type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
const unavailable = () => new AppError(404, "Work session unavailable");
export const sessionsEnabled = () => process.env.WORK_SESSIONS === "true";
export const sessionIdSchema = z.string().uuid().transform(id => id.toLowerCase());

export function sessionRequest(value: unknown) {
  if (value === undefined) return;
  if (!sessionsEnabled()) throw unavailable();
  return sessionIdSchema.parse(value);
}

async function authorize(tx: Tx, actor: Actor, companyId: string, active: boolean) {
  if (!sessionsEnabled()) throw unavailable();
  const [member] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM company_members m
    JOIN companies c ON c.id = m.company_id AND c.tenant_id = m.tenant_id
    JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    WHERE m.company_id = ${companyId} AND m.tenant_id = ${actor.tenantId}
      AND m.user_id = ${actor.userId} AND m.role IN ('MEMBER','OWNER')
      AND (NOT ${active} OR c.status = 'ACTIVE') FOR SHARE OF c,m,u`;
  if (!member) throw unavailable();
}

export async function changeWorkSession(tx: Tx, actor: Actor, companyId: string, closeId?: string) {
  await authorize(tx, actor, companyId, !closeId);
  const scope = { tenantId: actor.tenantId, companyId, ownerId: actor.userId };
  let changed = true;
  if (closeId) {
    const result = await tx.workSession.updateMany({
      where: { ...scope, id: closeId, closed: false },
      data: { closed: true, revision: { increment: 1 } },
    });
    changed = result.count === 1;
  }
  const row = closeId
    ? await tx.workSession.findFirst({ where: { ...scope, id: closeId } })
    : await tx.workSession.create({ data: scope });
  if (!row) throw unavailable();
  if (changed) await tx.activityLog.create({ data: {
    tenantId: actor.tenantId, actor: actor.userId, resource: "work_session", resourceId: row.id,
    action: closeId ? "work_session.close" : "work_session.open",
  } });
  return { sessionId: row.id, revision: Number(row.revision), closed: row.closed };
}

// Immediately before the manual insert. The DB trigger consumes the marker
// once, validates the pipeline and records membership in the same transaction.
export async function joinWorkSession(tx: Tx, actor: Actor, companyId: string, id: string) {
  await authorize(tx, actor, companyId, true);
  const [row] = await tx.$queryRaw<{ closed: boolean }[]>`
    SELECT closed FROM work_sessions WHERE id = ${id}::uuid
      AND tenant_id = ${actor.tenantId} AND company_id = ${companyId}
      AND owner_id = ${actor.userId} AND schedule_pipeline_id IS NULL FOR UPDATE`;
  if (!row) throw unavailable();
  if (row.closed) throw new AppError(409, "Work session closed");
  await tx.$queryRaw`SELECT set_config('app.work_session', ${id}, true)`;
}

export async function checkSessionReplay(tx: Tx, actor: Actor, companyId: string, runId: string, requested?: string) {
  const link = await tx.workSessionRun.findUnique({ where: { runId } });
  if (!link && !requested) return;
  if (!requested || link?.sessionId !== requested) throw new AppError(409, "Work session conflict");
  const session = await readWorkSession(tx, actor, runId);
  if (!session || session.companyId !== companyId || session.sessionId !== requested) throw unavailable();
}

// Call inside the same repeatable-read tenant transaction as the receipt
// query. A validated link alone cannot prove all attempts were accounted for.
export async function readWorkSession(tx: Tx, actor: Actor, runId: string) {
  if (!sessionsEnabled()) return null;
  const { tenantId, userId: ownerId } = actor;
  const session = await tx.workSession.findFirst({
    where: { tenantId, ownerId, members: { some: { runId, tenantId } } },
    select: { id: true, companyId: true, revision: true, closed: true,
      members: { orderBy: { runId: "asc" }, select: { runId: true, tenantId: true } } },
  });
  if (!session || session.members.some(m => m.tenantId !== tenantId)) return null;
  const { companyId, closed } = session;
  try {
    await authorize(tx, actor, companyId, false);
  } catch (err) {
    if (err instanceof AppError) return null;
    throw err;
  }
  const count = await tx.run.count({ where: {
    tenantId, workspaceId: companyId, ownerUserId: ownerId,
    pipeline: { companyId, company: { tenantId } },
    id: { in: session.members.map(m => m.runId) },
  } });
  if (count !== session.members.length) return null;
  return { sessionId: session.id, companyId, closed, revision: Number(session.revision),
    runIds: session.members.map(m => m.runId), complete: false as const };
}
