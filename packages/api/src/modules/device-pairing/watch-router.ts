import { Router, type Request, type Response } from "express";
import type { AuthorityTransaction } from "../../lib/device-credential-store";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { currentTenantId } from "../../lib/tenant-context";
import { isExactActionApprovalEnabled } from "../approval/exact-action";
import { pairedTaskSource } from "../approval/paired-approval";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "./contract";
import { takePairingHandle } from "./handle";
import {
  decidedBefore, decideWithWatch, enrollWatchKey, issueWatchGrant, readWatchReceipt, revokeWatchKey, watchDecisionsEnabled,
} from "./watch-decision";

// MOB-12, mounted at /api/v1/watch-decisions/v1. Phone side only: the owner's
// access token plus the phone's pairing handle (bound to the live phone
// session). The Watch never calls the server; the phone relays its envelope
// unchanged. 404 for everything while WATCH_DECISIONS (and the paired approval
// executor it needs) is off, and one generic 404 for every refusal. Only a
// request that this phone had received and that was decided before answers 409.
type Op = (transaction: AuthorityTransaction, actor: Scope, body: unknown) => Promise<unknown>;

const decided = Symbol("decided");
const notFound = (res: Response) => res.status(404).json({ error: "Not found" });

export function watchDecisionRouter() {
  const r = Router();
  r.use((_req, res, next) => (watchDecisionsEnabled() && isExactActionApprovalEnabled() &&
    process.env.PAIRED_PHONE_DECISIONS === "true" && process.env.PAIRED_APPROVAL_OUTBOX === "true" ? next() : notFound(res)));
  r.use(authMiddleware, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    rateLimit({ keyPrefix: "rl:watch-decisions", windowMs: 60_000, maxRequests: 120,
      identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  const route = (path: string, op: Op, created = false) => r.post(path, (req: Request, res: Response) => {
    (async () => {
      const transaction = pairedTaskSource()?.transaction;
      if (!transaction || !req.auth || currentTenantId() !== req.auth.tenantId || !req.is("application/json")) return null;
      const secret = takePairingHandle(req);
      const verified = new WeakMap<Request, Scope>();
      if (!secret || !await bindPairingRequest(verified, req, "phone", secret)) return null;
      const actor = verified.get(req);
      if (!actor || actor.userId !== req.auth.userId || actor.tenantId !== req.auth.tenantId) return null;
      return await op(transaction, actor, req.body) ??
        ((op === issueWatchGrant || op === decideWithWatch) && await decidedBefore(transaction, actor, req.body) ? decided : null);
    })().then(
      out => out === decided ? res.status(409).json({ error: "Already decided" }) : (out ? res.status(created ? 201 : 200).json(out) : notFound(res)),
      () => notFound(res),
    );
  });

  route("/keys", enrollWatchKey, true);
  route("/keys/revoke", revokeWatchKey);
  route("/grants", issueWatchGrant, true);
  route("/decisions", decideWithWatch);
  route("/receipt", readWatchReceipt);
  return r;
}
