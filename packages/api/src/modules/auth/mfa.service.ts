/**
 * BRA-118 (M-22): TOTP second factor + single-use recovery codes.
 *
 * Design rules (each one is covered by a test in __tests__/mfa.test.ts):
 *  - Opt-in per user. A user with no ENABLED row logs in exactly as before.
 *    A pending enrolment (secret issued, first code not yet confirmed) never
 *    gates login, so a half-finished setup cannot lock anyone out.
 *  - The login challenge is an OPAQUE random value kept in Redis, NOT a JWT.
 *    `authMiddleware` accepts any HS256 token signed with JWT_SECRET whose typ
 *    is not "refresh"; a challenge JWT would therefore be usable as an access
 *    token and bypass the second factor completely.
 *  - TOTP replay protection through an atomic "last accepted step" update.
 *  - Recovery codes: keyed hash at rest, redeemed with an atomic UPDATE ...
 *    WHERE used_at IS NULL (two parallel requests cannot both use one code).
 *  - Per-user failure counter + lock for every endpoint that checks a code, so
 *    a leaked password does not make the second factor brute-forceable.
 *  - The secret is encrypted (AES-GCM) with (tenant, user) bound as AAD and is
 *    returned to the client exactly once, at enrolment start.
 *  - Redis failure fails closed (503), like the password path.
 */
import crypto from "node:crypto";
import { comparePassword } from "./password-hash";
import { prisma, tenantTx } from "../../lib/db";
import { redis } from "../../lib/redis";
import { env } from "../../config/env";
import { AppError } from "../../middleware/error";
import { decryptForTenant, encryptForTenant } from "../../lib/encryption";
import {
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  otpauthUri,
  verifyTotp,
} from "../../lib/totp";

export const MFA_CHALLENGE_TTL_SECONDS = 5 * 60;
export const MFA_MAX_FAILURES = 5;
export const MFA_FAILURE_WINDOW_SECONDS = 15 * 60;
export const MFA_LOCK_SECONDS = 15 * 60;

export interface MfaUser {
  id: string;
  tenantId: string;
  email?: string;
}
export interface SecondFactorInput {
  /** 6-digit authenticator code. */
  code?: string;
  /** XXXXX-XXXXX recovery code. */
  recoveryCode?: string;
}
export interface ChallengeSubject {
  userId: string;
  tenantId: string;
  role: string;
}

const aad = (user: MfaUser) => `${user.tenantId}|user_mfa|${user.id}`;
const failKey = (userId: string) => `mfa:fail:${userId}`;
const lockKey = (userId: string) => `mfa:lock:${userId}`;
const challengeKey = (token: string) => `mfa:chal:${crypto.createHash("sha256").update(token).digest("hex")}`;

/** Key for recovery-code hashes: derived from the server secret, never stored. */
function recoveryKey(): Buffer {
  return Buffer.from(crypto.hkdfSync("sha256", env.ENCRYPTION_KEY, "", "braavolabs:mfa-recovery:v1", 32));
}

function redisUnavailable(): AppError {
  return new AppError(503, "Authentication service temporarily unavailable");
}

// ─── status ────────────────────────────────────────────────────────────────

/** True only for a user whose enrolment was confirmed. */
export async function userHasMfa(userId: string): Promise<boolean> {
  const row = await prisma.userMfa.findUnique({ where: { userId }, select: { enabledAt: true } });
  return Boolean(row?.enabledAt);
}

export async function getMfaStatus(userId: string): Promise<{ enabled: boolean; pendingEnrollment: boolean; recoveryCodesRemaining: number }> {
  const row = await prisma.userMfa.findUnique({ where: { userId }, select: { enabledAt: true } });
  const enabled = Boolean(row?.enabledAt);
  const recoveryCodesRemaining = enabled
    ? await prisma.mfaRecoveryCode.count({ where: { userId, usedAt: null } })
    : 0;
  return { enabled, pendingEnrollment: Boolean(row) && !enabled, recoveryCodesRemaining };
}

