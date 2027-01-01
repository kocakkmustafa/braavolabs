/**
 * Growth & Referral Router — Faz 9
 *
 * Referral code generation, tracking, and reward application.
 */

import { Router } from "express";
import { z } from "zod";
import crypto from "crypto";
import { authMiddleware } from "../../middleware/auth";
import { Prisma } from "@prisma/client";
import { prisma, tenantTx } from "../../lib/db";
import { runAsTenantFor } from "../../lib/tenant-context";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";

export const growthRouter = Router();
growthRouter.use(authMiddleware);

/**
 * Generate a unique referral code.
 */
function generateReferralCode(): string {
  return `AICOS-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
}

// GET /api/v1/growth/referral — get or create referral code for current tenant
growthRouter.get("/referral", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    // Find existing active referral code
    let referral = await prisma.referral.findFirst({
      where: {
        referrerTenantId: tenantId,
        referredTenantId: null,
        status: "PENDING",
      },
      orderBy: { createdAt: "desc" },
    });

    // Create one if none exists
    if (!referral) {
      referral = await prisma.referral.create({
        data: {
          referrerTenantId: tenantId,
          referralCode: generateReferralCode(),
        },
      });
    }

    // Get stats
    const stats = await prisma.referral.groupBy({
      by: ["status"],
      where: { referrerTenantId: tenantId },
      _count: true,
    });

    const totalReferred = stats.reduce((sum, s) => sum + s._count, 0);
    const converted = stats.find((s) => s.status === "CONVERTED")?._count ?? 0;

    // Get referred tenants
    const referrals = await prisma.referral.findMany({
      where: {
        referrerTenantId: tenantId,
        status: "CONVERTED",
      },
      orderBy: { convertedAt: "desc" },
      take: 20,
    });

    res.json({
      code: referral.referralCode,
      stats: {
        totalReferred: totalReferred - 1, // Exclude the active pending code
        converted,
        rewardsApplied: referrals.filter((r) => r.rewardApplied).length,
      },
      referrals: referrals.map((r) => ({
        id: r.id,
        referredTenantId: r.referredTenantId,
        convertedAt: r.convertedAt,
        rewardType: r.rewardType,
        rewardApplied: r.rewardApplied,
      })),
    });
  } catch (err) { next(err); }
});

// POST /api/v1/growth/referral/generate — create a new referral code
growthRouter.post("/referral/generate", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    const referral = await prisma.referral.create({
      data: {
        referrerTenantId: tenantId,
        referralCode: generateReferralCode(),
      },
    });

    await prisma.activityLog.create({
      data: {
        tenantId,
        actor: req.auth!.userId,
        action: "growth.referral_created",
        resource: "referral",
        resourceId: referral.id,
      },
    });

    res.status(201).json({
      code: referral.referralCode,
      id: referral.id,
    });
  } catch (err) { next(err); }
});

// POST /api/v1/growth/referral/redeem — redeem a referral code (called by new user)
const redeemSchema = z.object({
  code: z.string().min(1),
});

growthRouter.post("/referral/redeem", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const { code } = redeemSchema.parse(req.body);

    // Find the referral
    const referral = await prisma.referral.findUnique({
      where: { referralCode: code },
    });

    if (!referral) {
      throw new AppError(404, "Referral code not found");
    }

    // A redeem that stopped half-way (referrer rewarded, redeemer not yet) is finished by the
    // same tenant redeeming the same code again; only the redeemer's side runs then.
    const resuming =
      referral.status === "CONVERTED" && referral.referredTenantId === tenantId && !referral.rewardApplied;

    if (referral.status !== "PENDING" && !resuming) {
      throw new AppError(400, "This referral code has already been used");
    }

    if (referral.referrerTenantId === tenantId) {
      throw new AppError(400, "You cannot redeem your own referral code");
    }

    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const periodEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    // Step 1: claim the code and reward the REFERRER. These rows belong to the referrer, and under
    // the restricted runtime role they can only be written while the connection is bound to the
    // referrer, so this runs in the referrer's context (the id comes from the referral row, never
    // from the request). One transaction: if any write fails the claim is rolled back and the code
    // stays usable.
    if (!resuming) {
      let claimed: boolean;
      try {
        claimed = await runAsTenantFor(referral.referrerTenantId, "growth:referral-redeem:referrer", () =>
          tenantTx(async (tx) => {
            const claim = await tx.referral.updateMany({
              where: { id: referral.id, status: "PENDING" },
              data: {
                referredTenantId: tenantId,
                status: "CONVERTED",
                convertedAt: new Date(),
                rewardType: "extra_runs",
              },
            });
            if (claim.count !== 1) return false; // someone else claimed it first
            await tx.usageMeter.upsert({
              where: {
                tenantId_metric_periodStart: {
                  tenantId: referral.referrerTenantId,
                  metric: "bonus_runs",
                  periodStart,
                },
              },
              update: { value: { increment: 5 } },
              create: {
                tenantId: referral.referrerTenantId,
                metric: "bonus_runs",
                value: 5,
                periodStart,
                periodEnd,
              },
            });
            await tx.activityLog.create({
              data: {
                tenantId: referral.referrerTenantId,
                actor: "system",
                action: "growth.referral_converted",
                resource: "referral",
                resourceId: referral.id,
                details: { reward: "5 bonus runs", referredTenantId: tenantId },
              },
            });
            return true;
          }),
        );
      } catch (err) {
        // The referrer's tenant no longer exists (foreign key): the code cannot be honoured.
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2003") {
          throw new AppError(400, "This referral code can no longer be used");
        }
        throw err;
      }
      if (!claimed) {
        throw new AppError(400, "This referral code has already been used");
      }
    }

    // Step 2: reward the REDEEMER, in the redeemer's own (request) context. `rewardApplied` means
    // "the redeemer's reward was applied": the claim below makes this step run at most once.
    await tenantTx(async (tx) => {
      const mark = await tx.referral.updateMany({
        where: { id: referral.id, referredTenantId: tenantId, rewardApplied: false },
        data: { rewardApplied: true },
      });
      if (mark.count !== 1) return;
      await tx.usageMeter.upsert({
        where: {
          tenantId_metric_periodStart: {
            tenantId,
            metric: "bonus_runs",
            periodStart,
          },
        },
        update: { value: { increment: 5 } },
        create: {
          tenantId,
          metric: "bonus_runs",
          value: 5,
          periodStart,
          periodEnd,
        },
      });
      await tx.activityLog.create({
        data: {
          tenantId,
          actor: req.auth!.userId,
          action: "growth.referral_redeemed",
          resource: "referral",
          resourceId: referral.id,
          details: { reward: "5 bonus runs", referrerTenantId: referral.referrerTenantId },
        },
      });
    });

    logger.info(
      { referralId: referral.id, referrer: referral.referrerTenantId, referred: tenantId },
      "Referral code redeemed",
    );

    res.json({
      success: true,
      // Clients before this field went unread show it as it is.
      reward: "Referral code accepted",
    });
  } catch (err) { next(err); }
});

// GET /api/v1/growth/pql — get PQL score for current tenant
growthRouter.get("/pql", async (req, res, next) => {
  try {
    const { calculatePQLScore } = await import("./pql");
    const score = await calculatePQLScore(req.auth!.tenantId);
    res.json(score);
  } catch (err) { next(err); }
});


// GET /api/v1/growth/stats — growth dashboard stats
growthRouter.get("/stats", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    const [totalReferrals, convertedCount, tenant] = await Promise.all([
      prisma.referral.count({ where: { referrerTenantId: tenantId } }),
      prisma.referral.count({ where: { referrerTenantId: tenantId, status: "CONVERTED" } }),
      prisma.tenant.findUnique({ where: { id: tenantId }, select: { plan: true, createdAt: true } }),
    ]);

    // Calculate bonus runs
    const now = new Date();
    const periodStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const bonusMeter = await prisma.usageMeter.findUnique({
      where: {
        tenantId_metric_periodStart: {
          tenantId,
          metric: "bonus_runs",
          periodStart,
        },
      },
    });

    res.json({
      plan: tenant?.plan ?? "FREE",
      memberSince: tenant?.createdAt,
      referrals: {
        total: totalReferrals,
        converted: convertedCount,
        conversionRate: totalReferrals > 0 ? convertedCount / totalReferrals : 0,
      },
      bonusRuns: bonusMeter?.value ?? 0,
    });
  } catch (err) { next(err); }
});
