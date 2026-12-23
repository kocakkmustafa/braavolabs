/**
 * BRA-P1-06-N1 — şirket üyeleri (CompanyMember: OWNER | MEMBER).
 *
 * Üst companyRouter güncel şirket üyeliğini doğrular.
 * Gözetim yok: liste yalnız kimlik/ad/e-posta/rol/oluşturma tarihi döner; faaliyet,
 * son görülme ya da kullanım alanı yoktur.
 *
 * Yetki: okuma = kimliği doğrulanmış şirket üyesi; yazma ayrıca requirePermission("billing:budget")
 * (ADMIN+). Kurucu kararı (2026-11-15) gereği rbac.ts'e yeni eylem EKLENMEDİ; üye yönetimi için
 * ayrı bir eylem yok, bu yüzden mevcut şirket-kapsamlı ADMIN kapısı (şirket bütçe ucu) yeniden
 * kullanılır. Kapı değişirse bu uçlar da değişir — ayrık eylem gerekirse ayrı karar ister.
 *
 * Kurallar: tenantId her where'de; yabancı tenant şirket/kullanıcı 404; aynı kullanıcı iki kez
 * eklenemez (409); şirkette en az 1 OWNER kalır (son OWNER silinemez/düşürülemez, 409); her yazma
 * activity_log'a yazılır. Yazmalar tenantTx içinde, şirket satırı FOR UPDATE kilitli (eşzamanlı
 * iki "son OWNER" değişimi yarışamaz).
 */
import { roleCan } from "../../lib/rbac";
import { Router } from "express";
import { z } from "zod";
import { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { closedUserIds } from "../../lib/account-closure-ledger";
import { AppError } from "../../middleware/error";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { revokeKnowledgeMember } from "../memory/knowledge-selection-hooks";
import { holdTenant } from "../telegram/ownership";

const ROLES = ["OWNER", "MEMBER"] as const;
const addSchema = z.object({ userId: z.string().min(1), role: z.enum(ROLES).default("MEMBER") }).strict();
const roleSchema = z.object({ role: z.enum(ROLES) }).strict();

export interface PublicMember {
  userId: string;
  name: string | null;
  email: string;
  role: (typeof ROLES)[number];
  createdAt: Date;
}

function toPublic(m: any): PublicMember {
  return { userId: m.userId, name: m.user?.name ?? null, email: m.user?.email, role: m.role, createdAt: m.createdAt };
}

async function lockCompany(tx: any, companyId: string, tenantId: string, userId: string): Promise<void> {
  // Tenant before company, as closing an account does: the rows written below need the tenant too.
  await holdTenant(tx, tenantId);
  const rows = (await tx.$queryRaw`SELECT id FROM companies WHERE id = ${companyId} AND tenant_id = ${tenantId} FOR UPDATE`) as unknown[];
  if (!rows || rows.length === 0) throw new AppError(404, "Company not found");
  // A removal may have committed while this writer waited on the company lock.
  const actor = await tx.companyMember.findFirst({ where: { companyId, tenantId, userId }, select: { id: true } });
  if (!actor) throw new AppError(404, "Company not found");
  const current = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { role: true } });
  if (!current || !roleCan(current.role, "billing:budget")) throw new AppError(403, "Insufficient permissions");
}

async function assertNotLastOwner(tx: any, companyId: string, tenantId: string, leavingUserId: string): Promise<void> {
  // A closed account cannot look after the company, so it does not count.
  const closed = await closedUserIds(tx, tenantId);
  const owners = await tx.companyMember.count({
    where: { companyId, tenantId, role: "OWNER", ...(closed.length ? { userId: { notIn: closed } } : {}) },
  });
  if (owners <= (closed.includes(leavingUserId) ? 0 : 1)) throw new AppError(409, "A company must keep at least one OWNER");
}

export const companyMembersRouter = Router({ mergeParams: true });
// Üst companyRouter da authMiddleware uygular; census dosya içi işaret ister (çift doğrulama zararsız).
companyMembersRouter.use(authMiddleware);

