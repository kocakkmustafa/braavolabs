import { capturePairingHandle, takePairingHandle } from "./handle";
import { Request, Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { pairingAuthority } from "../../lib/pairing-authority";
import { deviceCredentialStore, type AuthorityTransaction } from "../../lib/device-credential-store";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "./contract";
import { delegatedEnrollment } from "./delegated-enrollment";
import { delegationService } from "./delegation";
import { pairingService, unavailable, type PairingProtocol } from "./service";

// Unmounted. The native transport captures a request-local handle.
// Only the auth module can turn that handle into a verified pairing scope.
// Mount under basePath only after redaction, rate limits and body limits.
export function pairingRouter(
  protocol: PairingProtocol,
  transaction: AuthorityTransaction,
) {
  const router = Router();
  router.use(capturePairingHandle);
  for (const operation of ["issue", "enroll", "list", "revoke", "begin", "prove", "review", "decide"] as const) {
    const delegated = operation === "begin" || operation === "prove" || operation === "review" || operation === "decide";
    const side = operation === "begin" || operation === "prove" || operation === "enroll" ? "phone" : "owner";
    router.post("/" + (delegated ? "delegation/" : "") + operation, authMiddleware, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const handle = takePairingHandle(req);
        const verified = new WeakMap<Request, Scope>();
        const actor = handle && await bindPairingRequest(verified, req, side, handle)
          ? verified.get(req) : undefined;
        if (!actor || !req.auth || req.auth.tenantId !== actor.tenantId ||
            req.auth.userId !== actor.userId) {
          res.status(403).json({ error: "denied" });
          return;
        }
        const { authority, store, enrollment } = pairingAuthority(actor, transaction);
        // The adapter checks the side, revocation and session lifetime on
        // each request. Only delegatedEnrollment may claim a phone grant.
        const result = delegated
          ? await delegationService(protocol, authority, store)(operation, undefined, req.body)
          : operation === "enroll"
            ? await delegatedEnrollment(protocol, enrollment)(undefined, req.body)
            : await pairingService(protocol, deviceCredentialStore(actor))(
              operation, await authority.session(undefined, operation), req.body);
        res.status(result.status).json(result.body);
      } catch {
        res.status(unavailable.status).json(unavailable.body);
      }
    });
  }
  return router;
}
