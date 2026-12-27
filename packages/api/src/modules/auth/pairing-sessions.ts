import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Request } from "express";
import { type AuthorityTransaction, NothingDone, undone } from "../../lib/device-credential-store";
import type { Prisma } from "@prisma/client";
import { redis } from "../../lib/redis";
import { currentTenantId, runWithTenant, currentTenantContext } from "../../lib/tenant-context";
import { scopeSchema, type Scope } from "../device-pairing/contract";
import { decisionSchema, fingerprint } from "../device-pairing/delegation-contract";
import { ownerPurpose } from "../device-pairing/delegation";
import { comparePassword } from "./password-hash";

type Side = "owner" | "phone";
type Account = Pick<Scope, "tenantId" | "userId">;
let executor: AuthorityTransaction | undefined;

let databaseRetirement = false;
export function configurePairingSessions(transaction: AuthorityTransaction, retireOnPasswordChange = false) {
  if (executor) throw new Error("Pairing authority already configured");
  executor = transaction;
  databaseRetirement = retireOnPasswordChange;
}

function authority() {
  if (!executor || process.env.PAIRING_PASSWORD_SESSIONS !== "true") throw new Error("Pairing unavailable");
  return executor;
}

type Tx = Prisma.TransactionClient;

async function lock(tx: Tx, { tenantId, userId }: Account) {
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} AND tenant_id = ${tenantId} FOR UPDATE`;
}

async function audit(tx: Tx, account: Account, event: "authenticated" | "retired" | "reauthenticated") {
  await tx.activityLog.create({ select: { id: true }, data: {
    tenantId: account.tenantId, actor: account.userId, action: "pairing." + event, resource: "device_pairing",
  } });
}

async function retire(tx: Tx, account: Account) {
  return (await tx.pairingSession.updateMany({
    where: { ...account, revokedAt: null }, data: { revokedAt: new Date() },
  })).count;
}

function revocationExecutor() {
  if (!executor && process.env.PAIRING_PASSWORD_SESSIONS === "true") throw new Error("Pairing revocation unavailable");
  return executor;
}

export async function retirePairingSessions(userId: string): Promise<void> {
  const transaction = revocationExecutor();
  if (!transaction) return;
  if (databaseRetirement && !currentTenantId()) {
    // Pre-auth logout supplies only a verified subject. Resolve its tenant
    // on the existing auth connection before entering the isolated executor.
    if (currentTenantContext()?.kind !== "system") throw new Error("Missing logout context");
    const { prisma } = await import("../../lib/db");
    const user = await prisma.user.findUnique({ where: { id: userId }, select: { tenantId: true } });
    if (!user) return;
    return runWithTenant(user.tenantId, () => retirePairingSessions(userId));
  }
  await undone(() => transaction(async tx => {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { tenantId: true } });
    if (!user) return;
    const account = { userId, tenantId: user.tenantId };
    if (currentTenantId() && currentTenantId() !== account.tenantId) throw new Error("Invalid pairing account");
    // The log row before the person, taken back when no session was open.
    await audit(tx, account, "retired");
    await lock(tx, account);
    if (!await retire(tx, account)) throw new NothingDone();
  }), undefined);
}

// Reset and retirement must commit together even if Redis revocation fails.
export async function resetWithRetirement(account: Account, update: (tx?: Tx) => Promise<number>) {
  const transaction = revocationExecutor();
  // The restricted login may never change a password. The DB trigger
  // commits retirement in the ordinary reset transaction.
  if (!transaction || databaseRetirement) return update();
  return transaction(async tx => {
    // This executor writes the password itself, so it may hold the workspace too: before the person, as closing an account does.
    await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${account.tenantId} FOR KEY SHARE`;
    await lock(tx, account);
    const count = await update(tx);
    if (count === 1 && await retire(tx, account)) await audit(tx, account, "retired");
    return count;
  });
}

function accountOf(subject: Account) {
  const { tenantId, userId } = subject;
  if (!tenantId || currentTenantId() !== tenantId || !userId) throw new Error("Invalid pairing account");
  return { tenantId, userId };
}

// Only fresh credentials on a verified password account. Never derive a
// pairing handle from access/refresh tokens, push sessions or QR payloads.
async function allowed(account: Account, password: string) {
  if (!password || typeof password !== "string" || Buffer.byteLength(password) > 72) return null;
  const key = "pairing:attempts:" + account.userId;
  const attempts = await redis.eval(
    "local n = redis.call('INCR', KEYS[1]) if n == 1 then redis.call('EXPIRE', KEYS[1], 300) end return n",
    1, key,
  );
  if (typeof attempts !== "number" || attempts < 1 || attempts > 10) return null;
  return true;
}

