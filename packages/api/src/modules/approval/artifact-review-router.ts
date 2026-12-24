import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { artifactReview, artifactReviewOutcome } from "../../lib/artifact-review";
import type { Scope } from "../device-pairing/contract";

export const reviewBase = "/artifact-review/v1";
const preview = z.strictObject({ approvalId: z.string().uuid() });
const outcomeRequest = preview.extend({ draft: z.strictObject({ revision: z.string().uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/), sessionId: z.string().min(1).max(256) }).optional() });
const confirmation = z.strictObject({
  version: z.literal("artifact-review.v1"), complete: z.literal(true),
  revision: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(["APPROVED", "REJECTED"]), envelope: z.unknown(),
});

// Mounted by artifact-review-mount.ts. Only trusted middleware may bind an independently verified
// phone to the origin and the cleared producer for this exact request.
// artifactReviewTransport supplies those binders.
export function artifactReviewRouter(
  transaction: Parameters<typeof artifactReview>[0],
  protocol: Parameters<typeof artifactReview>[1],
  verified: WeakMap<Request, Parameters<typeof artifactReview>[2]>,
  transport?: { verified: WeakMap<Request, Parameters<typeof artifactReview>[2]>;
    phone: RequestHandler; owner: RequestHandler; owners: WeakMap<Request, Scope> },
  decided?: (scope: Scope, runId: string) => Promise<void>,
) {
  // One authority source per route: a transport always supplies its own map.
  if (transport && transport.verified !== verified) throw new Error("Artifact review transport mismatch");
  const router = Router();
  const bind = (handler?: RequestHandler) => handler ? [handler] : [];
  for (const op of ["preview", "decide"] as const) {
    router.post("/" + op, authMiddleware, requirePermission("approval:decide"), ...bind(transport?.phone), async (req, res) => {
      res.set("Cache-Control", "private, no-store");
      const context = verified.get(req);
      verified.delete(req);
      try {
        if (context && req.auth && context.phone.tenantId === req.auth.tenantId && context.phone.userId === req.auth.userId) {
          const request: { approvalId: string; confirmation?: z.infer<typeof confirmation> } = op === "preview" ? preview.parse(req.body) : preview.extend({ confirmation }).parse(req.body);
          const service = artifactReview(transaction, protocol, context);
          const response = request.confirmation
            ? await service.decide(request.approvalId, request.confirmation.decision,
              request.confirmation.envelope, request.confirmation)
            : await service.preview(request.approvalId);
          if (response) {
            // Committed either way: what follows only tidies up and never changes the answer.
            if (request.confirmation) await decided?.(context.phone, context.runId).catch(() => undefined);
            res.json(response);
            return;
          }
        }
      } catch { /* never echo signed data, review content or persistence errors */ }
      res.status(403).json({ error: "denied" });
    });
  }
  // The publishing origin reads its own closed outcome. Read-only: never a
  // continuation, dispatch or grant.
  router.post("/outcome", authMiddleware, requirePermission("approval:decide"), ...bind(transport?.owner), async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const origin = transport?.owners.get(req);
    transport?.owners.delete(req);
    try {
      if (origin && req.auth && origin.tenantId === req.auth.tenantId && origin.userId === req.auth.userId) {
        const { approvalId, draft } = outcomeRequest.parse(req.body);
        const outcome = await artifactReviewOutcome(transaction, origin, approvalId, draft);
        if (outcome) {
          res.json(outcome);
          return;
        }
      }
    } catch { /* never echo persistence errors */ }
    res.status(403).json({ error: "denied" });
  });
  return router;
}
