import type { Prisma } from "@prisma/client";
import { currentOwner } from "../../lib/run-loop-store";

type Tx = Prisma.TransactionClient;

// Lock order of every Telegram transaction of the runtime role: tenant, company, membership and
// user, then link, update and consent. Deleting or closing an account goes the same way, so
// neither can hold what the other already waits for. KEY SHARE lets ordinary updates through and
// waits only for writers that lock the row FOR UPDATE.
export async function holdTenant(tx: Tx, tenantId: string): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM tenants WHERE id = ${tenantId} FOR KEY SHARE`).length === 1;
}

/**
 * As holdTenant, but only one caller of a tenant at a time. For a transaction that shares the company row first and
 * writes it later (a template install under the schedule policy): two of them would each wait for the other's share.
 * NO KEY UPDATE still lets every row through that only points to the tenant (activity, runs).
 */
export async function holdTenantAlone(tx: Tx, tenantId: string): Promise<boolean> {
  return (await tx.$queryRaw<unknown[]>`SELECT 1 FROM tenants WHERE id = ${tenantId} FOR NO KEY UPDATE`).length === 1;
}

/**
 * Holds the tenant and the company through commit. Every way to add or promote an OWNER of an
 * existing company first locks the company FOR UPDATE (company/members.ts, user/owner-transfer.ts),
 * so a new OWNER row waits for the caller too, not only a change to the current one.
 */
export async function holdCompany(tx: Tx, tenantId: string, companyId: string): Promise<boolean> {
  return await holdTenant(tx, tenantId) && (await tx.$queryRaw<unknown[]>`
    SELECT 1 FROM companies WHERE id = ${companyId} AND tenant_id = ${tenantId} FOR KEY SHARE`).length === 1;
}

/**
 * Holds every agent of the company as it is through commit: an edit or a removal waits. For a yes that named who does
 * the work, while another connection makes the job. After holdCompany, like everything here.
 */
export async function holdAgents(tx: Tx, tenantId: string, companyId: string): Promise<void> {
  await tx.$queryRaw`SELECT 1 FROM agents a JOIN companies c ON c.id = a.company_id
    WHERE c.id = ${companyId} AND c.tenant_id = ${tenantId} ORDER BY a.id FOR SHARE OF a`;
}

/** The company this user alone owns, when it is the only one they own; not locked. */
export async function onlyOwnedCompany(tx: Tx, tenantId: string, userId: string): Promise<string | null> {
  const owned = await tx.companyMember.findMany({ where: { tenantId, userId, role: "OWNER" }, select: { companyId: true }, take: 2 });
  return owned.length === 1 ? owned[0].companyId : null;
}

/** Whether this user is the sole OWNER of the company now; not locked. */
export async function onlyOwner(tx: Tx, tenantId: string, companyId: string, userId: string): Promise<boolean> {
  const owners = await tx.companyMember.findMany({ where: { tenantId, companyId, role: "OWNER" }, select: { userId: true }, take: 2 });
  return owners.length === 1 && owners[0].userId === userId;
}

/** True when `userId` is the sole OWNER, with everything above held through commit. */
export async function holdOwner(tx: Tx, tenantId: string, companyId: string, userId: string): Promise<boolean> {
  return await holdCompany(tx, tenantId, companyId) && await currentOwner(tx, tenantId, companyId) === userId;
}