// ─── failure counter / lock ────────────────────────────────────────────────

export async function assertSecondFactorNotLocked(userId: string): Promise<void> {
  try {
    if (await redis.get(lockKey(userId))) {
      throw new AppError(429, "Too many incorrect verification codes. Try again in 15 minutes.");
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw redisUnavailable();
  }
}

/**
 * Reserves one attempt BEFORE the code is checked. INCR is atomic, so N parallel
 * requests cannot all slip past the limit: only the first MFA_MAX_FAILURES reach
 * the verifier, the rest get 429 (and the lock is set). Returns the reserved count.
 */
export async function reserveSecondFactorAttempt(userId: string): Promise<number> {
  let attempt: number;
  try {
    attempt = await redis.incr(failKey(userId));
    if (attempt === 1) await redis.expire(failKey(userId), MFA_FAILURE_WINDOW_SECONDS);
    if (attempt > MFA_MAX_FAILURES) {
      await redis.set(lockKey(userId), "1", "EX", MFA_LOCK_SECONDS);
    }
  } catch {
    throw redisUnavailable();
  }
  if (attempt > MFA_MAX_FAILURES) {
    throw new AppError(429, "Too many incorrect verification codes. Try again in 15 minutes.");
  }
  return attempt;
}

/**
 * Called after a wrong code whose attempt was already reserved (no second INCR).
 * When the reserved number reached the limit, the user's second factor is locked.
 * Returns true when it just locked.
 */
export async function lockSecondFactorIfExhausted(userId: string, attempt: number, tenantId?: string): Promise<boolean> {
  if (attempt < MFA_MAX_FAILURES) return false;
  try {
    await redis.set(lockKey(userId), "1", "EX", MFA_LOCK_SECONDS);
    await redis.del(failKey(userId));
  } catch {
    throw redisUnavailable();
  }
  if (tenantId) {
    // Audit trail: repeated wrong codes (possible guessing, or a stolen session probing).
    await prisma.activityLog.create({
      data: { tenantId, actor: userId, action: "auth.mfa_locked", resource: "user", resourceId: userId },
    });
  }
  return true;
}

export async function clearSecondFactorFailures(userId: string): Promise<void> {
  try {
    await redis.del(failKey(userId));
  } catch {
    /* counter cleanup only */
  }
}

// ─── second-factor check (TOTP or recovery code) ───────────────────────────

/**
 * Verifies exactly one factor for an ENABLED (or, with `allowPending`, a
 * pending) enrolment. Returns "totp" | "recovery" on success, null otherwise.
 * Does NOT touch the failure counter; callers decide (see requireSecondFactor).
 */
export async function checkSecondFactor(
  user: MfaUser,
  input: SecondFactorInput,
  options: { allowPending?: boolean; nowMs?: number } = {},
): Promise<"totp" | "recovery" | null> {
  const hasCode = typeof input.code === "string" && input.code.length > 0;
  const hasRecovery = typeof input.recoveryCode === "string" && input.recoveryCode.length > 0;
  if (hasCode === hasRecovery) return null; // exactly one factor per request

  const row = await prisma.userMfa.findUnique({ where: { userId: user.id } });
  if (!row) return null;
  if (!row.enabledAt && !options.allowPending) return null;

  if (hasCode) {
    let secret: string;
    try {
      secret = decryptForTenant(row.secretEnc, user.tenantId, aad(user));
    } catch {
      return null;
    }
    const last = row.lastStep === null ? null : Number(row.lastStep);
    const step = verifyTotp(secret, input.code!, options.nowMs ?? Date.now(), last);
    if (step === null) return null;
    // Atomic replay guard: only the request that moves lastStep forward wins.
    const moved = await prisma.userMfa.updateMany({
      where: {
        userId: user.id,
        OR: [{ lastStep: null }, { lastStep: { lt: BigInt(step) } }],
      },
      data: { lastStep: BigInt(step) },
    });
    return moved.count === 1 ? "totp" : null;
  }

  const normalized = normalizeRecoveryCode(input.recoveryCode!);
  if (!normalized) return null;
  const redeemed = await prisma.mfaRecoveryCode.updateMany({
    where: { userId: user.id, codeHash: hashRecoveryCode(normalized, recoveryKey()), usedAt: null },
    data: { usedAt: new Date() },
  });
  return redeemed.count === 1 ? "recovery" : null;
}

/** lock check → atomic attempt reservation → factor check → lock on exhaustion. Throws 401/429; returns the factor used. */
export async function requireSecondFactor(
  user: MfaUser,
  input: SecondFactorInput,
  options: { allowPending?: boolean } = {},
): Promise<"totp" | "recovery"> {
  await assertSecondFactorNotLocked(user.id);
  const attempt = await reserveSecondFactorAttempt(user.id);
  const factor = await checkSecondFactor(user, input, options);
  if (!factor) {
    await lockSecondFactorIfExhausted(user.id, attempt, user.tenantId);
    throw new AppError(401, "Invalid verification code");
  }
  await clearSecondFactorFailures(user.id);
  return factor;
}

// ─── login challenge (opaque, Redis-backed) ────────────────────────────────

export async function createMfaChallenge(subject: ChallengeSubject): Promise<string> {
  const token = crypto.randomBytes(32).toString("base64url");
  try {
    await redis.set(challengeKey(token), JSON.stringify(subject), "EX", MFA_CHALLENGE_TTL_SECONDS);
  } catch {
    throw redisUnavailable();
  }
  return token;
}

function parseSubject(raw: unknown): ChallengeSubject | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as Partial<ChallengeSubject>;
    if (typeof v.userId === "string" && typeof v.tenantId === "string" && typeof v.role === "string") {
      return { userId: v.userId, tenantId: v.tenantId, role: v.role };
    }
  } catch {
    /* fall through */
  }
  return null;
}

