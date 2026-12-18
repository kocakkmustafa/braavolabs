import { Router, type Request } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { artifactReview } from "../../lib/artifact-review";

export const reviewBase = "/artifact-review/v1";
const preview = z.strictObject({ approvalId: z.string().uuid() });
const confirmation = z.strictObject({
  version: z.literal("artifact-review.v1"), complete: z.literal(true),
  revision: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(["APPROVED", "REJECTED"]), envelope: z.unknown(),
});

// Unmounted. Only trusted middleware may bind an independently verified
// phone to the origin and the cleared producer for this exact request.
// Require redaction, size and rate controls before mounting.
export function artifactReviewRouter(
  transaction: Parameters<typeof artifactReview>[0],
  protocol: Parameters<typeof artifactReview>[1],
  verified: WeakMap<Request, Parameters<typeof artifactReview>[2]>,
) {
  const router = Router();
  for (const op of ["preview", "decide"] as const) {
    router.post("/" + op, authMiddleware, requirePermission("approval:decide"), async (req, res) => {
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
            res.json(response);
            return;
          }
        }
      } catch { /* never echo signed data, review content or persistence errors */ }
      res.status(403).json({ error: "denied" });
    });
  }
  return router;
}
