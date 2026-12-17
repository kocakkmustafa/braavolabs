import { Binding, Scope, bindingSchema, empty, enrollSchema, enrollmentInput, pairingLink, revokeSchema, scopeSchema } from "./contract";

export type Challenge = Scope & {
  version: 1;
  challengeHash: string;
  issuedAtMs: number;
  expiresAtMs: number;
  consumedAtMs: number | null;
};

// Supply @braavo/core.devicePairing at composition time.
export interface PairingProtocol {
  issuePairingChallenge(scope: Scope, now: number): Promise<{ qrText: string; record: Challenge } | null>;
  parsePairingQr(text: unknown): Promise<{ challengeHash: string } | null>;
  isPairingEligible(text: unknown, record: unknown, scope: unknown, now: number): Promise<boolean>;
}

export type PublicKey = Parameters<typeof globalThis.crypto.subtle.verify>[1];
export interface PairingStore {
  // Unique digest. Never persist QR text or signatures.
  insert(record: Challenge): Promise<void>;
  find(scope: Scope, digest: string): Promise<Challenge | null>;
  // Independently established ownership, immutable key identity. No push or request keys.
  candidate(scope: Scope, binding: Binding): Promise<PublicKey | null>;
  // One transaction: recheck live scope, candidate key and revocation, conditionally
  // consume exactly one identical unused record (including v1, tenant/user/session,
  // digest and issued <= DB now < expiry), insert binding or roll back both.
  consumeAndEnroll(record: Challenge, binding: Binding, key: PublicKey): Promise<boolean>;
  // Only active bindings of this tenant/user. Revocation permanently retires the
  // exact key and must serialize with enrollment and decision claims.
  list(scope: Scope): Promise<Binding[]>;
  revoke(scope: Scope, binding: Binding): Promise<boolean>;
}

const denied = { status: 403, body: { error: "denied" } } as const;
const invalid = { status: 400, body: { error: "invalid" } } as const;
export const unavailable = { status: 503, body: { error: "unavailable" } } as const;
const ok = <T>(body: T) => ({ status: 200, body } as const);
export type Operation = "issue" | "enroll" | "list" | "revoke";

export function pairingService(protocol: PairingProtocol, store: PairingStore, now = Date.now) {
  return async (operation: Operation, authenticated: unknown, body: unknown) => {
    try {
      const auth = scopeSchema.safeParse(authenticated);
      if (!auth.success) return denied;
      const scope = auth.data;
      switch (operation) {
        case "issue": {
          if (!empty.safeParse(body).success) return invalid;
          const issued = await protocol.issuePairingChallenge(scope, now());
          if (!issued) return unavailable;
          await store.insert(issued.record);
          return ok({ qrText: issued.qrText, link: pairingLink(issued.qrText), expiresAtMs: issued.record.expiresAtMs });
        }
        case "enroll": {
          const parsed = enrollSchema.safeParse(body);
          if (!parsed.success) return invalid;
          const { qrText, signature, deviceId, keyId } = parsed.data;
          const binding = { deviceId, keyId };
          const qr = await protocol.parsePairingQr(qrText);
          if (!qr) return denied;
          const record = await store.find(scope, qr.challengeHash);
          if (!record || !await protocol.isPairingEligible(qrText, record, scope, now())) return denied;
          const key = await store.candidate(scope, binding);
          if (key?.type !== "public" || key.algorithm.name !== "ECDSA" ||
              !("namedCurve" in key.algorithm) || key.algorithm.namedCurve !== "P-256") return denied;
          const valid = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key,
            new Uint8Array(Buffer.from(signature, "base64url")),
            new TextEncoder().encode(enrollmentInput(scope, qr.challengeHash, binding)));
          if (!valid || !await store.consumeAndEnroll(record, binding, key)) return denied;
          return ok(binding);
        }
        case "list": {
          if (!empty.safeParse(body).success) return invalid;
          const devices = await store.list(scope);
          return ok({ devices: bindingSchema.array().parse(devices) });
        }
        case "revoke": {
          const parsed = revokeSchema.safeParse(body);
          if (!parsed.success) return invalid;
          const { deviceId, keyId } = parsed.data;
          const binding = { deviceId, keyId };
          return await store.revoke(scope, binding) ? ok(binding) : denied;
        }
        default: return invalid;
      }
    } catch {
      return unavailable;
    }
  };
}
