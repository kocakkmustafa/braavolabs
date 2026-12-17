import { Request, Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { pairingAuthority } from "../../lib/pairing-authority";
import { deviceCredentialStore, type AuthorityTransaction } from "../../lib/device-credential-store";
import { scopeSchema, type Scope } from "./contract";
import { delegatedEnrollment } from "./delegated-enrollment";
import { delegationService } from "./delegation";
import { pairingService, unavailable, type PairingProtocol } from "./service";

// Unmounted. Only an independent server authenticator may populate this map
// for the exact request. Neither ordinary JWT membership nor pushSessionId
// establishes a pairing session. Never populate from DTOs, headers or scans.
// Mount under basePath only after redaction, rate limits and body limits.
export function pairingRouter(
  protocol: PairingProtocol,
  verifiedSessions: WeakMap<Request, Scope>,
  transaction: AuthorityTransaction,
) {
  const router = Router();
  for (const operation of ["issue", "enroll", "list", "revoke", "begin", "prove", "review", "decide"] as const) {
    const delegated = operation === "begin" || operation === "prove" || operation === "review" || operation === "decide";
    router.post("/" + (delegated ? "delegation/" : "") + operation, authMiddleware, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const actor = scopeSchema.safeParse(verifiedSessions.get(req));
        if (!actor.success || !req.auth || req.auth.tenantId !== actor.data.tenantId ||
            req.auth.userId !== actor.data.userId) {
          res.status(403).json({ error: "denied" });
          return;
        }
        const { authority, store, enrollment } = pairingAuthority(actor.data, transaction);
        // The adapter checks the side, revocation and session lifetime on
        // each request. Only delegatedEnrollment may claim a phone grant.
        const result = delegated
          ? await delegationService(protocol, authority, store)(operation, undefined, req.body)
          : operation === "enroll"
            ? await delegatedEnrollment(protocol, enrollment)(undefined, req.body)
            : await pairingService(protocol, deviceCredentialStore(actor.data))(
              operation, await authority.session(undefined, operation), req.body);
        res.status(result.status).json(result.body);
      } catch {
        res.status(unavailable.status).json(unavailable.body);
      }
    });
  }
  return router;
}
