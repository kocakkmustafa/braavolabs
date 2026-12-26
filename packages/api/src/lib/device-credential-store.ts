import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { bindingSchema, scopeSchema, type Binding, type Scope } from "../modules/device-pairing/contract";
import type { Challenge, PairingStore, PublicKey } from "../modules/device-pairing/service";
import { tenantTx } from "./db";
import { currentTenantId } from "./tenant-context";

async function decode(hex: string): Promise<PublicKey> {
  return crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(hex, "hex")),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
}

// A domain-separated correlation id only. Never log QR text, hashes used
// for lookup, intent/session ids, bindings, keys, signatures or receipts.
export async function auditPairing(tx: Prisma.TransactionClient, scope: Scope, challengeHash: string,
  event: "issue" | "begin" | "prove" | "review" | "approve" | "deny" | "enroll" | "revoke") {
  await tx.activityLog.create({ select: { id: true }, data: {
    tenantId: scope.tenantId, actor: scope.userId, action: "pairing." + event,
    resource: "device_pairing",
    resourceId: createHash("sha256").update("braavo.audit.pairing.v1:" + challengeHash).digest("hex"),
  } });
}

/**
 * Every step of a pairing writes its log row first. The row holds the workspace, and only then the person is locked: the
 * order of closing an account (user/account-closure.ts), so neither waits for the other. The pairing role needs no right on
 * the workspace for it. This error takes the row back when the step did nothing.
 */
export class NothingDone extends Error {}
export async function undone<T>(work: () => Promise<T>, nothing: T): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof NothingDone) return nothing;
    throw err;
  }
}

const digest = /^[a-f0-9]{64}$/;
const active = { enrolledAt: { not: null }, revokedAt: null };

