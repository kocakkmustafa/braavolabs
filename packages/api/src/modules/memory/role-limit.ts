import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { requireEditor } from "./edit";

/**
 * SOH-08: which agent roles of a company may read one memory item (agent-memory.md). On the wire `null` is every role and a
 * list is only these; an empty list is no agent. MEMORY_ROLE_LIMIT opens the setting only: a limit that is stored holds with
 * the switch off too (withMemoryTool in access.ts), so turning it off gives nothing away.
 */
const version = "memory-roles.v1";
const companyId = z.string().min(1).max(200);
const limit = z.array(z.string().min(1).max(1000)).max(200).nullable();
const query = z.strictObject({ companyId });
// `from` is what the person saw. Somebody else's change in between is never written over.
const change = z.strictObject({ version: z.literal(version), companyId, confirmed: z.literal(true), from: limit, to: limit });

type Actor = { tenantId: string; userId: string };
type Tx = Prisma.TransactionClient;
type Limit = z.infer<typeof limit>;

const sorted = (roles: Limit): Limit => roles && [...new Set(roles)].sort();
const same = (a: Limit, b: Limit) => JSON.stringify(a) === JSON.stringify(b);
const stored = (item: { roleLimited: boolean; agentRoles: string[] }): Limit => sorted(item.roleLimited ? item.agentRoles : null);
const unavailable = () => new AppError(404, "Memory unavailable");

function requireSwitch() {
  if (process.env.MEMORY_SAVED_READ !== "true" || process.env.MEMORY_ROLE_LIMIT !== "true") throw unavailable();
}

/** A waiting correction has the limit of its entry and none of its own. */
const settable = (tenantId: string, companyId: string, id: string) => ({
  id, companyId, company: { tenantId },
  OR: [{ status: "APPROVED" }, { status: "CANDIDATE", editParentId: null }],
}) satisfies Prisma.MemoryItemWhereInput;

const roleNames = async (tx: Tx, tenantId: string, companyId: string) =>
  [...new Set((await tx.agent.findMany({ where: { companyId, company: { tenantId } }, select: { role: true } })).map(({ role }) => role))].filter(Boolean).sort();

export async function roleLimit(actor: Actor, id: string, input: unknown) {
  requireSwitch();
  const { companyId } = query.parse(input);
  return tenantTx(async tx => {
    await requireEditor(tx, actor, companyId);
    const item = await tx.memoryItem.findFirst({ where: settable(actor.tenantId, companyId, id), select: { roleLimited: true, agentRoles: true } });
    if (!item) throw unavailable();
    return { version, id, roles: stored(item), companyRoles: await roleNames(tx, actor.tenantId, companyId) };
  });
}

export async function changeRoleLimit(actor: Actor, id: string, body: unknown) {
  requireSwitch();
  const { companyId, ...request } = change.parse(body);
  const { tenantId, userId } = actor;
  const [from, to] = [sorted(request.from), sorted(request.to)];
  return tenantTx(async tx => {
    await requireEditor(tx, actor, companyId);
    // A waiting correction first, then its entry: the order of an approval (consent.ts). PROPOSE waits for the entry (edit.ts),
    // so a correction that is written meanwhile is either in the read below or copies the new limit.
    await tx.$queryRaw`SELECT id FROM memory_items WHERE edit_parent_id = ${id} AND company_id = ${companyId}
      AND status = 'CANDIDATE' ORDER BY id FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM memory_items WHERE id = ${id} AND company_id = ${companyId} FOR UPDATE`;
    const item = await tx.memoryItem.findFirst({ where: settable(tenantId, companyId, id), select: { id: true, updatedAt: true, roleLimited: true, agentRoles: true } });
    if (!item) throw unavailable();
    const before = stored(item);
    if (!same(before, from)) throw new AppError(409, "Roles changed");
    if (!same(before, to)) {
      // A role nobody has is refused, except one that already stands there: its agent may come back.
      const known = new Set([...await roleNames(tx, tenantId, companyId), ...before ?? []]);
      if (to?.some(role => !known.has(role))) throw new AppError(400, "Unknown agent role");
      const waiting = await tx.memoryItem.findMany({
        where: { companyId, company: { tenantId }, editParentId: id, status: "CANDIDATE" }, select: { id: true, updatedAt: true },
      });
      // `updatedAt` stays: a waiting correction is bound to the version of the text, and the text is the same.
      for (const { id: one, updatedAt } of [item, ...waiting]) {
        await tx.memoryItem.updateMany({
          where: { id: one, companyId, company: { tenantId } }, data: { roleLimited: to !== null, agentRoles: to ?? [], updatedAt },
        });
      }
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, resource: "memory", resourceId: id, action: "memory.roles.changed",
        details: { version, companyId, from: before, to },
      } });
    }
    return { version, id, roles: to };
  }, { isolationLevel: "ReadCommitted" });
}
