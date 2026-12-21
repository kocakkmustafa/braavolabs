// MAL-01 b: POST /api/v1/spend/usage-reports. A CLI or desktop executor that
// holds the customer's provider key reports each finished call's metadata
// (route, model, token counts, scope ids) so the customer's budgets count it.
// Metadata only: the strict schema rejects any extra field (prompt, reply,
// key). Off unless PROVIDER_SPEND_CAP=true (404 otherwise). The server prices
// the call itself; a client-supplied cost is never accepted. A report moves the
// tenant's budgets (and an unknown-cost one stops metered calls under a budget),
// so writing one needs the same role as changing a budget (billing:budget, ADMIN).
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { tenantTx } from "../../lib/db";
import { recordUsageReport } from "../../lib/usage-report-store";

export const usageReportRouter = Router();

usageReportRouter.use((_req, res, next) => {
  if (process.env.PROVIDER_SPEND_CAP !== "true") { res.sendStatus(404); return; }
  next();
});
usageReportRouter.use(authMiddleware);
usageReportRouter.use(requirePermission("billing:budget"));

usageReportRouter.post("/usage-reports", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const result = await tenantTx(tx => recordUsageReport(tx, tenantId, req.body));
    switch (result.status) {
      case "recorded": res.status(201).json({ status: "recorded", costMicros: result.costMicros }); return;
      case "duplicate": res.status(200).json({ status: "duplicate", costMicros: result.costMicros }); return;
      case "conflict": res.status(409).json({ status: "conflict" }); return;
      case "unknown-scope": res.status(404).json({ status: "unknown-scope" }); return;
      case "quota": res.status(429).json({ status: "quota" }); return;
      default: res.status(400).json({ status: "invalid" });
    }
  } catch (err) {
    next(err);
  }
});
