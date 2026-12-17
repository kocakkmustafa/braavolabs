import { Binding, Scope, enrollSchema, scopeSchema } from "./contract";
import { beginSchema, fingerprint } from "./delegation-contract";
import { PairingProtocol, PairingStore, PublicKey, pairingService, unavailable } from "./service";

export type ApprovedGrant = Readonly<Scope & Binding & {
  intentId: string;
  challengeHash: string;
  phoneSession: string;
  fingerprint: string;
  publicKey: string;
  authorizedAt: number;
  validUntil: number;
}>;

export interface EnrollmentAuthority<C> {
  // Only a durable, independently approved grant for this authenticated phone.
  phone(context: C): Promise<Scope | null>;
  approved(phone: Scope, challengeHash: string): Promise<ApprovedGrant | null>;
  // Return a request-local #617 adapter. The final write additionally needs
  // session locks in the SAME transaction, so the old adapter alone cannot bind.
  credentials(grant: ApprovedGrant): PairingStore & {
    // Recheck grant, both sessions, DB clock, immutable key fingerprint and
    // revocation under lock. Claim the grant AND perform #617 challenge
    // consumption + enrollment together. Any mismatch rolls back all effects.
    consumeLive(grant: ApprovedGrant, record: Parameters<PairingStore["consumeAndEnroll"]>[0],
      binding: Binding, verifiedKey: PublicKey): Promise<boolean>;
  };
}

// Wrap the unchanged v1 phone request. Never route it to bare consumeAndEnroll.
export function delegatedEnrollment<C>(protocol: PairingProtocol, auth: EnrollmentAuthority<C>, now = Date.now) {
  return async (context: C, body: unknown) => {
    const denied = { status: 403, body: { error: "denied" } } as const;
    try {
      const actor = scopeSchema.safeParse(await auth.phone(context));
      if (!actor.success) return denied;
      const parsed = enrollSchema.safeParse(body);
      if (!parsed.success) return { status: 400, body: { error: "invalid" } } as const;
      const phone = actor.data;
      const qr = await protocol.parsePairingQr(parsed.data.qrText);
      if (!qr) return denied;
      const grant = await auth.approved(phone, qr.challengeHash);
      const time = now();
      if (!grant || grant.phoneSession !== phone.sessionId || grant.sessionId === phone.sessionId ||
          grant.userId !== phone.userId || grant.tenantId !== phone.tenantId ||
          grant.keyId !== parsed.data.keyId || grant.deviceId !== parsed.data.deviceId ||
          grant.challengeHash !== qr.challengeHash || !/^[0-9a-f]{64}$/.test(grant.intentId) ||
          !beginSchema.shape.publicKey.safeParse(grant.publicKey).success ||
          fingerprint(grant.publicKey) !== grant.fingerprint ||
          !(grant.authorizedAt <= time && time < grant.validUntil && grant.validUntil - grant.authorizedAt <= 60000)) {
        return denied;
      }
      const origin = { tenantId: phone.tenantId, userId: phone.userId, sessionId: grant.sessionId };
      const store = auth.credentials(grant);
      const service = pairingService(protocol, {
        insert: store.insert.bind(store), list: store.list.bind(store), revoke: store.revoke.bind(store),
        find: store.find.bind(store), candidate: store.candidate.bind(store),
        consumeAndEnroll: (record, binding, key) => {
          if (grant.authorizedAt < record.issuedAtMs || grant.validUntil > record.expiresAtMs) {
            return Promise.resolve(false);
          }
          return store.consumeLive(grant, record, binding, key);
        },
      }, now);
      return await service("enroll", origin, parsed.data);
    } catch { return unavailable; }
  };
}
