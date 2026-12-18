import type { PairingChallenge, PairingIntent, Prisma } from "@prisma/client";
import { scopeSchema, type Scope } from "../modules/device-pairing/contract";
import { ownerPurpose, type DelegationAuthority, type DelegationStore, type Intent, type Reviewed } from "../modules/device-pairing/delegation";
import { fingerprint } from "../modules/device-pairing/delegation-contract";
import type { EnrollmentAuthority } from "../modules/device-pairing/delegated-enrollment";
import type { Challenge } from "../modules/device-pairing/service";
import { requirePairingActor, auditPairing, deviceCredentialStore, type AuthorityTransaction } from "./device-credential-store";
import { currentTenantId } from "./tenant-context";

function challenge(row: PairingChallenge | null): Challenge | null {
  if (!row || row.version !== BigInt(1) || row.consumedAt) return null;
  const { tenantId, userId, sessionId, challengeHash } = row;
  return { tenantId, userId, sessionId, challengeHash, version: 1, consumedAtMs: null,
    issuedAtMs: row.issuedAt.getTime(), expiresAtMs: row.expiresAt.getTime() };
}

function identity(row: Intent) {
  const { tenantId, userId, sessionId, challengeHash } = row.challenge;
  return { tenantId, userId, sessionId, challengeHash, id: row.intentId,
    phoneSession: row.phoneSession, deviceId: row.deviceId, keyId: row.keyId,
    publicKey: row.publicKey, createdAt: new Date(row.createdAt) };
}

