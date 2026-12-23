// MAL-01 b: POST /api/v1/spend/usage-reports. A CLI or desktop executor that
// holds the customer's provider key reports each finished call's metadata
// (route, model, token counts, scope ids) so the customer's budgets count it.
// Metadata only: the strict schema rejects any extra field (prompt, reply,
// key). Off unless PROVIDER_SPEND_CAP=true (404 otherwise). The server prices
// the call itself; a client-supplied cost is never accepted.
//
// Who may report (MAL-01 c): ADMIN+ (billing:budget) for any scope of the
// tenant; a MEMBER only for their own calls (own run, or own registered
// provider key without a run; see usage-report-store.ts `ownCall`). Anything
// else answers 404 unknown-scope, the same as an id that does not exist.
//
// A tenant-key report of unknown cost stops metered calls under a budget. An
// administrator lists those (GET) and states the real cost of one (POST
// .../settlement); both need billing:budget, the bar for changing a budget.
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { rateLimit } from "../../middleware/rateLimit";
import { tenantTx } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { listUnknownReports, readUsageReports, recordUsageReport, settleUsageReport } from "../../lib/usage-report-store";

export const usageReportRouter = Router();
const CALL_ID = /^[A-Za-z0-9_:.-]{1,200}$/;

usageReportRouter.use((_req, res, next) => {
  if (process.env.PROVIDER_SPEND_CAP !== "true") { res.sendStatus(404); return; }
  next();
});
usageReportRouter.use(authMiddleware);
// Per person, so one member cannot use up the tenant's allowance. Bounds redeliveries, which no quota counts.
usageReportRouter.use(rateLimit({ windowMs: 60_000, maxRequests: 240, keyPrefix: "rl:spend:usage-reports",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : req.ip }));

usageReportRouter.post("/usage-reports", async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    const wide = roleCan(role as AppRole, "billing:budget");
    if (!wide && role !== "MEMBER") { res.status(403).json({ error: "Insufficient permissions" }); return; }
    const result = await tenantTx(tx => recordUsageReport(tx, tenantId, { userId, reach: wide ? "tenant" : "own" }, req.body));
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

// EK2-08: what is stored for a run, a report source or one call. Same callers as POST.
usageReportRouter.get("/usage-reports", async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    const wide = roleCan(role as AppRole, "billing:budget");
    if (!wide && role !== "MEMBER") { res.status(403).json({ error: "Insufficient permissions" }); return; }
    const result = await tenantTx(tx => readUsageReports(tx, tenantId, { userId, reach: wide ? "tenant" : "own" }, req.query));
    res.setHeader("Cache-Control", "private, no-store");
    if (result.status === "ok") { res.json({ version: "usage-report-list.v1", reports: result.reports, next: result.next }); return; }
    res.status(result.status === "invalid" ? 400 : 404).json({ status: result.status });
  } catch (err) {
    next(err);
  }
});

usageReportRouter.get("/usage-reports/unknown-cost", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const after = req.query.after;
    if (after !== undefined && (typeof after !== "string" || !CALL_ID.test(after))) { res.status(400).json({ status: "invalid" }); return; }
    const tenantId = req.auth!.tenantId;
    res.json(await tenantTx(tx => listUnknownReports(tx, tenantId, after)));
  } catch (err) {
    next(err);
  }
});

usageReportRouter.post("/usage-reports/:callId/settlement", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const callId = String(req.params.callId);
    if (!CALL_ID.test(callId)) { res.status(400).json({ status: "invalid" }); return; }
    const { tenantId, userId } = req.auth!;
    const result = await tenantTx(tx => settleUsageReport(tx, tenantId, userId, callId, req.body));
    switch (result.status) {
      case "settled": res.status(201).json({ status: "settled", costMicros: result.costMicros }); return;
      case "duplicate": res.status(200).json({ status: "duplicate", costMicros: result.costMicros }); return;
      case "conflict": res.status(409).json({ status: "conflict" }); return;
      case "cost-known": res.status(409).json({ status: "cost-known" }); return;
      case "unknown-report": res.status(404).json({ status: "unknown-report" }); return;
      default: res.status(400).json({ status: "invalid" });
    }
  } catch (err) {
    next(err);
  }
});
