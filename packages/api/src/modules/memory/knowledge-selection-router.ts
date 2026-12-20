import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { knowledgeSelectionEnabled, type KnowledgeSelection } from "./knowledge-selection";

// BRA-532 (SOH-11) authenticated bridge for a trusted-host document selection.
// NOT MOUNTED and KNOWLEDGE_SELECTION OFF. The actor is req.auth only; the body
// never names a user, tenant, path or handle. Every refusal, miss, revocation
// and disabled state is the same 404 so the bridge is not an oracle.
export function knowledgeSelectionRouter(selection: KnowledgeSelection) {
  const router = Router();
  const limiter = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:memory:knowledge-selection",
    identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined });
  router.use(authMiddleware);
  router.use((_req, res, next) => {
    res.set("Cache-Control", "private, no-store");
    if (!knowledgeSelectionEnabled()) return next(new AppError(404, "Not found"));
    next();
  });
  const auth = (req: { auth?: { tenantId: string; userId: string } }) => {
    if (!req.auth) throw new AppError(401, "Unauthorized");
    return { tenantId: req.auth.tenantId, userId: req.auth.userId };
  };
  const notFound = () => new AppError(404, "Not found");

  router.post("/knowledge/selections", limiter, async (req, res, next) => {
    try {
      const result = await selection.select(auth(req), req.body);
      if (!result) throw notFound();
      res.status(201).json(result);
    } catch (err) { next(err); }
  });

  router.post("/knowledge/selections/:documentId/answer", limiter, async (req, res, next) => {
    try {
      const body = { ...(req.body ?? {}), documentId: req.params.documentId };
      const result = await selection.answer(auth(req), body);
      if (!result) throw notFound();
      res.json(result);
    } catch (err) { next(err); }
  });

  router.delete("/knowledge/selections/:documentId", limiter, async (req, res, next) => {
    try {
      if (!selection.revoke(auth(req), { documentId: req.params.documentId })) throw notFound();
      res.status(204).end();
    } catch (err) { next(err); }
  });

  return router;
}
