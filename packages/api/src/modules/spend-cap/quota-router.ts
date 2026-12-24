// EK4-06: GET /api/v1/quotas, the measured use of this month beside the platform cap and the tenant and company budgets. No limit, no
// admission, no bill. 404 unless HOSTED_USAGE_METER=true. Tenant-wide figures, so the bar is the one for budgets (ADMIN+).
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { rateLimit } from "../../middleware/rateLimit";
import { tenantTx } from "../../lib/db";
import { hostedUsageEnabled } from "../../lib/hosted-usage";
import { quotaReport } from "../../lib/quota-report";

export const quotaRouter = Router();
quotaRouter.use((_req, res, next) => {
  if (!hostedUsageEnabled()) { res.sendStatus(404); return; }
  next();
});
quotaRouter.use(authMiddleware);
quotaRouter.get("/", requirePermission("billing:budget"), rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:quotas" }), async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    // One snapshot: a hold that settles between two reads is not counted twice.
    const report = await tenantTx(tx => quotaReport(tx, tenantId), { isolationLevel: "RepeatableRead" });
    res.setHeader("Cache-Control", "private, no-store");
    res.json(report);
  } catch (err) {
    next(err);
  }
});