// Bind once per request to a server-authenticated principal. No default
// transaction or session issuer. The ordinary application role cannot access
// these facts. Never construct from a scan, push registration or request body.
export function pairingAuthority(verified: Scope, transaction: AuthorityTransaction) {
  const actor = scopeSchema.parse(verified);
  const account = { tenantId: actor.tenantId, userId: actor.userId };
  const owns = (s: typeof account) => s.tenantId === actor.tenantId && s.userId === actor.userId;
  const same = (s: Scope) => owns(s) && s.sessionId === actor.sessionId;

  const scoped: AuthorityTransaction = action => transaction(async tx => {
    if (currentTenantId() !== actor.tenantId ||
        !await tx.user.findFirst({ where: { id: actor.userId, tenantId: actor.tenantId }, select: { id: true } })) {
      throw new Error("Invalid authority scope");
    }
    await requirePairingActor(tx, actor);
    return action(tx);
  });

  async function live(side: "phone" | "owner") {
    const now = new Date();
    const row = await scoped(tx => tx.pairingSession.findFirst({
      where: { ...account, id: actor.sessionId, side, revokedAt: null,
        authenticatedAt: { lte: now }, expiresAt: { gt: now } }, select: { id: true },
    }));
    return row ? { ...actor } : null;
  }

  async function read(tx: Prisma.TransactionClient, row: PairingIntent | null): Promise<Intent | null> {
    if (!row || !owns(row)) return null;
    const c = challenge(await tx.pairingChallenge.findFirst({ where: {
      ...account, sessionId: row.sessionId, challengeHash: row.challengeHash,
    } }));
    return c && { challenge: c, intentId: row.id, deviceId: row.deviceId, keyId: row.keyId,
      phoneSession: row.phoneSession, publicKey: row.publicKey, createdAt: row.createdAt.getTime() };
  }

  async function reviewed(tx: Prisma.TransactionClient, query: { id: string } | { challengeHash: string }): Promise<Reviewed | null> {
    const row = await tx.pairingIntent.findFirst({ where: { ...actor, ...query, decision: null, reviewedAt: { not: null } } });
    const intent = await read(tx, row);
    return intent && row?.reviewedAt ? { ...intent, reviewedAt: row.reviewedAt.getTime() } : null;
  }

  const authority: DelegationAuthority<void> = {
    session: (_, op) => live(op === "begin" || op === "prove" ? "phone" : "owner"),
    async stepUp(_, purposeHash) {
      const row = await scoped(tx => tx.pairingReceipt.findFirst({ where: { ...actor, purposeHash, consumedAt: null } }));
      return row && { ...actor, purposeHash, receiptId: row.id, verifiedAt: row.verifiedAt.getTime() };
    },
  };

  const store: DelegationStore = {
    async challenge(user, challengeHash) {
      if (!owns(user)) return null;
      return challenge(await scoped(tx => tx.pairingChallenge.findFirst({ where: { ...account, challengeHash } })));
    },
    async begin(row) {
      if (!owns(row.challenge) || row.phoneSession !== actor.sessionId) return false;
      return scoped(async tx => {
        const result = await tx.pairingIntent.createMany({ data: [identity(row)], skipDuplicates: true });
        if (result.count !== 1) return false;
        await auditPairing(tx, actor, row.challenge.challengeHash, "begin");
        return true;
      });
    },
    async pending(phone, id) {
      if (!same(phone)) return null;
      return scoped(async tx => read(tx, await tx.pairingIntent.findFirst({
        where: { ...account, id, phoneSession: actor.sessionId, provenAt: null },
      })));
    },
    async prove(row) {
      if (!owns(row.challenge) || row.phoneSession !== actor.sessionId) return false;
      return scoped(async tx => {
        const result = await tx.pairingIntent.updateMany({
          where: { ...identity(row), provenAt: null }, data: { provenAt: new Date() },
        });
        if (result.count !== 1) return false;
        await auditPairing(tx, actor, row.challenge.challengeHash, "prove");
        return true;
      });
    },
    async review(owner, challengeHash) {
      if (!same(owner)) return null;
      return scoped(async tx => {
        const result = await tx.pairingIntent.updateMany({
          where: { ...actor, challengeHash, provenAt: { not: null }, reviewedAt: null },
          data: { reviewedAt: new Date() },
        });
        if (result.count === 1) await auditPairing(tx, actor, challengeHash, "review");
        return reviewed(tx, { challengeHash });
      });
    },
    async reviewed(owner, id) {
      return same(owner) ? scoped(tx => reviewed(tx, { id })) : null;
    },
    async decideOnce(row, receipt, decision, grant) {
      if (!same(row.challenge) || !same(receipt) || receipt.purposeHash !== ownerPurpose(row, decision) ||
          (decision === "APPROVE") !== !!grant) return false;
      return scoped(async tx => {
        const stored = await reviewed(tx, { id: row.intentId });
        if (!stored || ownerPurpose(stored, decision) !== receipt.purposeHash) return false;
        const fact = await tx.pairingReceipt.findFirst({ where: { ...actor, id: receipt.receiptId,
          purposeHash: receipt.purposeHash, verifiedAt: new Date(receipt.verifiedAt), consumedAt: null } });
        if (!fact) return false;
        // Immutable facts. The trigger locks both sessions, receipt and QR,
        // checks DB time, consumes the receipt and inserts the exact grant.
        const result = await tx.pairingIntent.updateMany({
          where: { ...identity(row), reviewedAt: new Date(row.reviewedAt), decision: null },
          data: { decision, receiptId: fact.id, authorizedAt: grant && new Date(grant.authorizedAt),
            validUntil: grant && new Date(grant.validUntil) },
        });
        if (!result.count) return false;
        if (!await tx.pairingReceipt.findFirst({ where: { ...actor, id: fact.id, consumedAt: { not: null } } })) {
          throw new Error("Missing receipt consumption");
        }
        await auditPairing(tx, actor, stored.challenge.challengeHash, decision === "APPROVE" ? "approve" : "deny");
        return true;
      });
    },
  };

  const enrollment: EnrollmentAuthority<void> = {
    phone: () => live("phone"),
    async approved(phone, challengeHash) {
      if (!same(phone)) return null;
      const row = await scoped(tx => tx.pairingIntent.findFirst({ where: {
        ...account, phoneSession: actor.sessionId, challengeHash, decision: "APPROVE", claimedAt: null,
      } }));
      if (!row?.authorizedAt || !row.validUntil) return null;
      const { sessionId, phoneSession, publicKey, keyId, deviceId } = row;
      return { ...account, sessionId, phoneSession, publicKey, keyId, deviceId, challengeHash,
        intentId: row.id, authorizedAt: row.authorizedAt.getTime(), validUntil: row.validUntil.getTime(),
        fingerprint: fingerprint(publicKey) };
    },
    credentials(grant) {
      if (!owns(grant) || grant.phoneSession !== actor.sessionId) throw new Error("Invalid delegation");
      const origin = { ...account, sessionId: grant.sessionId };
      const credentials = deviceCredentialStore(origin, actor.sessionId, { id: grant.intentId, transaction: scoped });
      return {
        ...credentials,
        consumeAndEnroll: async () => false,
        async consumeLive(current, record, binding, key) {
          if (current !== grant || current.challengeHash !== record.challengeHash ||
              current.deviceId !== binding.deviceId || current.keyId !== binding.keyId ||
              fingerprint(current.publicKey) !== current.fingerprint) return false;
          return credentials.consumeAndEnroll(record, binding, key);
        },
      };
    },
  };
  return { authority, store, enrollment };
}
