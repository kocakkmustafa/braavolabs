import { Request, Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { Scope } from "./contract";
import { Operation, pairingService, unavailable } from "./service";

// Mount under basePath after JSON limits, rate limiting and request redaction.
// Authorize each operation independently. For enrollment, require independent
// authorization for the originating session, never infer it from QR possession.
export function pairingRouter(
  service: ReturnType<typeof pairingService>,
  authorize: (req: Request, operation: Operation) => Promise<Scope | null>,
) {
  const router = Router();
  for (const operation of ["issue", "enroll", "list", "revoke"] as const) {
    router.post("/" + operation, authMiddleware, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const scope = await authorize(req, operation);
        const matches = scope && req.auth && scope.tenantId === req.auth.tenantId &&
          scope.userId === req.auth.userId;
        const result = await service(operation, matches ? scope : null, req.body);
        res.status(result.status).json(result.body);
      } catch {
        res.status(unavailable.status).json(unavailable.body);
      }
    });
  }
  return router;
}