async function authenticate(tx: Tx, account: Account, password: string) {
  await lock(tx, account);
  const row = await tx.user.findFirst({
    where: { id: account.userId, tenantId: account.tenantId, emailVerifiedAt: { not: null },
      ...(databaseRetirement ? { role: { in: ["OWNER" as const, "ADMIN" as const] } } : {}) },
    select: { passwordHash: true },
  });
  return row?.passwordHash && await comparePassword(password, row.passwordHash) ? row.passwordHash : null;
}

function session(account: Account, side: Side, secret: string, hash: string) {
  const sessionId = createHmac("sha256", secret)
    .update(JSON.stringify(["pairing.v1", account.tenantId, account.userId, side, hash])).digest("hex");
  return scopeSchema.parse({ ...account, sessionId });
}

export async function startPairingSession(subject: Account, side: Side, password: string) {
  const account = accountOf(subject);
  const transaction = authority();
  if ((side !== "phone" && side !== "owner") || !await allowed(account, password)) return null;
  const secret = randomBytes(32).toString("hex");
  return undone(() => transaction(async tx => {
    // The log row before the person, taken back when the password was wrong.
    await audit(tx, account, "authenticated");
    const hash = await authenticate(tx, account, password);
    if (!hash) throw new NothingDone();
    const authenticatedAt = new Date();
    await tx.pairingSession.create({ data: {
      ...account, id: session(account, side, secret, hash).sessionId, side, authenticatedAt,
      expiresAt: new Date(authenticatedAt.getTime() + 300_000),
    } });
    return secret;
  }), null);
}

async function resolve(account: Account, side: Side, secret: string) {
  if (typeof secret !== "string" || !/^[a-f0-9]{64}$/.test(secret)) return null;
  return authority()(async tx => {
    const row = await tx.user.findFirst({ where: { id: account.userId, tenantId: account.tenantId,
      emailVerifiedAt: { not: null },
      ...(databaseRetirement ? { role: { in: ["OWNER" as const, "ADMIN" as const] } } : {}) }, select: { passwordHash: true } });
    if (!row?.passwordHash) return null;
    const actor = session(account, side, secret, row.passwordHash);
    const now = new Date();
    return await tx.pairingSession.findFirst({ where: { ...account, id: actor.sessionId, side,
      revokedAt: null, authenticatedAt: { lte: now }, expiresAt: { gt: now } }, select: { id: true } }) ? actor : null;
  });
}

export async function bindPairingRequest(map: WeakMap<Request, Scope>, req: Request, side: Side, secret: string) {
  map.delete(req);
  if (!req.auth) return false;
  const actor = await resolve(accountOf(req.auth), side, secret);
  if (!actor) return false;
  map.set(req, actor);
  return true;
}

export async function confirmPairingDecision(subject: Account, secret: string, body: unknown, password: string) {
  const account = accountOf(subject);
  const parsed = decisionSchema.safeParse(body);
  if (!parsed.success) return false;
  const actor = await resolve(account, "owner", secret);
  if (!actor) return false;
  const { intentId, decision } = parsed.data;
  const { pairingAuthority } = await import("../../lib/pairing-authority");
  const row = await pairingAuthority(actor, authority()).store.reviewed(actor, intentId);
  if (!row || fingerprint(row.publicKey) !== parsed.data.fingerprint) return false;
  const purposeHash = ownerPurpose(row, decision);
  if (!await allowed(account, password)) return false;
  return undone(() => authority()(async tx => {
    await audit(tx, account, "reauthenticated"); // first, as above
    const hash = await authenticate(tx, account, password);
    if (!hash || session(account, "owner", secret, hash).sessionId !== actor.sessionId) throw new NothingDone();

    const verifiedAt = new Date();
    if (verifiedAt.getTime() >= row.challenge.expiresAtMs || verifiedAt.getTime() < row.reviewedAt ||
        await tx.pairingSession.count({ where: { ...account, OR: [{ id: actor.sessionId, side: "owner" }, { id: row.phoneSession, side: "phone" }], revokedAt: null,
          authenticatedAt: { lte: verifiedAt }, expiresAt: { gt: verifiedAt } } }) !== 2 ||
        !await tx.pairingIntent.findFirst({ where: { ...actor, id: intentId, decision: null,
          reviewedAt: new Date(row.reviewedAt) }, select: { id: true } })) throw new NothingDone();
    const receipt = await tx.pairingReceipt.createMany({ data: [
      { ...actor, id: randomUUID(), purposeHash, verifiedAt },
    ], skipDuplicates: true });
    if (receipt.count !== 1) throw new NothingDone();
    return true;
  }), false);
}