export async function peekMfaChallenge(token: string): Promise<ChallengeSubject | null> {
  if (typeof token !== "string" || token.length < 16 || token.length > 128) return null;
  try {
    return parseSubject(await redis.get(challengeKey(token)));
  } catch {
    throw redisUnavailable();
  }
}

/** Atomically takes the challenge; false when someone else already did (or it expired). */
export async function consumeMfaChallenge(token: string): Promise<boolean> {
  try {
    return parseSubject(await redis.call("GETDEL", challengeKey(token))) !== null;
  } catch {
    throw redisUnavailable();
  }
}

export async function discardMfaChallenge(token: string): Promise<void> {
  try {
    await redis.del(challengeKey(token));
  } catch {
    /* expires on its own */
  }
}

// ─── enrolment ─────────────────────────────────────────────────────────────

const PASSWORD_FAIL_LIMIT = 5;
async function requirePasswordIfSet(user: MfaUser & { passwordHash?: string | null }, password?: string): Promise<void> {
  if (!user.passwordHash) return; // OAuth-only account: no password to re-check
  const key = `mfa:pwfail:${user.id}`;
  try {
    if (Number((await redis.get(key)) ?? 0) >= PASSWORD_FAIL_LIMIT) {
      throw new AppError(429, "Too many incorrect passwords. Try again in 15 minutes.");
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw redisUnavailable();
  }
  const ok = typeof password === "string" && password.length > 0 && password.length <= 128 && (await comparePassword(password, user.passwordHash));
  if (!ok) {
    try {
      const n = await redis.incr(key);
      if (n === 1) await redis.expire(key, MFA_FAILURE_WINDOW_SECONDS);
    } catch {
      throw redisUnavailable();
    }
    throw new AppError(401, "Password is required to set up two-factor authentication");
  }
  try {
    await redis.del(key);
  } catch {
    /* counter cleanup only */
  }
}

/** Issues (or re-issues, while still pending) the secret. The secret is returned once, here. */
export async function beginEnrollment(
  user: Required<MfaUser> & { passwordHash?: string | null },
  password?: string,
): Promise<{ secret: string; otpauthUrl: string }> {
  // A stolen access token alone must not be able to put the account behind the
  // attacker's authenticator: an account that HAS a password proves it again here.
  await requirePasswordIfSet(user, password);
  const existing = await prisma.userMfa.findUnique({ where: { userId: user.id }, select: { enabledAt: true } });
  if (existing?.enabledAt) throw new AppError(409, "Two-factor authentication is already enabled");
  const secret = generateTotpSecret();
  const secretEnc = encryptForTenant(secret, user.tenantId, aad(user));
  // Atomic: only a still-pending row is replaced, so a concurrent confirm can
  // never be turned back off (and its secret swapped) by a late enrol request.
  const replaced = await prisma.userMfa.updateMany({
    where: { userId: user.id, enabledAt: null },
    data: { secretEnc, lastStep: null },
  });
  if (replaced.count === 0) {
    try {
      await prisma.userMfa.create({
        data: { userId: user.id, secretEnc, enabledAt: null, lastStep: null },
      });
    } catch {
      // The row exists and is not pending: it was enabled in the meantime.
      throw new AppError(409, "Two-factor authentication is already enabled");
    }
  }
  await prisma.activityLog.create({
    data: { tenantId: user.tenantId, actor: user.id, action: "auth.mfa_enroll_started", resource: "user", resourceId: user.id },
  });
  return { secret, otpauthUrl: otpauthUri(secret, user.email) };
}

async function storeRecoveryCodes(user: MfaUser): Promise<string[]> {
  const codes = generateRecoveryCodes();
  const key = recoveryKey();
  await tenantTx(async (tx) => {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId: user.id } });
    await tx.mfaRecoveryCode.createMany({
      data: codes.map((code) => ({
        userId: user.id,
        codeHash: hashRecoveryCode(normalizeRecoveryCode(code)!, key),
      })),
    });
  });
  return codes;
}

