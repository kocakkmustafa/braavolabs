import { Router, type NextFunction, type Request, type Response } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { knowledgeSelectionEnabled, type KnowledgeSelection } from "./knowledge-selection";

// BRA-532 (SOH-11) authenticated bridge for a trusted-host document selection.
// Mounted under /api/v1/memory by the host composition (knowledge-selection-host.ts);
// KNOWLEDGE_SELECTION OFF by default. The actor is req.auth only; the body
// never names a user, tenant, path or handle. Every refusal, miss, revocation
// is the same 404. While the flag is off the gate runs before authentication
// and leaves this router, so the request meets exactly what an unknown /memory
// path meets and an OFF bridge does not reveal itself. Middleware is bound
// per route, so mounting next to memoryRouter cannot shadow its paths.
//
// With a relay (the host composition), a remote desktop picker is the reader:
// it sends `content`, the text its #185 reader just returned, on the grant,
// select and answer requests. The content is stripped from the body before the
// strict selectors are parsed and reaches the reader only inside that request.
const PREFIX = "/knowledge/selections";
const MAX_CONTENT_BYTES = 65536;

export type SelectionRelay = {
  issue(auth: { tenantId: string; userId: string }, companyId: string, content: string): Promise<string | null>;
  run<T>(auth: { tenantId: string; userId: string }, content: string | null, work: () => Promise<T>): Promise<T>;
};

const contentOf = (value: unknown) =>
  typeof value === "string" && Buffer.byteLength(value) <= MAX_CONTENT_BYTES ? value : null;
// A grant needs readable text up front, so an empty pick cannot hold the cap.
const grantContent = (value: string) => value.trim() && !value.includes("\0") ? contentOf(value) : null;
const grantInput = z.object({ companyId: z.string().min(1).max(128), content: z.string() }).strict();
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 30;

export function knowledgeSelectionRouter(selection: KnowledgeSelection, now = () => Date.now(), relay?: SelectionRelay) {
  const router = Router();
  const notFound = () => new AppError(404, "Not found");
  const gate = (_req: Request, res: Response, next: NextFunction) => {
    if (!knowledgeSelectionEnabled()) {
      selection.purge();
      return next("router");
    }
    res.set("Cache-Control", "private, no-store");
    next();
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

  // Splits the relayed content off the body; without a relay a body that
  // carries content is passed through and refused by the strict parser.
  const relayed = <T>(req: Request, work: (body: unknown) => Promise<T>) => {
    const raw = (req.body ?? {}) as Record<string, unknown>;
    if (!relay || typeof raw !== "object" || Array.isArray(raw)) return work(raw);
    const { content, ...body } = raw;
    return relay.run(auth(req), contentOf(content), () => work(body));
  };

  if (relay) {
    router.post(`${PREFIX}/grants`, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
      try {
        const parsed = grantInput.safeParse(req.body);
        const content = parsed.success ? grantContent(parsed.data.content) : null;
        if (!parsed.success || content === null) throw notFound();
        const grant = await relay.issue(auth(req), parsed.data.companyId, content);
        if (!grant) throw notFound();
        res.status(201).json({ grant });
      } catch (err) { next(err); }
    });
  }

  router.post(PREFIX, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await relayed(req, body => selection.select(auth(req), body));
      if (!result) throw notFound();
      res.status(201).json(result);
    } catch (err) { next(err); }
  });

  router.post(`${PREFIX}/:documentId/answer`, gate, authMiddleware, localLimit, shared, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await relayed(req, body =>
        selection.answer(auth(req), { ...(body as object), documentId: req.params.documentId }));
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
