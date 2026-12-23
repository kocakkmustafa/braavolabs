// KOD-10 / KOD-11: /api/v1/spend/session-holds. A client session on the
// customer's own key reserves the worst case of one call before it sends it,
// then settles it from the used tokens or cancels it when it surely was not
// charged. Contract: session-holds.md. Off unless PROVIDER_SPEND_CAP=true.
// Mounted before "/spend", so its requests keep their own rate limit.
//
// ADMIN+ (billing:budget) may name any company of the tenant, a MEMBER only one
// they belong to; other roles get 403. Only the person who reserved closes.
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { tenantTx } from "../../lib/db";
import { roleCan, type AppRole } from "../../lib/rbac";
import { cancelSessionHold, reserveSessionHold, settleSessionHold, type CloseResult, type ReserveResult } from "../../lib/session-hold-store";

export const sessionHoldRouter = Router();

sessionHoldRouter.use((_req, res, next) => {
  if (process.env.PROVIDER_SPEND_CAP !== "true") { res.sendStatus(404); return; }
  next();
});
sessionHoldRouter.use(authMiddleware);
// Per person: one call takes two requests.
sessionHoldRouter.use(rateLimit({ windowMs: 60_000, maxRequests: 480, keyPrefix: "rl:spend:session-holds",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : req.ip }));
sessionHoldRouter.use((req, res, next) => {
  const role = req.auth!.role as AppRole;
  if (!roleCan(role, "billing:budget") && role !== "MEMBER") { res.status(403).json({ error: "Insufficient permissions" }); return; }
  next();
});

const CODE: Record<ReserveResult["status"] | CloseResult["status"], number> = {
  reserved: 201, "not-required": 200, refused: 200, settled: 200, cancelled: 200,
  conflict: 409, invalid: 400, "unknown-scope": 404, "unknown-hold": 404,
};

const reachOf = (role: string) => (roleCan(role as AppRole, "billing:budget") ? "tenant" as const : "own" as const);

sessionHoldRouter.post("/", async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    const result = await tenantTx(tx => reserveSessionHold(tx, tenantId, { userId, reach: reachOf(role) }, req.body));
    res.status(CODE[result.status]).json(result);
  } catch (err) {
    next(err);
  }
});

sessionHoldRouter.post("/:callId/settle", async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    const result = await tenantTx(tx => settleSessionHold(tx, tenantId, { userId, reach: reachOf(role) },String(req.params.callId), req.body));
    res.status(CODE[result.status]).json(result);
  } catch (err) {
    next(err);
  }
});

sessionHoldRouter.post("/:callId/cancel", async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const result = await tenantTx(tx => cancelSessionHold(tx, tenantId, userId, String(req.params.callId), req.body));
    res.status(CODE[result.status]).json(result);
  } catch (err) {
    next(err);
  }
});