/** Confirms enrolment with the first code from the app; returns the recovery codes (shown once). */
export async function confirmEnrollment(user: MfaUser, code: string): Promise<{ recoveryCodes: string[] }> {
  await requireSecondFactor(user, { code }, { allowPending: true });
  const claimed = await prisma.userMfa.updateMany({
    where: { userId: user.id, enabledAt: null },
    data: { enabledAt: new Date() },
  });
  if (claimed.count !== 1) throw new AppError(409, "Two-factor authentication is already enabled");
  const recoveryCodes = await storeRecoveryCodes(user);
  await prisma.activityLog.create({
    data: { tenantId: user.tenantId, actor: user.id, action: "auth.mfa_enabled", resource: "user", resourceId: user.id },
  });
  return { recoveryCodes };
}

/** Turns the second factor off. Requires a valid code (or recovery code) so a stolen session alone cannot do it. */
export async function disableMfa(user: MfaUser, input: SecondFactorInput): Promise<void> {
  if (!(await userHasMfa(user.id))) throw new AppError(409, "Two-factor authentication is not enabled");
  await requireSecondFactor(user, input);
  await tenantTx(async (tx) => {
    await tx.mfaRecoveryCode.deleteMany({ where: { userId: user.id } });
    await tx.userMfa.deleteMany({ where: { userId: user.id } });
  });
  await prisma.activityLog.create({
    data: { tenantId: user.tenantId, actor: user.id, action: "auth.mfa_disabled", resource: "user", resourceId: user.id },
  });
}

/** Replaces all recovery codes (old ones stop working). Requires a valid TOTP code. */
export async function regenerateRecoveryCodes(user: MfaUser, code: string): Promise<{ recoveryCodes: string[] }> {
  if (!(await userHasMfa(user.id))) throw new AppError(409, "Two-factor authentication is not enabled");
  await requireSecondFactor(user, { code });
  const recoveryCodes = await storeRecoveryCodes(user);
  await prisma.activityLog.create({
    data: { tenantId: user.tenantId, actor: user.id, action: "auth.mfa_recovery_regenerated", resource: "user", resourceId: user.id },
  });
  return { recoveryCodes };
}
