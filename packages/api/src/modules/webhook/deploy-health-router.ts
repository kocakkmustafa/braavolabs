/**
 * KOD-13 / KOD-04 over HTTP, mounted at /companies. Everything answers 404 while
 * DEPLOY_HEALTH_CORRELATION is off. Reading and reporting a repair round: any member of the company.
 * The addresses the platform may look at: administrators (repo:manage).
 */
import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { memberCompany, requireMemberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { requirePermission } from "../../middleware/require-permission";
import { configSwap } from "../company/config-swap";
import { deployHealthCorrelationEnabled } from "./deploy-health";
import { PROBES_KEY, ProbesSchema } from "./deploy-probe";
import { deployHealthPage } from "./deploy-health-view";
import { recordRepairRound, RepairRoundSchema } from "./repair-rounds";

export const deployHealthRouter = Router();

const enabled = () => { if (!deployHealthCorrelationEnabled()) throw new AppError(404, "Not found"); };

deployHealthRouter.get("/:id/deploy-health", authMiddleware, async (req, res, next) => {
  try {
    enabled();
    const auth = req.auth!;
    await requireMemberCompany(req.params.id, auth);
    const { before } = z.object({ before: z.string().min(1).max(100).optional() }).parse(req.query);
    const page = await deployHealthPage(prisma, { tenantId: auth.tenantId, companyId: req.params.id }, before);
    if (!page) throw new AppError(400, "Unknown record in before");
    res.json(page);
  } catch (err) { next(err); }
});

deployHealthRouter.post("/:id/repair-rounds", authMiddleware, async (req, res, next) => {
  try {
    enabled();
    const auth = req.auth!;
    await requireMemberCompany(req.params.id, auth);
    const round = RepairRoundSchema.parse(req.body ?? {});
    const status = await recordRepairRound(prisma, { tenantId: auth.tenantId, companyId: req.params.id, userId: auth.userId }, round);
    if (status === "conflict") throw new AppError(409, "Another round was reported under this id");
    if (status === "full") throw new AppError(429, "Too many repair rounds for this pull request");
    res.status(status === "recorded" ? 201 : 200).json({ status });
  } catch (err) { next(err); }
});

// Before the permission check: while the switch is off nobody learns that this path exists.
const switchedOn: RequestHandler = (_req, _res, next) => { try { enabled(); next(); } catch (err) { next(err); } };

deployHealthRouter.put("/:id/deploy-health/probes", authMiddleware, switchedOn, requirePermission("repo:manage"), async (req, res, next) => {
  try {
    const auth = req.auth!;
    const id = String(req.params.id);
    const { probes } = ProbesSchema.parse(req.body ?? {});
    for (let attempt = 0; attempt < 3; attempt++) {
      const saved = await tenantTx(async (tx) => {
        const company = await tx.company.findFirst({ where: { id, ...memberCompany(auth) }, select: { id: true, config: true, updatedAt: true } });
        if (!company) throw new AppError(404, "Company not found");
        if (company.config !== null && (typeof company.config !== "object" || Array.isArray(company.config))) throw new AppError(409, "The company settings cannot be read");
        const swap = configSwap({ ...company, tenantId: auth.tenantId }, { ...company.config, [PROBES_KEY]: probes });
        const result = await tx.company.updateMany({ where: { ...memberCompany(auth), ...swap.where }, data: swap.data });
        if (result.count !== 1) return false;
        await tx.activityLog.create({ data: { tenantId: auth.tenantId, actor: auth.userId, action: "company.deploy_probes.update",
          resource: "company", resourceId: company.id, details: { probes } } });
        return true;
      });
      if (saved) { res.json({ probes }); return; }
    }
    throw new AppError(409, "Company was modified concurrently; retry");
  } catch (err) { next(err); }
});
