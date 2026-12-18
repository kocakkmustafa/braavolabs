import { enrollmentStatus } from "./enrollment-status";
import { capturePairingHandle, takePairingHandle } from "./handle";
import { type Request, Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { pairingAuthority } from "../../lib/pairing-authority";
import { deviceCredentialStore, type AuthorityTransaction } from "../../lib/device-credential-store";
import { z } from "zod";
import { roleCan, type AppRole } from "../../lib/rbac";
import { decisionSchema } from "./delegation-contract";
import { bindPairingRequest, confirmPairingDecision } from "../auth/pairing-sessions";
import type { Scope } from "./contract";
import { delegatedEnrollment } from "./delegated-enrollment";
import { delegationService } from "./delegation";
import { pairingService, unavailable, type PairingProtocol } from "./service";

const passwordSchema = z.string().min(1).max(72).refine(v => Buffer.byteLength(v) <= 72);

// The native transport captures a request-local handle.
// Only the auth module can turn that handle into a verified pairing scope.
// Mount under basePath only after redaction, rate limits and body limits.
export function pairingRouter(
  protocol: PairingProtocol,
  transaction: AuthorityTransaction,
) {
  const router = Router();
  router.use(capturePairingHandle);
  const passwords = new WeakMap<Request, unknown>();
  router.use((req, _res, next) => {
    // Remove even malformed credentials before auth errors or downstream
    // logging. No password enters delegation, activity records or responses.
    if (req.body && Object.hasOwn(req.body, "password")) {
      passwords.set(req, req.body.password);
      delete req.body.password;
    }
    next();
  });
  for (const operation of ["issue", "enroll", "list", "revoke", "begin", "prove", "review", "decide", "status",
    "destination/begin", "destination/prove", "destination/revoke"] as const) {
    const delegated = operation === "begin" || operation === "prove" || operation === "review" || operation === "decide";
    const destination = operation === "destination/begin" || operation === "destination/prove" || operation === "destination/revoke";
    const side = destination || operation === "begin" || operation === "prove" || operation === "enroll" ? "phone" : "owner";
    const path = delegated || operation === "status" ? `/delegation/${operation}` : `/${operation}`;
    const privateBody = new WeakMap<Request, unknown>();
    router.post(path, (req, _res, next) => {
      if (destination) {
        privateBody.set(req, req.body);
        req.body = undefined;
      }
      next();
    }, authMiddleware, async (req, res) => {
      res.set("Cache-Control", "no-store");
      try {
        const handle = takePairingHandle(req);
        const hasPassword = passwords.has(req);
        const password = passwords.get(req);
        passwords.delete(req);
        const verified = new WeakMap<Request, Scope>();
        const actor = handle && await bindPairingRequest(verified, req, side, handle)
          ? verified.get(req) : undefined;
        if (!actor || !handle || !req.auth || !roleCan(req.auth.role as AppRole, "approval:decide") ||
            req.auth.tenantId !== actor.tenantId ||
            req.auth.userId !== actor.userId) {
          res.status(403).json({ error: "denied" });
          return;
        }
        // Existing server-issued receipts remain valid. A supplied password
        // must mint a fresh receipt for exactly this reviewed intent and
        // decision. Never fall back to an older receipt after failed reauth.
        if (hasPassword) {
          const parsed = decisionSchema.safeParse(req.body);
          const credential = passwordSchema.safeParse(password);
          if (operation !== "decide" || !req.is("application/json") || !parsed.success || !credential.success) {
            res.status(400).json({ error: "invalid" });
            return;
          }
          if (!await confirmPairingDecision(actor, handle, parsed.data, credential.data)) {
            res.status(403).json({ error: "denied" });
            return;
          }
          req.body = parsed.data;
        }
        if (destination) {
          const { destinationRequest } = await import("./destination");
          const result = await destinationRequest(transaction, actor, req.auth.pushSessionId,
            operation === "destination/begin" ? "begin" : operation === "destination/prove" ? "prove" : "revoke",
            privateBody.get(req));
          res.status(result.status).json(result.body);
          return;
        }
        if (operation === "status") {
          const result = await enrollmentStatus(actor, req.body, transaction);
          res.status(result.status).json(result.body);
          return;
        }
        const { authority, store, enrollment } = pairingAuthority(actor, transaction);
        // The adapter checks the side, revocation and session lifetime on
        // each request. Only delegatedEnrollment may claim a phone grant.
        const result = delegated
          ? await delegationService(protocol, authority, store)(operation, undefined, req.body)
          : operation === "enroll"
            ? await delegatedEnrollment(protocol, enrollment)(undefined, req.body)
            : await pairingService(protocol, deviceCredentialStore(actor, undefined, undefined, transaction))(
              operation, await authority.session(undefined, operation), req.body);
        res.status(result.status).json(result.body);
      } catch {
        res.status(unavailable.status).json(unavailable.body);
      }
    });
  }
  return router;
}
