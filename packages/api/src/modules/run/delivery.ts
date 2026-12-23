import { memberCompany } from "../../lib/company-scope";
/**
 * BRA-P1-06-N2 — job owner + insan onaylı teslim.
 *
 * - Owner: koşuya atanan sorumlu insan (nullable düz userId, FK yok). Atama/değiştirme:
 *   ADMIN+ ya da mevcut owner. Hedef kullanıcı aynı kiracıdan olmalı (yabancı → 404).
 * - Teslim onayı: yalnız başarılı terminal koşu (COMPLETED), yalnız bir kez, yalnız owner ya da
 *   ADMIN+. Makbuz/kanıt paketi (JobReceipt) değişmez. Kullanıcı faaliyeti İZLENMEZ.
 * - Yetki: yeni ayrık eylem YOK (rbac.ts değişmez); mevcut ROLE_RANK ile ADMIN+ kontrolü.
 * - Her where kiracıya (Pipeline → Company → tenantId) bağlıdır; yabancı kiracı 404.
 */
import { recordRunConsent } from "../../services/run-consent";
import { prisma, tenantTx } from "../../lib/db";
import { holdAccountOpen, isAccountClosed } from "../../lib/account-closure";
import { AppError } from "../../middleware/error";
import { ROLE_RANK, type AppRole } from "../../lib/rbac";

export interface DeliveryActor {
  tenantId: string;
  userId: string;
  role?: string;
}

const isAdminPlus = (role: string | undefined): boolean =>
  typeof role === "string" &&
  Object.prototype.hasOwnProperty.call(ROLE_RANK, role) &&
  ROLE_RANK[role as AppRole] >= ROLE_RANK.ADMIN;

const canActOnRun = (actor: DeliveryActor, ownerUserId: string | null): boolean =>
  isAdminPlus(actor.role) || (ownerUserId !== null && ownerUserId === actor.userId);

const tenantScope = (actor: { tenantId: string; userId: string }) => ({ pipeline: { company: memberCompany(actor) } });

export async function assignRunOwner(
  actor: DeliveryActor,
  runId: string,
  ownerUserId: string | null,
): Promise<{ id: string; ownerUserId: string | null }> {
  const run = await prisma.run.findFirst({
    where: { id: runId, ...tenantScope(actor) },
    select: { id: true, ownerUserId: true, targetComputerId: true, pipeline: { select: { companyId: true } } },
  });
  if (!run) throw new AppError(404, "Run not found");
  if (!canActOnRun(actor, run.ownerUserId)) throw new AppError(403, "Insufficient permissions");

  // KOD-02: the run waits for its owner's own computer; nobody else's could ever take it.
  if (run.targetComputerId && ownerUserId !== run.ownerUserId) {
    throw new AppError(409, "A run started for one computer keeps its owner.", undefined, "RUN_HAS_COMPUTER");
  }

  if (ownerUserId !== null) {
    const user = await prisma.user.findFirst({
      where: { id: ownerUserId, tenantId: actor.tenantId,
        companyMemberships: { some: { tenantId: actor.tenantId, companyId: run.pipeline.companyId } } },
      select: { id: true },
    });
    // A closed account can look after nothing; the answer does not say that it is closed.
    if (!user || await isAccountClosed(actor.tenantId, user.id)) throw new AppError(404, "User not found");
  }

  await tenantTx(async (tx) => {
    // Again under a lock: a closing in the same moment is either seen here, or waits and then stops this run too.
    if (ownerUserId !== null && !await holdAccountOpen(tx, actor.tenantId, ownerUserId)) throw new AppError(404, "User not found");
    const r = await tx.run.updateMany({
      where: { id: run.id, ...tenantScope(actor), ownerUserId: run.ownerUserId },
      data: { ownerUserId },
    });
    if (r.count === 0) throw new AppError(409, "Run changed concurrently");
    await recordRunConsent(tx, { tenantId: actor.tenantId, runId: run.id }, actor.userId);
    await tx.activityLog.create({
      data: {
        tenantId: actor.tenantId,
        actor: actor.userId,
        action: "run.owner.assign",
        resource: "run",
        resourceId: run.id,
        details: { previousOwnerUserId: run.ownerUserId, ownerUserId },
      },
    });
  });
  return { id: run.id, ownerUserId };
}

export async function approveRunDelivery(
  actor: DeliveryActor,
  runId: string,
): Promise<{ id: string; deliveryApprovedById: string; deliveryApprovedAt: Date }> {
  const run = await prisma.run.findFirst({
    where: { id: runId, ...tenantScope(actor) },
    select: { id: true, status: true, state: true, ownerUserId: true, deliveryApprovedAt: true },
  });
  if (!run) throw new AppError(404, "Run not found");
  if (!canActOnRun(actor, run.ownerUserId)) throw new AppError(403, "Insufficient permissions");
  if (run.deliveryApprovedAt) throw new AppError(409, "Delivery already approved");
  if (run.status !== "COMPLETED" || (run.state != null && run.state !== "COMPLETED")) {
    throw new AppError(409, "Run is not a successfully completed run");
  }

  const at = new Date();
  await tenantTx(async (tx) => {
    // CAS: yarışta ikinci onay count 0 alır.
    const r = await tx.run.updateMany({
      where: { id: run.id, ...tenantScope(actor), ownerUserId: run.ownerUserId, status: "COMPLETED", deliveryApprovedAt: null },
      data: { deliveryApprovedById: actor.userId, deliveryApprovedAt: at },
    });
    if (r.count === 0) throw new AppError(409, "Delivery already approved or run not completed");
    await tx.activityLog.create({
      data: {
        tenantId: actor.tenantId,
        actor: actor.userId,
        action: "run.delivery.approve",
        resource: "run",
        resourceId: run.id,
        details: { ownerUserId: run.ownerUserId },
      },
    });
  });
  return { id: run.id, deliveryApprovedById: actor.userId, deliveryApprovedAt: at };
}
