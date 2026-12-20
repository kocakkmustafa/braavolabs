import { Router, type NextFunction, type Request, type Response } from "express";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { knowledgeSelectionEnabled, type KnowledgeSelection } from "./knowledge-selection";

// BRA-532 (SOH-11) authenticated bridge for a trusted-host document selection.
// NOT MOUNTED and KNOWLEDGE_SELECTION OFF. The actor is req.auth only; the body
// never names a user, tenant, path or handle. Every refusal, miss, revocation
// and the disabled state is the same 404, and the disabled check runs before
// authentication so an OFF bridge does not reveal itself. Middleware is bound
// per route, so mounting next to memoryRouter cannot shadow its paths.
const PREFIX = "/knowledge/selections";
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;

export function knowledgeSelectionRouter(selection: KnowledgeSelection, now = () => Date.now()) {
  const router = Router();
  const notFound = () => new AppError(404, "Not found");
  const gate = (_req: Request, res: Response, next: NextFunction) => {
    res.set("Cache-Control", "private, no-store");
    if (knowledgeSelectionEnabled()) return next();
    selection.purge();
    next(notFound());
  };
  const shared = rateLimit({
    windowMs: WINDOW_MS, maxRequests: MAX_REQUESTS, keyPrefix: "rl:memory:knowledge-selection",
    identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined,
  });
  // The shared limiter fails open when Redis is down; this process-local
  // counter keeps a per-user ceiling regardless.
  const local = new Map<string, { count: number; resetAt: number }>();
  const localLimit = (req: Request, _res: Response, next: NextFunction) => {
    const t = now();
    for (const [k, v] of local) if (v.resetAt <= t) local.delete(k);
    const key = `${req.auth?.tenantId}:${req.auth?.userId}`;
    const entry = local.get(key) ?? { count: 0, resetAt: t + WINDOW_MS };
    entry.count++;
    local.set(key, entry);
    next(entry.count > MAX_REQUESTS ? new AppError(429, "Too many requests") : undefined);
  };
  const auth = (req: Request) => {
    if (!req.auth) throw new AppError(401, "Unauthorized");
    return { tenantId: req.auth.tenantId, userId: req.auth.userId };
  };

  router.post(PREFIX, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await selection.select(auth(req), req.body);
      if (!result) throw notFound();
      res.status(201).json(result);
    } catch (err) { next(err); }
  });

  router.post(`${PREFIX}/:documentId/answer`, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = { ...(req.body ?? {}), documentId: req.params.documentId };
      const result = await selection.answer(auth(req), body);
      if (!result) throw notFound();
      res.json(result);
    } catch (err) { next(err); }
  });

  router.delete(`${PREFIX}/:documentId`, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!selection.revoke(auth(req), { documentId: req.params.documentId })) throw notFound();
      res.status(204).end();
    } catch (err) { next(err); }
  });

  return router;
}
