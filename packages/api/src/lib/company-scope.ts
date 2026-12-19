import { prisma } from "./db";
import { AppError } from "../middleware/error";

type Actor = { tenantId: string; userId: string };

// Combine with the resource lookup. Tenant role never substitutes for membership.
export function memberCompany({ tenantId, userId }: Actor) {
  if (!tenantId || !userId) throw new AppError(401, "Not authenticated");
  return { tenantId, members: { some: { tenantId, userId } } };
}

// For legacy records with a scalar companyId and no Prisma relation.
export async function memberCompanyIds(actor: Actor) {
  const rows = await prisma.company.findMany({ where: memberCompany(actor), select: { id: true } });
  return rows.map(row => row.id);
}

export async function requireMemberCompany(id: string, actor: Actor) {
  const company = await prisma.company.findFirst({ where: { id, ...memberCompany(actor) }, select: { id: true } });
  if (!company) throw new AppError(404, "Company not found");
}
