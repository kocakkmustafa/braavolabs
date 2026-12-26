// MAL-01 b: POST /api/v1/spend/usage-reports. A CLI or desktop executor that
// holds the customer's provider key reports each finished call's metadata
// (route, model, token counts, scope ids) so the customer's budgets count it.
// Metadata only: the strict schema rejects any extra field (prompt, reply,
// key). Off unless PROVIDER_SPEND_CAP=true (404 otherwise). The server prices
// the call itself; a client-supplied cost is never accepted.
//
// Who may report (MAL-01 c): ADMIN+ (billing:budget) for any scope of the
// tenant; a MEMBER only for their own calls (own run, or a company they belong
// to without a run; see usage-report-store.ts `ownCall`). Anything else answers
// 404 unknown-scope, the same as an id that does not exist.
//
// A tenant-key report of unknown cost stops metered calls under a budget. An
// administrator lists those (GET) and states the real cost of one (POST
// .../settlement) or many (POST /usage-reports/settlements), corrects a known
// one (POST .../correction), sees what a cap refused (GET .../refused) and which
// counts name an unusual cache share (GET .../unusual-cache). All need billing:budget, the bar for changing a budget.
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { rateLimit } from "../../middleware/rateLimit";
import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { correctUsageReport, listKnownReports, listRefusedReports, listUnknownReports, listUnusualCache, readUsageReports, recordUsageReport, settleUsageReport,
  settleUsageReports } from "../../lib/usage-report-store";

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
      case "quota": res.status(429).json({ status: "quota", reason: result.reason, traced: result.traced }); return;
      case "too-large": res.status(400).json({ status: "invalid", reason: result.reason, traced: result.traced }); return;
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

type List = (tx: Prisma.TransactionClient, tenantId: string, after?: string) => Promise<unknown>;
const lists: Record<string, List> = {
  "unknown-cost": (tx, tenantId, after) => listUnknownReports(tx, tenantId, after),
  "known-cost": (tx, tenantId, after) => listKnownReports(tx, tenantId, after),
  refused: (tx, tenantId, after) => listRefusedReports(tx, tenantId, after),
  "unusual-cache": (tx, tenantId, after) => listUnusualCache(tx, tenantId, after),
};
for (const [name, list] of Object.entries(lists)) {
  usageReportRouter.get(`/usage-reports/${name}`, requirePermission("billing:budget"), async (req, res, next) => {
    try {
      const after = req.query.after;
      if (after !== undefined && (typeof after !== "string" || !CALL_ID.test(after))) { res.status(400).json({ status: "invalid" }); return; }
      const tenantId = req.auth!.tenantId;
      res.setHeader("Cache-Control", "private, no-store");
      res.json(await tenantTx(tx => list(tx, tenantId, after)));
    } catch (err) {
      next(err);
    }
  });
}

// One entry's failure is its own answer; the request is 200 when every entry was looked at.
usageReportRouter.post("/usage-reports/settlements", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const result = await tenantTx(tx => settleUsageReports(tx, tenantId, userId, req.body), { timeout: 30_000 });
    if (result.status === "invalid") { res.status(400).json({ status: "invalid" }); return; }
    res.json({ version: "usage-report-settlement-results.v1", results: result.results, remaining: result.remaining });
  } catch (err) {
    next(err);
  }
});

usageReportRouter.post("/usage-reports/:callId/correction", requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const callId = String(req.params.callId);
    if (!CALL_ID.test(callId)) { res.status(400).json({ status: "invalid" }); return; }
    const { tenantId, userId } = req.auth!;
    const result = await tenantTx(tx => correctUsageReport(tx, tenantId, userId, callId, req.body));
    const code = { corrected: 201, duplicate: 200, conflict: 409, "cost-unknown": 409, "unknown-report": 404, invalid: 400 }[result.status];
    res.status(code).json(result);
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