companyMembersRouter.get("/", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const companyId = (req.params as any).id as string;
    const company = await prisma.company.findFirst({ where: { id: companyId, tenantId }, select: { id: true } });
    if (!company) throw new AppError(404, "Company not found");
    const rows = await prisma.companyMember.findMany({
      where: { companyId, tenantId },
      orderBy: { createdAt: "asc" },
      select: { userId: true, role: true, createdAt: true, user: { select: { name: true, email: true } } },
    });
    res.json({ members: rows.map(toPublic) });
  } catch (err) { next(err); }
});

companyMembersRouter.post("/", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const body = addSchema.parse(req.body ?? {});
    const tenantId = req.auth!.tenantId;
    const companyId = (req.params as any).id as string;
    const created = await tenantTx(async (tx: any) => {
      await lockCompany(tx, companyId, tenantId, req.auth!.userId);
      const user = await tx.user.findFirst({ where: { id: body.userId, tenantId }, select: { id: true, name: true, email: true } });
      if (!user) throw new AppError(404, "User not found");
      const dup = await tx.companyMember.findFirst({ where: { companyId, userId: user.id, tenantId }, select: { id: true } });
      if (dup) throw new AppError(409, "User is already a member of this company");
      // The answer does not say that the account is closed.
      if ((await closedUserIds(tx, tenantId)).includes(user.id)) throw new AppError(404, "User not found");
      const m = await tx.companyMember.create({
        data: { tenantId, companyId, userId: user.id, role: body.role, createdById: req.auth!.userId },
        select: { userId: true, role: true, createdAt: true },
      });
      await tx.activityLog.create({
        data: { tenantId, actor: req.auth!.userId, action: "company.member.add", resource: "company", resourceId: companyId, details: { userId: user.id, role: body.role } },
      });
      return { ...m, user: { name: user.name, email: user.email } };
    });
    res.status(201).json(toPublic(created));
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return next(new AppError(409, "User is already a member of this company"));
    next(err);
  }
});

companyMembersRouter.patch("/:userId", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const body = roleSchema.parse(req.body ?? {});
    const tenantId = req.auth!.tenantId;
    const companyId = (req.params as any).id as string;
    const userId = req.params.userId;
    const out = await tenantTx(async (tx: any) => {
      await lockCompany(tx, companyId, tenantId, req.auth!.userId);
      const m = await tx.companyMember.findFirst({
        where: { companyId, userId, tenantId },
        select: { id: true, role: true, createdAt: true, user: { select: { name: true, email: true } } },
      });
      if (!m) throw new AppError(404, "Member not found");
      if (m.role !== body.role) {
        if (m.role === "OWNER") await assertNotLastOwner(tx, companyId, tenantId, userId);
        else if ((await closedUserIds(tx, tenantId)).includes(userId)) throw new AppError(409, "This member cannot become an OWNER");
        await tx.companyMember.updateMany({ where: { id: m.id, companyId, tenantId }, data: { role: body.role } });
        await tx.activityLog.create({
          data: { tenantId, actor: req.auth!.userId, action: "company.member.role_update", resource: "company", resourceId: companyId, details: { userId, from: m.role, to: body.role } },
        });
      }
      return { userId, role: body.role, createdAt: m.createdAt, user: m.user, changed: m.role !== body.role };
    });
    // BRA-532: a changed role (demotion included) ends this member's document selections.
    if (out.changed) revokeKnowledgeMember({ tenantId, userId }, companyId);
    const { changed: _changed, ...updated } = out;
    res.json(toPublic(updated));
  } catch (err) { next(err); }
});

companyMembersRouter.delete("/:userId", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const companyId = (req.params as any).id as string;
    const userId = req.params.userId;
    await tenantTx(async (tx: any) => {
      await lockCompany(tx, companyId, tenantId, req.auth!.userId);
      const m = await tx.companyMember.findFirst({ where: { companyId, userId, tenantId }, select: { id: true, role: true } });
      if (!m) throw new AppError(404, "Member not found");
      if (m.role === "OWNER") await assertNotLastOwner(tx, companyId, tenantId, userId);
      await tx.companyMember.deleteMany({ where: { id: m.id, companyId, tenantId } });
      await tx.activityLog.create({
        data: { tenantId, actor: req.auth!.userId, action: "company.member.remove", resource: "company", resourceId: companyId, details: { userId, role: m.role } },
      });
    });
    // BRA-532: after commit, the removed member's document selections end.
    revokeKnowledgeMember({ tenantId, userId }, companyId);
    res.json({ success: true });
  } catch (err) { next(err); }
});
