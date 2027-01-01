import { Router, type Request, type RequestHandler } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { artifactReview, artifactReviewOutcome, reviewWords, version, wordsVersion } from "../../lib/artifact-review";
import type { Scope } from "../device-pairing/contract";

export const reviewBase = "/artifact-review/v1";
const target = z.strictObject({ approvalId: z.string().uuid() });
/** A client that knows version 2 names it, whatever this server is set to. It is answered in version 2 only where that applies. */
export const knows = z.literal(wordsVersion).optional();
const preview = target.extend({ version: knows });
const outcomeRequest = preview.extend({ draft: z.strictObject({ revision: z.string().uuid(),
  digest: z.string().regex(/^[0-9a-f]{64}$/), sessionId: z.string().min(1).max(256) }).optional() });
const plain = z.strictObject({
  version: z.literal(version), complete: z.literal(true),
  revision: z.string().uuid(), digest: z.string().regex(/^[0-9a-f]{64}$/),
  decision: z.enum(["APPROVED", "REJECTED"]), envelope: z.unknown(),
});
// Version 2 is a rejection with words and nothing else: without words the phone signs version 1.
const withWords = plain.extend({ version: z.literal(wordsVersion), decision: z.literal("REJECTED"), words: reviewWords });
const decision = target.extend({ confirmation: z.discriminatedUnion("version", [plain, withWords]) });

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
          const service = artifactReview(transaction, protocol, context);
          let response: unknown;
          if (op === "preview") {
            const { approvalId, version: known } = preview.parse(req.body);
            response = await service.preview(approvalId, known !== undefined);
          } else {
            const { approvalId, confirmation } = decision.parse(req.body);
            response = await service.decide(approvalId, confirmation.decision, confirmation.envelope, confirmation,
              confirmation.version === wordsVersion ? confirmation.words : undefined);
          }
          if (response) {
            // Committed either way: what follows only tidies up and never changes the answer.
            if (op === "decide") await decided?.(context.phone, context.runId).catch(() => undefined);
            res.json(response);
            return;
          }
        }
      } catch { /* never echo signed data, review content or persistence errors */ }
      res.status(403).json({ error: "denied" });
    });
  }
  // The publishing origin reads its own closed outcome: never a continuation,
  // dispatch or grant. Only the words of a rejection change by it: they are given once.
  router.post("/outcome", authMiddleware, requirePermission("approval:decide"), ...bind(transport?.owner), async (req, res) => {
    res.set("Cache-Control", "private, no-store");
    const origin = transport?.owners.get(req);
    transport?.owners.delete(req);
    try {
      if (origin && req.auth && origin.tenantId === req.auth.tenantId && origin.userId === req.auth.userId) {
        const { approvalId, draft, version: known } = outcomeRequest.parse(req.body);
        const outcome = await artifactReviewOutcome(transaction, origin, approvalId, draft, known !== undefined);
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