// Internal and unmounted. Construct per request from an independently verified
// origin (or delegation) and authenticated phone session, never from scan data.
// Session liveness must also be enforced by that authority at activation.
export type AuthorityTransaction = <T>(action: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
/** Locks the person itself, after `first`. */
export type ActorTransaction = <T>(action: (tx: Prisma.TransactionClient) => Promise<T>,
  first?: (tx: Prisma.TransactionClient) => Promise<void>) => Promise<T>;

let configured: AuthorityTransaction | undefined;
export async function requirePairingActor(tx: Prisma.TransactionClient, actor: Scope) {
  if (!configured) return;
  const [member] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users WHERE id = ${actor.userId} AND tenant_id = ${actor.tenantId}
      AND email_verified_at IS NOT NULL AND role IN ('ADMIN','OWNER') FOR SHARE`;
  if (!member) throw new Error("Ineligible pairing actor");
}

export function configureCredentialExecutor(transaction: AuthorityTransaction) {
  if (configured) throw new Error("Credential executor already configured");
  configured = transaction;
}

// EK1-06: read-only liveness checks of enrolled phones (media caller
// identity) run in the same dedicated pairing executor; undefined when absent.
export function pairingAuthority(): AuthorityTransaction | undefined {
  return configured;
}

export function deviceCredentialStore(origin: Scope, authenticatedPhone?: string,
  delegation?: { id: string; transaction: ActorTransaction }, transaction?: AuthorityTransaction): PairingStore & {
  // Proof preflight only. Decision writes must independently lock/recheck the key.
  activeKey(scope: Scope, binding: Binding): Promise<PublicKey | null>;
} {
  const owner = scopeSchema.parse(origin);
  const { tenantId, userId, sessionId } = owner;
  const account = { tenantId, userId };
  const phoneSession = scopeSchema.shape.sessionId.optional().parse(authenticatedPhone);
  const candidates = new WeakMap<PublicKey, string>();

  /** `first` runs before the session and the person are locked. */
  function scoped<T>(scope: Scope, work: (tx: Prisma.TransactionClient) => Promise<T>,
    first?: (tx: Prisma.TransactionClient) => Promise<void>) {
    if (currentTenantId() !== tenantId || scope.tenantId !== tenantId ||
        scope.userId !== userId || scope.sessionId !== sessionId) throw new Error("Invalid pairing scope");
    if (delegation) return delegation.transaction(work, first);
    return (transaction ?? configured ?? tenantTx)(async tx => {
      const user = await tx.user.findFirst({ where: { id: userId, tenantId }, select: { id: true } });
      if (!user) throw new Error("Invalid pairing owner");
      await first?.(tx);
      if (configured) {
        const [live] = await tx.$queryRaw<{ id: string }[]>`
          SELECT s.id FROM pairing_sessions s JOIN users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
          WHERE s.id = ${sessionId} AND s.user_id = ${userId} AND s.tenant_id = ${tenantId}
            AND s.side = 'owner' AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
            AND u.role IN ('ADMIN','OWNER') AND u.email_verified_at IS NOT NULL
          FOR SHARE OF s,u`;
        if (!live) throw new Error("Inactive pairing owner");
      }
      return work(tx);
    });
  }

  return {
    async insert(record) {
      if (record.version !== 1 || record.consumedAtMs !== null || typeof record.challengeHash !== "string" ||
          !digest.test(record.challengeHash)) throw new Error("Invalid pairing record");
      const data = { ...owner, challengeHash: record.challengeHash, version: BigInt(1),
        issuedAt: new Date(record.issuedAtMs), expiresAt: new Date(record.expiresAtMs) };
      await scoped(record, async tx => {
        await tx.pairingChallenge.create({ data });
      }, tx => auditPairing(tx, owner, data.challengeHash, "issue"));
    },
    async find(scope, challengeHash) {
      if (typeof challengeHash !== "string" || !digest.test(challengeHash)) return null;
      const row = await scoped(scope, tx => tx.pairingChallenge.findFirst({
        where: { ...owner, challengeHash, version: BigInt(1), consumedAt: null },
      }));
      return row && { ...owner, challengeHash, version: 1, issuedAtMs: row.issuedAt.getTime(),
        expiresAtMs: row.expiresAt.getTime(), consumedAtMs: null };
    },
    async candidate(scope, binding) {
      if (!phoneSession || phoneSession === sessionId) return null;
      const where = { ...owner, ...bindingSchema.parse(binding), phoneSession, delegationId: delegation?.id ?? null, enrolledAt: null, revokedAt: null };
      const row = await scoped(scope, tx => tx.deviceCredential.findFirst({ where, select: { publicKey: true } }));
      if (!row) return null;
      const key = await decode(row.publicKey);
      candidates.set(key, row.publicKey);
      return key;
    },
    async consumeAndEnroll(record: Challenge, binding, key) {
      const publicKey = candidates.get(key);
      if (!phoneSession || !publicKey || record.version !== 1 || record.consumedAtMs !== null ||
          typeof record.challengeHash !== "string" || !digest.test(record.challengeHash)) return false;
      const challenge = { ...owner, challengeHash: record.challengeHash, version: BigInt(1),
        issuedAt: new Date(record.issuedAtMs), expiresAt: new Date(record.expiresAtMs), consumedAt: null };
      const where = { ...owner, ...bindingSchema.parse(binding), publicKey, phoneSession,
        challengeHash: challenge.challengeHash, delegationId: delegation?.id ?? null, enrolledAt: null, revokedAt: null };
      return undone(() => scoped(record, async tx => {
        if (!await tx.pairingChallenge.findFirst({ where: challenge, select: { challengeHash: true } })) throw new NothingDone();
        // The DB trigger consumes the immutable challenge and stamps both rows
        // after locking them. Expiry or a lost race suppresses the UPDATE.
        const result = await tx.deviceCredential.updateMany({ where, data: { enrolledAt: new Date() } });
        if (result.count !== 1) throw new NothingDone();
        // A schema-only installation without the trigger must roll back too.
        const consumed = await tx.pairingChallenge.findFirst({
          where: { ...challenge, consumedAt: { not: null } }, select: { consumedAt: true },
        });
        if (!consumed) throw new Error("Challenge consumption missing");
        if (delegation && !await tx.pairingIntent.findFirst({
          where: { ...owner, id: delegation.id, publicKey, phoneSession, challengeHash: challenge.challengeHash,
            decision: "APPROVE", claimedAt: { not: null } }, select: { id: true },
        })) throw new Error("Missing delegation claim");
        return true;
      }, tx => auditPairing(tx, owner, challenge.challengeHash, "enroll")), false);
    },
    async list(scope) {
      return scoped(scope, tx => tx.deviceCredential.findMany({
        where: { ...account, ...active }, select: { deviceId: true, keyId: true }, orderBy: { keyId: "asc" },
      }));
    },
    async revoke(scope, binding) {
      const where = { ...account, ...bindingSchema.parse(binding), ...active };
      let challengeHash: string | undefined;
      return undone(() => scoped(scope, async tx => {
        if (challengeHash === undefined) return false;
        const result = await tx.deviceCredential.updateMany({
          where: { ...where, challengeHash }, data: { revokedAt: new Date() },
        });
        if (result.count !== 1) throw new NothingDone();
        return true;
      }, async tx => {
        const row = await tx.deviceCredential.findFirst({ where, select: { challengeHash: true } });
        challengeHash = row?.challengeHash;
        if (row) await auditPairing(tx, owner, row.challengeHash, "revoke");
      }), false);
    },
    async activeKey(scope, binding) {
      if (!phoneSession) return null;
      const where = { ...owner, ...bindingSchema.parse(binding), phoneSession, ...active };
      const row = await scoped(scope, tx => tx.deviceCredential.findFirst({ where, select: { publicKey: true } }));
      return row ? decode(row.publicKey) : null;
    },
  };
}
