import { Binding, Scope, bindingSchema, scopeSchema } from "./contract";
import type { PublicKey } from "./service";

type Bound = Readonly<Scope & Binding>;

// Supply #584 signedApproval.verifySignature. Expected fields come from the
// authenticated pending action and trusted device mapping, never the envelope.
export function deviceProof<D extends Bound>(
  verifySignature: (envelope: unknown, expected: D, key: PublicKey, nowMs: number) => Promise<D | null>,
  activeKey: (scope: Scope, binding: Binding) => Promise<PublicKey | null>,
  now = Date.now,
) {
  // Preflight only. The decision owner must recheck active immutable key,
  // scope, expiry and pending action in the atomic grant claim. No fallback.
  return async (authenticated: Scope, expected: D, envelope: unknown): Promise<D | null> => {
    try {
      const scope = scopeSchema.parse(authenticated);
      const snapshot = Object.freeze({ ...expected });
      if (scope.tenantId !== snapshot.tenantId || scope.userId !== snapshot.userId ||
          scope.sessionId !== snapshot.sessionId) return null;
      const binding = bindingSchema.parse({ deviceId: snapshot.deviceId, keyId: snapshot.keyId });
      const key = await activeKey(scope, binding);
      if (!key) return null;
      return await verifySignature(envelope, snapshot, key, now());
    } catch {
      return null;
    }
  };
}
