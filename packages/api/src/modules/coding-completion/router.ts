import { Router, type NextFunction, type Request, type Response } from "express";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import type { Actor } from "./contract";
import { prismaCodingCompletionStore } from "./prisma-store";
import {
  attestCompletion, codingCompletionEnabled, codingCompletionStore, deliverCompletion, lookupCompletion,
  type CodingCompletionStore,
} from "./service";

// BRA-424 KOD-09 coding completion transport, mounted at
// /api/v1/coding-completions/v1. 404 while CODING_COMPLETION_RECEIPTS (or
// the executor contract) is off. The store is the database one
// (prisma-store.ts, schema batch 2) unless a test configures another. Tenant and user always come
// from the access token. Refusals are one generic 409; "no receipt" on
// lookup is 204 so the CLI cannot tell a missing attempt from a foreign one.
const actorOf = (req: Request): Actor => ({ tenantId: req.auth!.tenantId, userId: req.auth!.userId });
const refused = (res: Response) => res.status(409).json({ error: "refused" });
const noStore = (_req: Request, res: Response, next: NextFunction) => { res.set("Cache-Control", "private, no-store"); next(); };
type Handler = (req: Request, res: Response, store: CodingCompletionStore) => Promise<unknown>;

const bootStore = () => codingCompletionStore() ?? prismaCodingCompletionStore;

export function codingCompletionRouter(storeOf: () => CodingCompletionStore | null = bootStore) {
  const r = Router();
  const wrap = (h: Handler) => (req: Request, res: Response, next: NextFunction) => {
    const store = storeOf();
    if (!store) return res.sendStatus(404);
    h(req, res, store).catch(next);
  };
  r.use((_req, res, next) => (codingCompletionEnabled() ? next() : res.sendStatus(404)));
  r.use(authMiddleware, noStore, rateLimit({ keyPrefix: "rl:coding-completion", windowMs: 60_000, maxRequests: 120,
    identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  r.post("/attestations", wrap(async (req, res, store) => {
    const out = await attestCompletion({ store }, actorOf(req), req.body);
    return out ? res.status(201).json(out) : refused(res);
  }));

  r.post("/lookup", wrap(async (req, res, store) => {
    const out = await lookupCompletion({ store }, actorOf(req), req.body);
    return out ? res.json(out) : res.sendStatus(204);
  }));

  r.post("/deliveries", wrap(async (req, res, store) => {
    const out = await deliverCompletion({ store }, actorOf(req), req.body);
    return out ? res.json(out) : refused(res);
  }));

  return r;
}
