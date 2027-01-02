import { resetWithRetirement, retirePairingSessions } from "./pairing-sessions";
/**
 * Auth Service — register, login, JWT generation, password reset.
 */

import type { Prisma } from "@prisma/client";
import bcrypt from "bcryptjs";
import { comparePassword, hashPassword } from "./password-hash";
import crypto from "crypto";
import jwt from "jsonwebtoken";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { sendWelcomeEmail, sendPasswordResetEmail, sendVerifyEmail } from "../../integrations/email-templates";
import { accountMailIsCounted, accountMailMayArrive, accountMailNotSaved } from "../../integrations/account-mail";
import { OAuth2Client, type TokenPayload } from "google-auth-library";
import { prisma, tenantTx } from "../../lib/db";
import { redis } from "../../lib/redis";
import { env } from "../../config/env";
import { AppError } from "../../middleware/error";
import { createPushSession, renewPushSession } from "../../lib/pushOwnership";
import { isPushSessionId } from "../../lib/pushCleanup";
import { logger } from "../../lib/logger";
import { endSessionsData, sameSessionVersion, signOutEverywhereEnabled } from "../../lib/session-version";
import { accountClosedError, refuseSessionOfClosedAccount, type ClosedAccountPass } from "../../lib/account-closure-pass";
import { askSecondStep, secondStepEnabled, secondStepRequired, type StepPassed } from "../../lib/second-step";
import { bindGoogleAuthClient } from "../../lib/egress-guard";
import { relaySealedEnvelopeEnabled } from "../relay/sealed";
import { applySignupReferral } from "./referral-signup";
import type { AuthPayload } from "../../middleware/auth";

function getGoogleClient(): OAuth2Client {
  if (!env.GOOGLE_CLIENT_ID) {
    throw new AppError(503, "Google OAuth not configured");
  }
  return bindGoogleAuthClient(new OAuth2Client(
    env.GOOGLE_CLIENT_ID,
    env.GOOGLE_CLIENT_SECRET,
    env.GOOGLE_REDIRECT_URI,
  ));
}

function signToken(payload: AuthPayload): string {
  return jwt.sign(payload as object, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as any,
    algorithm: "HS256",
  });
}

function signRefreshToken(payload: AuthPayload & { jti: string }): string {
  return jwt.sign({ ...payload as object, typ: "refresh" }, env.JWT_SECRET, {
    expiresIn: env.JWT_REFRESH_EXPIRES_IN as any,
    algorithm: "HS256",
  });
}

// Bcrypt hash of a random throwaway value, generated once per process at
// boot. Used in the constant-time login path so a missing-user response
// burns the same CPU as a real bcrypt.compare(), closing the timing oracle
// that would otherwise let an attacker enumerate registered emails by
// measuring response latency.
//
// Generating per-process (rather than compiling a constant into the
// binary) makes it impossible for an attacker who reads the source to
// time-correlate "this is the dummy path" responses against any known
// plaintext — every deployment gets a fresh, unguessable target hash.
const DUMMY_PASSWORD_HASH = bcrypt.hashSync(
  crypto.randomBytes(32).toString("hex"),
  12,
);

const REFRESH_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days

function refreshKey(userId: string, jti: string): string {
  return `refresh:${userId}:${jti}`;
}

export async function issueTokenPair(
  payload: AuthPayload,
  options: { pushSessionId?: string | null; secondStep?: StepPassed | "renewal" } = {},
): Promise<{ token: string; refreshToken: string }> {
  // Every way in ends here, so none goes around the second step. Before the closure: its pass is given only to the owner.
  if (!options.secondStep) await askSecondStep(payload);
  // Every sign-in and refresh passes here: a closed account gets no session.
  await refuseSessionOfClosedAccount(payload);
  // New authenticated login creates a SID; refresh explicitly preserves or
  // omits it. A legacy/retired refresh must never mint fresh push authority.
  // The number was read together with the credential, so a sign-in that raced a sign-out or a reset carries the
  // old one and is refused. A caller that forgets it gets a session that a raised number refuses.
  const { pushSessionId: _ignored, tokenVersion, signedInAt: _then, byRecoveryCode: _how, ...identity } = payload;
  const version = signOutEverywhereEnabled() ? { tv: tokenVersion ?? 0 } : {};
  // When and how the person came in. A renewed session is no fresh proof, so it does not carry these on.
  const proof = secondStepEnabled() && options.secondStep !== "renewal"
    ? { sat: Math.floor(Date.now() / 1000), ...(options.secondStep === "recovery" ? { rec: true } : {}) } : {};
  const isNew = options.pushSessionId === undefined;
  const sid = isNew ? crypto.randomUUID() : options.pushSessionId;
  const jti = crypto.randomBytes(16).toString("hex");
  const sign = (enabled: boolean) => {
    const claims = { ...identity, ...version, ...proof, ...(enabled && sid ? { pushSessionId: sid } : {}) };
    return { token: signToken(claims), refreshToken: signRefreshToken({ ...claims, jti }) };
  };
  let tokens = sign(Boolean(sid));
  try {
    await redis.set(refreshKey(payload.userId, jti), "1", "EX", REFRESH_TTL_SECONDS);
  } catch {
    throw new AppError(503, "Authentication service temporarily unavailable");
  }
  if (sid) {
    try {
      const access = jwt.decode(tokens.token) as { exp: number };
      const refresh = jwt.decode(tokens.refreshToken) as { exp: number };
      const expiresAt = new Date(Math.max(access.exp, refresh.exp) * 1000);
      const active = isNew
        ? await createPushSession(payload, sid, expiresAt)
        : await renewPushSession(payload, sid, expiresAt);
      if (!active) tokens = sign(false);
    } catch (error) {
      // Push-only outage/schema transition must not become a global login
      // cutoff. The device endpoint rejects these ordinary tokens with 428.
      logger.warn({ error }, "Push authority unavailable; ordinary authentication remains available");
      tokens = sign(false);
    }
  }
  return tokens;
}

/** What a token says about its session. `tv`: lib/session-version.ts. */
export type SignedInAs = { userId: string; tenantId?: string; tv?: unknown };

type RefreshTokenPayload = AuthPayload & {
  tv?: unknown;
  typ?: string;
  jti?: string;
};

export async function refreshTokens(
  refreshToken: string,
): Promise<{ token: string; refreshToken: string; user: { id: string; email: string; name: string | null; role: string }; tenant: { id: string; name: string; slug: string; plan: string } }> {
  let decoded: RefreshTokenPayload;
  try {
    // Pin algorithm to HS256 — `jsonwebtoken` accepts any matching family by
    // default, so a future asymmetric-key code path or a downstream upgrade
    // could allow forged tokens to pass refresh without ever passing the
    // access-path's HS256 pin in middleware/auth.ts.
    decoded = jwt.verify(refreshToken, env.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as RefreshTokenPayload;
  } catch {
    throw new AppError(401, "Invalid or expired refresh token");
  }

  if (decoded.typ !== "refresh" || !decoded.jti) {
    throw new AppError(401, "Invalid refresh token type");
  }

  // Refresh-token revocation MUST fail closed: if Redis is down, a stolen
  // refresh token could otherwise be replayed indefinitely, since the only
  // gate that invalidates it on logout / rotation is the Redis allowlist.
  // Forcing re-login when Redis is unreachable keeps the security model
  // consistent with login (which already fails closed at line 316).
  const key = refreshKey(decoded.userId, decoded.jti);
  try {
    // Redis 7 (both compose targets) supports GETDEL. Consumption and deletion
    // must be one operation so two concurrent requests cannot both rotate it.
    const exists = await redis.call("GETDEL", key);
    if (!exists) {
      throw new AppError(401, "Refresh token has been revoked");
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Redis unreachable — fail closed: refuse the refresh.
    throw new AppError(503, "Authentication service temporarily unavailable");
  }

  // Re-read the user + tenant from the database so a tenant or role
  // change (invited / kicked / role downgrade) since the refresh token
  // was issued is reflected in the new access token. Without this the
  // client could hold a JWT carrying a stale tenantId/role for the
  // full TTL and silently operate against the wrong workspace.
  const user = await prisma.user.findUnique({
    where: { id: decoded.userId },
    include: { tenant: true },
  });
  if (!user) {
    throw new AppError(401, "User no longer exists");
  }
  // Also when Redis could not forget the key at the sign-out.
  if (signOutEverywhereEnabled() && !sameSessionVersion(decoded.tv, user.tokenVersion)) {
    throw new AppError(401, "Refresh token has been revoked");
  }

  const payload: AuthPayload = {
    userId: user.id,
    tenantId: user.tenantId,
    role: user.role,
    tokenVersion: user.tokenVersion,
  };

  const tokens = await issueTokenPair(payload, {
    pushSessionId: isPushSessionId(decoded.pushSessionId) ? decoded.pushSessionId : null,
    secondStep: "renewal",
  });
  return {
    token: tokens.token,
    refreshToken: tokens.refreshToken,
    user: { id: user.id, email: user.email, name: user.name, role: user.role },
    tenant: { id: user.tenant.id, name: user.tenant.name, slug: user.tenant.slug, plan: user.tenant.plan },
  };
}

/**
 * Short-lived (60s) one-time code that the OAuth callback emits in the
 * redirect URL instead of the bearer + refresh tokens themselves. The
 * SPA exchanges the code for tokens via POST /auth/oauth/exchange,
 * which means the tokens never appear in browser history, the URL bar,
 * the Referer header, or any reverse-proxy access log.
 *
 * Keyed by a fresh `crypto.randomBytes(32).toString("hex")` so the code
 * is unguessable; redis.set NX guarantees one-time use; 60s TTL is
 * enough for the browser to follow one redirect and POST it back, and
 * short enough that an exfiltrated code is useless almost immediately.
 */
const OAUTH_EXCHANGE_TTL_SECONDS = 60;

type OAuthTokenBundle = {
  token: string;
  refreshToken: string;
  user: { id: string; email: string; name: string | null; role: string };
  tenant: { id: string; name: string; slug: string; plan: string };
};

function oauthExchangeKey(code: string): string {
  return `oauth:exchange:${code}`;
}

export async function stashOAuthExchange(bundle: OAuthTokenBundle | ClosedAccountPass): Promise<string> {
  const code = crypto.randomBytes(32).toString("hex");
  // SETNX so a (vanishingly unlikely) code collision can't overwrite an
  // in-flight bundle and accidentally hand the wrong tenant's tokens to
  // a different browser tab.
  const ok = await redis.set(
    oauthExchangeKey(code),
    JSON.stringify(bundle),
    "EX",
    OAUTH_EXCHANGE_TTL_SECONDS,
    "NX",
  );
  if (!ok) {
    throw new AppError(500, "Failed to stash OAuth exchange — please retry sign-in");
  }
  return code;
}

export async function redeemOAuthExchange(code: string): Promise<OAuthTokenBundle> {
  const key = oauthExchangeKey(code);
  // GETDEL semantics — atomic read-and-clear so the code is single-use
  // even under concurrent redemption attempts.
  let raw: string | null;
  try {
    // `GETDEL` was added in Redis 6.2; ioredis exposes it via
    // .call("GETDEL", key) to stay compatible across server versions.
    raw = (await redis.call("GETDEL", key)) as string | null;
  } catch {
    // Redis 7 is the supported deployment. Never reopen a replay window
    // after an unsupported-command, connection or ambiguous response error.
    throw new AppError(503, "OAuth exchange unavailable — please retry sign-in");
  }
  if (!raw) {
    throw new AppError(401, "OAuth exchange code is invalid or already used");
  }
  let bundle: OAuthTokenBundle | ClosedAccountPass;
  try {
    bundle = JSON.parse(raw) as typeof bundle;
  } catch {
    throw new AppError(500, "OAuth exchange payload was corrupted");
  }
  if ("closedAccountToken" in bundle) throw accountClosedError(bundle.closedAccountToken);
  if ("secondStepHandle" in bundle) throw secondStepRequired(bundle.secondStepHandle);
  return bundle;
}

/**
 * Verify a refresh token's signature + shape and return whose it is, WITHOUT
 * rotating it or touching Redis. Used by POST /auth/logout so a user whose
 * short-lived ACCESS token has expired (idle app) can still be identified from
 * the refresh token they are signing out, and have every session revoked —
 * otherwise sign-out would leave the 7-day refresh token valid server-side
 * (audit #1 / the original C3 hole). Returns null on any invalid / forged /
 * expired token, so logout degrades to a safe no-op instead of throwing. An
 * expired refresh token is already dead (its Redis allowlist key shares the
 * same TTL), so there is nothing to revoke in that case anyway.
 */
export function sessionFromRefreshToken(refreshToken: string): SignedInAs | null {
  try {
    const decoded = jwt.verify(refreshToken, env.JWT_SECRET, {
      algorithms: ["HS256"],
    }) as RefreshTokenPayload;
    if (decoded.typ !== "refresh" || !decoded.jti || !decoded.userId) return null;
    return decoded;
  } catch {
    return null;
  }
}

/** Every refresh key of the person that Redis knows now. Throws when Redis does not answer. */
export async function refreshKeysOf(userId: string): Promise<string[]> {
  // SCAN — never KEYS. `redis.keys()` walks the entire keyspace in one
  // blocking call; on a busy production Redis with hundreds of thousands
  // of session keys that's a multi-second pause that stalls BullMQ, the
  // rate limiter, and every other Redis-backed primitive (auth lockout,
  // idempotency cache, OAuth state). SCAN with COUNT 100 is cursored
  // and yields to other clients every batch.
  const pattern = `refresh:${userId}:*`;
  let cursor = "0";
  const collected: string[] = [];
  do {
    const [next, batch] = await redis.scan(cursor, "MATCH", pattern, "COUNT", 100);
    cursor = next;
    collected.push(...batch);
  } while (cursor !== "0");
  return collected;
}

/**
 * False when Redis could not end the sessions. Throws when the pairing sessions could not be ended.
 * With `keys` only those end: the ones read before the moment the caller means, null when they could not be read.
 */
export async function revokeAllRefreshTokens(userId: string, keys?: string[] | null): Promise<boolean> {
  try {
    if (keys === null) return false;
    const collected = keys ?? await refreshKeysOf(userId);
    if (collected.length === 0) return true;
    // Pipeline the deletes so we don't issue one round-trip per key on
    // a user who has accumulated a long-lived set of refresh tokens.
    const pipeline = redis.pipeline();
    for (const key of collected) pipeline.del(key);
    const results = await pipeline.exec();
    // A failed command is reported in its own result, not thrown.
    return results !== null && results.every(([err]) => !err);
  } catch {
    // Redis unavailable — continue and say so in the result. The token rotation path
    // already fails closed when Redis is down, so the residual risk
    // window from an un-revoked token is bounded by its TTL.
    return false;
  } finally {
    await retirePairingSessions(userId);
  }
}

/**
 * Disposable / throwaway email domains. Registering with one of these is
 * almost always abuse — bot signups racking up free-plan run quota. The
 * list is intentionally short (covers the common providers); we'd rather
 * miss a few than block a legitimate signup. A real email-verification
 * flow is the long-term fix; this is a launch-day gate while that's
 * being built.
 */
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "20minutemail.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "guerrillamail.org",
  "mailinator.com",
  "mailinator.net",
  "trashmail.com",
  "trashmail.net",
  "tempmail.com",
  "temp-mail.org",
  "throwawaymail.com",
  "yopmail.com",
  "yopmail.net",
  "yopmail.fr",
  "fakeinbox.com",
  "sharklasers.com",
  "getnada.com",
  "maildrop.cc",
  "dispostable.com",
  "tempinbox.com",
  "mintemail.com",
  "inboxbear.com",
  "33mail.com",
  "spamgourmet.com",
  "tutanota.com",
  "mohmal.com",
  "incognitomail.com",
  "emailondeck.com",
  "burnermail.io",
]);

function isDisposableEmail(email: string): boolean {
  const at = email.lastIndexOf("@");
  if (at < 0) return false;
  const domain = email.slice(at + 1).toLowerCase().trim();
  return DISPOSABLE_EMAIL_DOMAINS.has(domain);
}

/**
 * Register a new tenant + user. Returns JWT.
 */
export async function register(data: {
  email: string;
  password: string;
  name: string;
  tenantName: string;
  ref?: string;
}, locale?: string): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  // Canonicalise email at the boundary. A user who pastes " Foo@Bar.com" must
  // resolve to the same row as "foo@bar.com" — otherwise findUnique fails on
  // login and the account is silently inaccessible.
  data.email = data.email.trim().toLowerCase();
  data.name = data.name.trim();
  data.tenantName = data.tenantName.trim();

  // Block disposable / throwaway emails — abuse mitigation for the
  // missing email-verification flow.
  if (isDisposableEmail(data.email)) {
    throw new AppError(
      400,
      "Disposable email addresses are not accepted. Please sign up with a permanent email.",
    );
  }

  // Check existing
  const existing = await prisma.user.findUnique({
    where: { email: data.email },
  });
  if (existing) {
    throw new AppError(409, "Email already registered");
  }

  const passwordHash = await hashPassword(data.password, 12);

  // Create tenant + user in transaction
  const result = await tenantTx(async (tx) => {
    const slug = data.tenantName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "")
      + "-" + Date.now().toString(36);

    const tenant = await tx.tenant.create({
      data: {
        name: data.tenantName,
        slug,
        plan: "FREE",
      },
    });

    const user = await tx.user.create({
      data: {
        tenantId: tenant.id,
        email: data.email,
        name: data.name,
        passwordHash,
        role: "OWNER",
      },
    });

    await tx.activityLog.create({
      data: {
        tenantId: tenant.id,
        actor: user.id,
        action: "auth.register",
        resource: "user",
        resourceId: user.id,
      },
    });

    return { tenant, user };
  });

  // Handle referral
  if (data.ref) {
    try {
      const now = new Date();
      // UTC anchored — must match metering.ts so referral credit lands
      // in the same monthly bucket the referred tenant's runs do.
      await applySignupReferral({
        code: data.ref,
        newTenantId: result.tenant.id,
        periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
        periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
        logSignup: true,
      });
    } catch {
      // Don't fail registration over referral errors
    }
  }

  const { token, refreshToken } = await issueTokenPair({
    userId: result.user.id,
    tenantId: result.tenant.id,
    role: result.user.role,
    tokenVersion: result.user.tokenVersion,
  });

  // Welcome email — fire-and-forget. Already swallows errors internally,
  // but keeping an extra try/catch here so any unexpected throw from the
  // import chain (missing SendGrid key, DNS hiccup) never affects signup.
  void sendWelcomeEmail({
    to: result.user.email,
    name: result.user.name ?? result.user.email.split("@")[0],
    tenantName: result.tenant.name,
    locale,
  }).catch(() => { /* non-critical */ });

  // Email verification (soft gate). Token is random hex; we store the
  // sha256 so the DB never holds plaintext + an exfil-resistant blob.
  // The user can still log in immediately — the UI nags via a banner
  // and trial-pool restrictions apply until they click the link.
  void (async () => {
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7d
    try {
      await prisma.user.update({
        where: { id: result.user.id },
        data: {
          emailVerifyTokenHash: tokenHash,
          emailVerifyTokenExpiresAt: expires,
        },
      });
    } catch {
      accountMailNotSaved("verify");
      return;
    }
    try {
      // Must point at the API's own public origin — GET /api/v1/auth/verify-email
      // redeems the token and redirects to the UI's /auth/verified page.
      // (`${APP_URL}/auth/verify-email` was a 404: the UI has no such route.)
      const verifyUrl = `${env.API_PUBLIC_URL}/api/v1/auth/verify-email?token=${rawToken}`;
      await sendVerifyEmail({ to: result.user.email, verifyUrl, locale });
    } catch {
      /* reported in account-mail.ts; the person can ask again via /auth/verify-email/resend */
    }
  })();

  return {
    token,
    refreshToken,
    user: { id: result.user.id, email: result.user.email, name: result.user.name, role: result.user.role },
    tenant: { id: result.tenant.id, name: result.tenant.name, slug: result.tenant.slug, plan: result.tenant.plan },
  };
}

/**
 * Login with email + password. Returns JWT.
 *
 * Security:
 * - Constant-time path: bcrypt.compare runs whether or not the user exists,
 *   so the response timing does not leak email registration status.
 *   (CRIT-4 fix — without this, a missing user replied in <50ms and an
 *   existing one took ~1.5s, giving a trivial enumeration oracle.)
 * - IP-keyed lockout: the lockout key combines email + requesting IP, so
 *   an attacker can only DoS-lockout themselves, not arbitrary victims.
 *   (CRIT-5 fix — the previous email-only key let any attacker who knew
 *   a victim's email lock them out for 30 minutes by submitting 5 bad
 *   passwords.)
 */
export async function login(
  data: { email: string; password: string },
  ip?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  // Canonicalise email — must match the same normalisation that register()
  // applies, otherwise " Foo@Bar.com" at register vs "foo@bar.com" at login
  // creates a silent lockout where the legitimate user cannot find their row.
  const email = data.email.trim().toLowerCase();
  // Composite lockout key — email alone lets an attacker lock out any
  // user whose email they know. Including the requesting IP means an
  // attacker can only lock out themselves; legitimate user from a
  // different IP keeps working. Ungate "ip" with a stable fallback
  // when the request didn't expose one (rare; behind some proxy stacks).
  const ipKey = ip ?? "noip";
  const lockKey = `login:lock:${email}:${ipKey}`;
  const failKey = `login:fail:${email}:${ipKey}`;

  try {
    const locked = await redis.get(lockKey);
    if (locked) {
      throw new AppError(429, "Account temporarily locked. Try again in 30 minutes.");
    }
  } catch (err) {
    if (err instanceof AppError) throw err;
    // Redis down — fail closed for login security
    throw new AppError(503, "Authentication service temporarily unavailable");
  }

  const user = await prisma.user.findUnique({
    where: { email },
    include: { tenant: true },
  });

  // Always run bcrypt — against a real hash if the user exists, against a
  // pre-computed dummy hash if not. Both paths burn the same CPU window
  // (~1-2s on cost-12 bcryptjs). This is the constant-time defense against
  // the timing oracle.
  const hashToCompare = user?.passwordHash ?? DUMMY_PASSWORD_HASH;
  const passwordMatches = await comparePassword(data.password, hashToCompare);
  const valid = passwordMatches && !!user && !!user.passwordHash;

  if (!valid) {
    // Only count failures when the user actually exists — counting on
    // missing users would let an attacker lock out a non-victim email by
    // priming the failKey before the victim ever signs up. (Edge case,
    // but worth defending.)
    if (user) {
      try {
        const fails = await redis.incr(failKey);
        if (fails === 1) await redis.expire(failKey, 900); // 15 min window
        if (fails >= 5) {
          await redis.set(lockKey, "1", "EX", 1800); // 30 min lockout
          await redis.del(failKey);
        }
      } catch { /* Redis failure — lockout tracking skipped but login still fails due to invalid password */ }
    }

    throw new AppError(401, "Invalid email or password");
  }

  // The password was right: also when the second step is asked next.
  try {
    await redis.del(failKey);
    await redis.del(lockKey);
  } catch { /* Redis failure — skip */ }

  await prisma.activityLog.create({
    data: {
      tenantId: user!.tenantId,
      actor: user!.id,
      action: "auth.login",
      resource: "user",
      resourceId: user!.id,
    },
  });

  const { token, refreshToken } = await issueTokenPair({
    userId: user!.id,
    tenantId: user!.tenantId,
    role: user!.role,
    tokenVersion: user!.tokenVersion,
  });

  return {
    token,
    refreshToken,
    user: { id: user!.id, email: user!.email, name: user!.name, role: user!.role },
    tenant: { id: user!.tenant.id, name: user!.tenant.name, slug: user!.tenant.slug, plan: user!.tenant.plan },
  };
}

/**
 * Get Google OAuth authorization URL.
 */
export function getGoogleAuthUrl(state?: string): string {
  const client = getGoogleClient();
  return client.generateAuthUrl({
    access_type: "offline",
    scope: ["openid", "email", "profile"],
    prompt: "consent",
    ...(state && { state }),
  });
}

/**
 * Linking a provider identity that just proved ownership of the mailbox to a
 * local account whose email was never verified: whoever created that account
 * (by registering with this address and choosing a password) is not the proven
 * owner. The password and any pending reset token are therefore dropped in the
 * same write as the link, and existing sessions are revoked afterwards, so the
 * credentials chosen at registration stop working. A verified account keeps its
 * password (the owner linked a provider to an account they already proved).
 */
function unverifiedAccountResetData(user: { emailVerifiedAt?: Date | null }) {
  return user.emailVerifiedAt
    ? {}
    : { passwordHash: null, resetTokenHash: null, resetTokenExpiresAt: null };
}

/** The number after the link, which ended every earlier session. If a sign-out raced it, this sign-in is refused too and the next one works. */
const versionAfterLink = (user: { emailVerifiedAt?: Date | null; tokenVersion?: number | null }) =>
  signOutEverywhereEnabled() && !user.emailVerifiedAt ? { tokenVersion: (user.tokenVersion ?? 0) + 1 } : {};

/**
 * Push ownership of an account nobody has proven they own: the notification
 * sessions and registered devices must not keep receiving that account's
 * approval/risk notifications after the proven owner takes it over. Device rows
 * cascade from their session; the second delete covers legacy rows that never
 * had one. Failures propagate, so a refused cleanup aborts the sign-in.
 */
async function purgePushStateOfUnverifiedAccount(user: { id: string; emailVerifiedAt?: Date | null }) {
  if (user.emailVerifiedAt) return;
  await prisma.pushSession.deleteMany({ where: { userId: user.id } });
  await prisma.device.deleteMany({ where: { userId: user.id } });
}

/** Cut off sessions that predate an ownership-proving link (refresh revocation is best effort, like password reset). */
async function revokeSessionsAfterUnverifiedLink(user: { id: string; emailVerifiedAt?: Date | null }) {
  if (user.emailVerifiedAt) return;
  await revokeAllRefreshTokens(user.id);
  // Again after the link: a password sign-in that raced the first purge could
  // have created a fresh session; the password no longer works from here on.
  await purgePushStateOfUnverifiedAccount(user);
}

/** Resolve a verified Google token by its stable subject before any email link. */
async function resolveGoogleIdentity(payload: TokenPayload | undefined) {
  if (!payload || typeof payload.sub !== "string" || !payload.sub) {
    throw new AppError(401, "Google token missing required claims");
  }
  const googleId = payload.sub;
  let user = await prisma.user.findUnique({
    where: { googleId },
    include: { tenant: true },
  });
  if (user) {
    // Subject ownership survives changed/missing email claims. Do not use a
    // different email in this token to select or verify another local account.
    return { user, googleId, email: user.email, emailVerified: false };
  }

  if (typeof payload.email !== "string" || !payload.email.trim() || payload.email_verified !== true) {
    throw new AppError(401, "Google account email must be verified");
  }
  const email = payload.email.toLowerCase().trim();
  const domain = email.slice(email.lastIndexOf("@") + 1);
  // Google can vouch for current mailbox ownership only for Gmail or a
  // verified Workspace email whose signed hosted domain matches its address.
  // email_verified alone is historical evidence for third-party addresses.
  const emailVerified = domain === "gmail.com" ||
    (typeof payload.hd === "string" && !!payload.hd && payload.hd.toLowerCase() === domain);
  user = await prisma.user.findUnique({
    where: { email },
    include: { tenant: true },
  });
  if (user) {
    if (!emailVerified || (user.googleId && user.googleId !== googleId)) {
      throw new AppError(401, "Sign in to your existing account before linking Google");
    }
    if (!user.googleId) {
      // With a second step the code links it, not the address (docs/sign-in-security.md).
      await askSecondStep({ userId: user.id, tenantId: user.tenantId, tokenVersion: user.tokenVersion },
        { field: "googleId", subject: googleId, email, avatarUrl: payload.picture ?? null });
      const emailVerifiedAt = user.emailVerifiedAt ?? new Date();
      await purgePushStateOfUnverifiedAccount(user);
      const linked = await prisma.user.updateMany({
        // The verification state we decided on must still hold at write time.
        where: { id: user.id, email, googleId: null, emailVerifiedAt: user.emailVerifiedAt ?? null },
        data: {
          googleId,
          avatarUrl: payload.picture ?? user.avatarUrl,
          emailVerifiedAt,
          ...unverifiedAccountResetData(user),
          ...(user.emailVerifiedAt ? {} : endSessionsData()),
        },
      });
      if (linked.count !== 1) {
        throw new AppError(401, "Sign in to your existing account before linking Google");
      }
      await revokeSessionsAfterUnverifiedLink(user);
      user = {
        ...user,
        googleId,
        avatarUrl: payload.picture ?? user.avatarUrl,
        emailVerifiedAt,
        ...unverifiedAccountResetData(user),
        ...versionAfterLink(user),
      };
    }
  }
  return { user, googleId, email, emailVerified };
}

/**
 * Handle Google OAuth callback — exchange code for tokens,
 * find or create user, return JWT.
 */
export async function googleCallback(
  code: string,
  ref?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  const client = getGoogleClient();

  // Exchange code for tokens
  const { tokens } = await client.getToken(code);
  if (!tokens.id_token) {
    throw new AppError(400, "Failed to get ID token from Google");
  }

  // Verify and decode the ID token
  const ticket = await client.verifyIdToken({
    idToken: tokens.id_token,
    audience: env.GOOGLE_CLIENT_ID!,
  });
  const payload = ticket.getPayload();
  const identity = await resolveGoogleIdentity(payload);
  const { googleId, email, emailVerified } = identity;
  const { name, picture } = payload!;
  let user = identity.user;

  if (user) {
    await prisma.activityLog.create({
      data: {
        tenantId: user.tenantId,
        actor: user.id,
        action: "auth.google_login",
        resource: "user",
        resourceId: user.id,
      },
    });
  } else {
    // Create new tenant + user
    const slug =
      (name ?? email.split("@")[0])
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
      "-" +
      Date.now().toString(36);

    const result = await tenantTx(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { name: name ?? email.split("@")[0], slug, plan: "FREE" },
      });

      const newUser = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email,
          name: name ?? null,
          avatarUrl: picture ?? null,
          googleId: googleId ?? null,
          role: "OWNER",
          emailVerifiedAt: emailVerified ? new Date() : null,
        },
      });

      await tx.activityLog.create({
        data: {
          tenantId: tenant.id,
          actor: newUser.id,
          action: "auth.google_register",
          resource: "user",
          resourceId: newUser.id,
        },
      });

      return { tenant, user: newUser };
    });

    user = { ...result.user, tenant: result.tenant } as any;

    // Handle referral for new sign-ups
    if (ref) {
      try {
        const now = new Date();
        await applySignupReferral({
          code: ref,
          newTenantId: user!.tenantId,
          periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
          periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
          logSignup: false,
        });
      } catch {
        // Don't fail over referral errors
      }
    }
  }

  const { token, refreshToken } = await issueTokenPair({
    userId: user!.id,
    tenantId: user!.tenantId,
    role: user!.role,
    tokenVersion: user!.tokenVersion,
  });

  return {
    token,
    refreshToken,
    user: { id: user!.id, email: user!.email, name: user!.name, role: user!.role },
    tenant: { id: user!.tenant.id, name: user!.tenant.name, slug: user!.tenant.slug, plan: user!.tenant.plan },
  };
}

/**
 * Request password reset — generates token, stores hash, sends email.
 *
 * Constant-time defense against enumeration: the response timing is
 * identical for "user exists" vs "user missing" because storing the link
 * and sending the mail are fired-and-forgotten on the real path. Both paths
 * complete in DB-read-only time (~5-30ms), and a failed write answers as
 * everything else does. Earlier decoy-with-jitter approaches
 * leaked when the real path had a warm-connection SendGrid round-trip
 * (~260ms) that the decoy's 400-1000ms jitter overshot.
 *
 * Trade-off: if the provider refuses, the user sees "success" but receives
 * no email. The page names the support address to everybody for that case;
 * the refusal is logged and counted for the operator (account-mail.ts).
 */
export async function requestPasswordReset(email: string, locale?: string): Promise<void> {
  // Match the canonicalisation applied at register/login — otherwise a user
  // who registered with whitespace or different casing never receives a
  // reset link even when entering their email exactly as they remember it.
  email = email.trim().toLowerCase();
  const user = await prisma.user.findUnique({ where: { email } });

  if (!user || !user.passwordHash) {
    // No work to do — return in DB-read time. Matching the real path's
    // tail latency this way relies on the real path's send being async.
    return;
  }

  const token = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
  const expiresAt = new Date(Date.now() + 60 * 60 * 1000); // 1 hour

  const save = () => prisma.user.update({
    where: { id: user.id },
    data: { resetTokenHash: tokenHash, resetTokenExpiresAt: expiresAt },
  });
  // A sender that counts may refuse the mail. The new link then counts only from the moment its mail goes out, so that
  // nobody can take away the link of the last mail by asking again and again, not even in the same moment.
  const beforeSend = accountMailIsCounted() ? save : undefined;

  const resetUrl = `${process.env.APP_URL ?? "http://localhost:3001"}/reset-password?token=${token}`;

  // Fire-and-forget: neither the write nor the mail service (200-1100ms) holds the answer, so its time tells nothing.
  // A refusal is logged, counted and raised as an alarm in integrations/account-mail.ts, without the address.
  void (async () => {
    if (!beforeSend) {
      // Before the mail: the link works from the moment it arrives.
      try { await save(); } catch { return accountMailNotSaved("reset"); }
    }
    await sendPasswordResetEmail({ to: email, resetUrl, locale, ...(beforeSend ? { beforeSend } : {}) }).catch(() => { /* reported there */ });
  })();
}

/**
 * Reset password with token.
 */
/** One answer for a link that never existed, ended, was used or belongs to a closed account: it tells nothing about an address. */
const deadResetLink = () => new AppError(400, "Invalid or expired reset token", undefined, "RESET_LINK_INVALID");

export async function resetPassword(token: string, newPassword: string): Promise<void> {
  const tokenHash = crypto.createHash("sha256").update(token).digest("hex");

  const user = await prisma.user.findFirst({
    where: {
      resetTokenHash: tokenHash,
      resetTokenExpiresAt: { gt: new Date() },
    },
  });

  if (!user) throw deadResetLink();

  const passwordHash = await hashPassword(newPassword, 12);

  // ONY-15: a sealed relay session of a phone lives as long as the login row it was opened in, so a new password
  // ends those rows too. Before the write: when they cannot be removed, the link stays valid and is tried again.
  // Once more after it, for a sign-in with the old password in between.
  const endLogins = async () => {
    if (relaySealedEnvelopeEnabled() || signOutEverywhereEnabled()) await prisma.pushSession.deleteMany({ where: { userId: user.id, tenantId: user.tenantId } });
  };
  await endLogins();

  const write = async (tx: Prisma.TransactionClient) => {
    const reset = await tx.user.updateMany({
      where: {
        id: user.id, tenantId: user.tenantId,
        resetTokenHash: tokenHash,
        resetTokenExpiresAt: { gt: new Date() },
      },
      data: { passwordHash, resetTokenHash: null, resetTokenExpiresAt: null, ...endSessionsData() },
    });
    return reset.count;
  };
  const count = await resetWithRetirement({ userId: user.id, tenantId: user.tenantId }, tx => tx ? write(tx) : tenantTx(async own => {
    // Ending the pairing sessions (a database trigger) writes a log row, which holds the workspace. It is taken before the
    // person, as closing an account does: neither waits for the other.
    await own.$queryRaw`SELECT id FROM tenants WHERE id = ${user.tenantId} FOR KEY SHARE`;
    return write(own);
  }));
  if (count !== 1) throw deadResetLink();
  await endLogins().catch(error => logger.warn({ error }, "Logins could not be ended a second time after a password reset"));

  // Revoke every refresh token issued before this reset. Without this,
  // an attacker who stole a refresh token before the user reset their
  // password keeps full access until each token's natural expiry — which
  // defeats the whole point of resetting. fail-soft: if Redis is down,
  // the password change still succeeds (the user can self-recover) and
  // the operator alarm on Redis covers the residual exposure window.
  try {
    await revokeAllRefreshTokens(user.id);
  } catch {
    // Redis unreachable — refresh tokens cannot be revoked. The new
    // password still applies on next access-token renewal.
  }

  // Audit the reset so support can confirm the user (not an attacker)
  // initiated it during dispute investigations.
  try {
    await prisma.activityLog.create({
      data: {
        tenantId: user.tenantId,
        actor: user.id,
        action: "auth.password_reset",
        resource: "user",
        resourceId: user.id,
      },
    });
  } catch {
    // Activity log failure must not block password reset.
  }
}

// ─── GITHUB OAUTH ────────────────────────────────────────
//
// Mirrors the Google flow but GitHub speaks plain OAuth2 (no OIDC
// id_token). We exchange the code for an access_token via REST, then
// hit api.github.com/user + /user/emails because GitHub allows users
// to keep their primary email private — the /user endpoint returns
// `email: null` in that case and we fall back to /user/emails to find
// the primary verified address.

const GITHUB_AUTH_URL = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_USER_URL = "https://api.github.com/user";
const GITHUB_EMAILS_URL = "https://api.github.com/user/emails";

function requireGitHubConfig() {
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET || !env.GITHUB_REDIRECT_URI) {
    throw new AppError(503, "GitHub OAuth not configured");
  }
}

export function getGitHubAuthUrl(state?: string): string {
  requireGitHubConfig();
  const params = new URLSearchParams({
    client_id: env.GITHUB_CLIENT_ID!,
    redirect_uri: env.GITHUB_REDIRECT_URI!,
    scope: "read:user user:email",
    allow_signup: "true",
  });
  if (state) params.set("state", state);
  return `${GITHUB_AUTH_URL}?${params.toString()}`;
}

interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  email: string | null;
  avatar_url: string | null;
}

interface GitHubEmail {
  email: string;
  primary: boolean;
  verified: boolean;
}

/** Resolve the stable provider subject before considering a verified email link. */
async function resolveVerifiedProviderIdentity(
  provider: "apple" | "github",
  providerUserId: string,
  emailProof: () => Promise<{ email: string | undefined; verified: boolean }>,
  avatarUrl: string | null,
) {
  if (typeof providerUserId !== "string" || !providerUserId) {
    throw new AppError(401, `${provider} identity is missing its subject`);
  }
  const idField = provider === "apple" ? "appleId" : "githubId";
  let user = await prisma.user.findUnique({
    where: provider === "apple" ? { appleId: providerUserId } : { githubId: providerUserId },
    include: { tenant: true },
  });
  if (user) {
    // An already linked subject owns this account even if email claims change
    // or are absent. Those claims must not select or verify another account.
    return { user, email: user.email, emailVerified: false };
  }

  const proof = await emailProof();
  if (proof.verified !== true || typeof proof.email !== "string" || !proof.email.trim()) {
    throw new AppError(401, `${provider} account email must be verified`);
  }
  const email = proof.email.toLowerCase().trim();
  user = await prisma.user.findUnique({ where: { email }, include: { tenant: true } });
  if (user) {
    if (user[idField] && user[idField] !== providerUserId) {
      throw new AppError(401, `Sign in to your existing account before linking ${provider}`);
    }
    if (!user[idField]) {
      // As for Google: with a second step the code links it.
      await askSecondStep({ userId: user.id, tenantId: user.tenantId, tokenVersion: user.tokenVersion },
        { field: idField, subject: providerUserId, email, avatarUrl });
      const emailVerifiedAt = user.emailVerifiedAt ?? new Date();
      await purgePushStateOfUnverifiedAccount(user);
      const linked = await prisma.user.updateMany({
        // The verification state we decided on must still hold at write time.
        where: { id: user.id, email, [idField]: null, emailVerifiedAt: user.emailVerifiedAt ?? null },
        data: {
          [idField]: providerUserId,
          avatarUrl: avatarUrl ?? user.avatarUrl,
          emailVerifiedAt,
          ...unverifiedAccountResetData(user),
          ...(user.emailVerifiedAt ? {} : endSessionsData()),
        },
      });
      if (linked.count !== 1) {
        throw new AppError(401, `Sign in to your existing account before linking ${provider}`);
      }
      await revokeSessionsAfterUnverifiedLink(user);
      user = {
        ...user,
        [idField]: providerUserId,
        avatarUrl: avatarUrl ?? user.avatarUrl,
        emailVerifiedAt,
        ...unverifiedAccountResetData(user),
        ...versionAfterLink(user),
      };
    }
  }
  return { user, email, emailVerified: true };
}

/** /user.email has no verification flag; only this authenticated list provides it. */
async function getVerifiedGitHubEmail(accessToken: string): Promise<string> {
  const emailsResp = await fetch(GITHUB_EMAILS_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Braavolabs-OAuth",
    },
  });
  if (!emailsResp.ok) {
    throw new AppError(503, "GitHub email verification is unavailable");
  }
  const emails = (await emailsResp.json()) as GitHubEmail[];
  const verified = emails.find((e) => e.primary && e.verified === true) ??
    emails.find((e) => e.verified === true);
  if (!verified?.email) {
    throw new AppError(401, "GitHub account has no verified email");
  }
  return verified.email;
}

export async function githubCallback(
  code: string,
  ref?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  requireGitHubConfig();

  // 1) Exchange the authorization code for an access token. GitHub's
  // /login/oauth/access_token returns form-encoded by default — Accept:
  // application/json is required for a parseable response.
  const tokenResp = await fetch(GITHUB_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Braavolabs-OAuth",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      redirect_uri: env.GITHUB_REDIRECT_URI,
    }),
  });
  if (!tokenResp.ok) {
    throw new AppError(400, `GitHub token exchange failed: ${tokenResp.status}`);
  }
  const tokenJson = (await tokenResp.json()) as { access_token?: string; error?: string; error_description?: string };
  if (!tokenJson.access_token) {
    throw new AppError(400, `GitHub token exchange returned no token: ${tokenJson.error_description ?? tokenJson.error ?? "unknown"}`);
  }
  const accessToken = tokenJson.access_token;

  // 2) Fetch the user profile.
  const userResp = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Braavolabs-OAuth",
    },
  });
  if (!userResp.ok) {
    throw new AppError(400, `GitHub /user failed: ${userResp.status}`);
  }
  const ghUser = (await userResp.json()) as GitHubUser;

  const githubId = String(ghUser.id);
  const name = ghUser.name ?? ghUser.login;
  const picture = ghUser.avatar_url;

  // 3) Existing subject first. Unknown subjects need authenticated verified
  // email evidence before an email-password account can be linked.
  const identity = await resolveVerifiedProviderIdentity("github", githubId,
    async () => ({ email: await getVerifiedGitHubEmail(accessToken), verified: true }), picture);
  const { email, emailVerified } = identity;
  let user = identity.user;

  // 4) Find or create user.
  if (user) {
    await prisma.activityLog.create({
      data: {
        tenantId: user.tenantId,
        actor: user.id,
        action: "auth.github_login",
        resource: "user",
        resourceId: user.id,
      },
    });
  } else {
    const slug =
      (name ?? email.split("@")[0])
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
      "-" +
      Date.now().toString(36);

    const result = await tenantTx(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { name: name ?? email!.split("@")[0], slug, plan: "FREE" },
      });
      const newUser = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email: email!,
          name: name ?? null,
          avatarUrl: picture ?? null,
          githubId,
          role: "OWNER",
          emailVerifiedAt: emailVerified ? new Date() : null,
        },
      });
      await tx.activityLog.create({
        data: {
          tenantId: tenant.id,
          actor: newUser.id,
          action: "auth.github_register",
          resource: "user",
          resourceId: newUser.id,
        },
      });
      return { tenant, user: newUser };
    });
    user = { ...result.user, tenant: result.tenant } as any;

    // Referral handling (`ref` query param) — left out of the GitHub
    // flow on purpose. Google + email-password already cover the
    // referral path; folding GitHub into it correctly needs a shared
    // helper. Tracked as a follow-up.
  }

  // 5) Issue tokens — share the same issueTokenPair path as register/login so
  // the Redis allowlist key format stays in lockstep with refreshTokens().
  // Earlier this called redis.set(`refresh:${jti}`, ...) directly, which
  // diverged from refreshKey(userId, jti) and made GitHub-issued refresh
  // tokens permanently un-refreshable (their key lived under refresh:${jti}
  // but the verifier looked at refresh:${userId}:${jti}).
  const { token, refreshToken } = await issueTokenPair({
    userId: user!.id,
    tenantId: user!.tenantId,
    role: user!.role,
    tokenVersion: user!.tokenVersion,
  });

  return {
    token,
    refreshToken,
    user: { id: user!.id, email: user!.email, name: user!.name, role: user!.role },
    tenant: { id: user!.tenant.id, name: user!.tenant.name, slug: user!.tenant.slug, plan: user!.tenant.plan },
  };
}

// ─── Mobile OAuth (native flows) ────────────────────────────────────
//
// Three POST endpoints on the API side, each accepting a provider
// token / code from the mobile client and minting a Braavolabs JWT.
// Distinct from the web /auth/{google,github}/callback flows because:
//   - Mobile flows never use redirect URIs (the user stays in the app)
//   - Mobile delivers a verifiable proof (Apple/Google) or an
//     exchange-once code (GitHub) directly to the server, bypassing
//     the Redis OAuth-state machinery used by web (no CSRF window —
//     the call is App↔API only)
//   - Mobile has its own client IDs so the GitHub redirect URI can
//     be braavolabs://oauth/github/callback while web stays on the
//     https://braavolabs.com one

const APPLE_JWKS = createRemoteJWKSet(
  new URL("https://appleid.apple.com/auth/keys"),
);
const APPLE_ISSUER = "https://appleid.apple.com";

/**
 * Shared helper for the find-or-create + activity-log + token-issue
 * tail that all 3 mobile flows share. Keeps the per-provider service
 * functions focused on provider-specific verification.
 */
async function upsertAndIssueTokens(args: {
  provider: "apple" | "google" | "github";
  providerUserId: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
  googleClaims?: TokenPayload;
  emailVerified?: boolean;
  verifiedEmail?: () => Promise<string>;
}): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  const { provider, providerUserId, name, avatarUrl } = args;
  const identity = provider === "google"
    ? await resolveGoogleIdentity(args.googleClaims)
    : await resolveVerifiedProviderIdentity(provider, providerUserId, async () => ({
      email: args.verifiedEmail ? await args.verifiedEmail() : args.email,
      verified: args.verifiedEmail ? true : args.emailVerified === true,
    }), avatarUrl);
  const { email, emailVerified } = identity;
  const idField =
    provider === "apple"
      ? "appleId"
      : provider === "google"
        ? "googleId"
        : "githubId";

  let user = identity.user;

  if (user) {
    await prisma.activityLog.create({
      data: {
        tenantId: user.tenantId,
        actor: user.id,
        action: `auth.${provider}_login`,
        resource: "user",
        resourceId: user.id,
      },
    });
  } else {
    const slug =
      (name ?? email.split("@")[0])
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/(^-|-$)/g, "") +
      "-" +
      Date.now().toString(36);

    const result = await tenantTx(async (tx) => {
      const tenant = await tx.tenant.create({
        data: { name: name ?? email.split("@")[0], slug, plan: "FREE" },
      });
      const newUser = await tx.user.create({
        data: {
          tenantId: tenant.id,
          email,
          name: name ?? null,
          avatarUrl: avatarUrl ?? null,
          [idField]: providerUserId,
          role: "OWNER",
          emailVerifiedAt: emailVerified ? new Date() : null,
        } as any,
      });
      await tx.activityLog.create({
        data: {
          tenantId: tenant.id,
          actor: newUser.id,
          action: `auth.${provider}_register`,
          resource: "user",
          resourceId: newUser.id,
        },
      });
      return { tenant, user: newUser };
    });
    user = { ...result.user, tenant: result.tenant } as any;
  }

  const { token, refreshToken } = await issueTokenPair({
    userId: user!.id,
    tenantId: user!.tenantId,
    role: user!.role,
    tokenVersion: user!.tokenVersion,
  });

  return {
    token,
    refreshToken,
    user: { id: user!.id, email: user!.email, name: user!.name, role: user!.role },
    tenant: {
      id: user!.tenant.id,
      name: user!.tenant.name,
      slug: user!.tenant.slug,
      plan: user!.tenant.plan,
    },
  };
}

/**
 * Apple Sign-In (mobile). Verifies the identity token JWS against
 * Apple's JWKS and pins the audience to our iOS bundle identifier so
 * a token issued for a different app can't grant access here.
 *
 * Apple only delivers the user's name on the first authorization. Email
 * claims are optional for some accounts; a linked subject is sufficient for
 * repeat sign-in, while a new subject needs a verified signed email claim.
 */
async function consumeMobileIdentityToken(token: string, nonce: string | undefined, payload: { nonce?: unknown; exp?: number }): Promise<void> {
  if (!nonce || nonce.length < 32 || nonce.length > 256 || payload.nonce !== nonce) {
    throw new AppError(401, "Mobile identity token nonce mismatch");
  }
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) throw new AppError(401, "Mobile identity token missing expiry");
  const ttl = Math.ceil(payload.exp - Date.now() / 1000);
  if (ttl <= 0) throw new AppError(401, "Mobile identity token expired");
  const segments = token.split(".");
  if (segments.length !== 3 || segments.some((segment) => !segment)) throw new AppError(401, "Malformed mobile identity token");
  // Hash only authenticated signing input. Equivalent valid encodings of the
  // signature (padding, pad bits, or ECDSA malleability) must consume one key.
  // Header/payload bytes are signed and cannot be changed without verification.
  const signingInput = `${segments[0]}.${segments[1]}`;
  const key = `oauth:mobile:consumed:${crypto.createHash("sha256").update(signingInput).digest("hex")}`;
  let consumed;
  try {
    consumed = await redis.call("SET", key, "1", "EX", ttl, "NX");
  } catch {
    throw new AppError(503, "Mobile sign-in replay protection unavailable");
  }
  if (consumed !== "OK") throw new AppError(401, "Mobile identity token already used");
}

export async function appleMobileSignIn(
  identityToken: string,
  fullName?: string | null,
  nonce?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  if (!env.APPLE_SIWA_BUNDLE_ID) {
    throw new AppError(503, "Apple Sign-In is not configured");
  }

  let payload;
  try {
    const result = await jwtVerify(identityToken, APPLE_JWKS, {
      issuer: APPLE_ISSUER,
      audience: env.APPLE_SIWA_BUNDLE_ID,
    });
    payload = result.payload;
  } catch (err) {
    throw new AppError(
      401,
      `Apple identity token verification failed: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  await consumeMobileIdentityToken(identityToken, nonce, payload);
  const appleSub = payload.sub;
  const emailFromToken = payload.email as string | undefined;
  if (!appleSub) {
    throw new AppError(400, "Apple token missing subject");
  }
  return upsertAndIssueTokens({
    provider: "apple",
    providerUserId: appleSub,
    email: emailFromToken ?? "",
    emailVerified: payload.email_verified === true || payload.email_verified === "true",
    name: fullName?.trim() || null,
    avatarUrl: null,
  });
}

/**
 * Google Sign-In (mobile). The client sends a Google-issued ID token
 * (JWS) obtained natively via expo-auth-session. iOS + Android client
 * IDs are listed as additional accepted audiences so a single
 * endpoint covers both platforms without an extra "platform" field.
 */
export async function googleMobileSignIn(
  idToken: string,
  nonce?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  const allowedAudiences = [
    env.GOOGLE_IOS_CLIENT_ID,
    env.GOOGLE_ANDROID_CLIENT_ID,
    env.GOOGLE_CLIENT_ID, // Web client allowed for shared test fixtures.
  ].filter((v): v is string => !!v);
  if (allowedAudiences.length === 0) {
    throw new AppError(503, "Google OAuth not configured for mobile");
  }

  const client = bindGoogleAuthClient(new OAuth2Client());
  let payload;
  try {
    const ticket = await client.verifyIdToken({
      idToken,
      audience: allowedAudiences,
    });
    payload = ticket.getPayload();
  } catch (err) {
    throw new AppError(
      401,
      `Google ID token verification failed: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  if (!payload?.sub) {
    throw new AppError(401, "Google token missing required claims");
  }

  await consumeMobileIdentityToken(idToken, nonce, payload as TokenPayload & { nonce?: string });
  return upsertAndIssueTokens({
    provider: "google",
    providerUserId: payload.sub,
    email: payload.email ?? "",
    name: payload.name ?? null,
    avatarUrl: payload.picture ?? null,
    googleClaims: payload,
  });
}

/** Native Google Android server-auth code exchange. Google consumes the
 * authorization code once; the backend verifies the returned ID token before
 * applying the same subject-first identity policy as all Google entry points.
 */
export async function googleMobileCodeSignIn(code: string): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) throw new AppError(503, "Google mobile code exchange is not configured");
  // google-auth-library uses `option.redirect_uri || client.redirectUri`.
  // The supported JSON credential alias preserves the empty native redirect
  // (redirectUri: "" alone is normalized to undefined by the constructor).
  const client = bindGoogleAuthClient(new OAuth2Client({ clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET, redirect_uris: [""] }));
  let payload: TokenPayload | undefined;
  try {
    // Native server-auth codes have no browser redirect URI.
    const { tokens } = await client.getToken({ code, redirect_uri: "" });
    if (!tokens.id_token) throw new Error("missing identity token");
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: env.GOOGLE_CLIENT_ID });
    payload = ticket.getPayload();
  } catch {
    // Provider exceptions can include token response/configuration details.
    throw new AppError(401, "Google mobile authorization code verification failed");
  }
  if (!payload?.sub) throw new AppError(401, "Google token missing required claims");
  return upsertAndIssueTokens({ provider: "google", providerUserId: payload.sub,
    email: payload.email ?? "", name: payload.name ?? null, avatarUrl: payload.picture ?? null,
    googleClaims: payload });
}

/**
 * GitHub Sign-In (mobile). Exchanges the one-time authorization code
 * with the mobile-specific client secret (kept server-side only),
 * then fetches the user profile + verified primary email.
 */
export async function githubMobileSignIn(
  code: string,
  redirectUri: string,
  codeVerifier?: string,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  if (!env.GITHUB_MOBILE_CLIENT_ID || !env.GITHUB_MOBILE_CLIENT_SECRET) {
    throw new AppError(503, "GitHub OAuth not configured for mobile");
  }

  // Only accept the exact native scheme we ship — defence in depth.
  if (redirectUri !== "braavolabs://oauth/github/callback") {
    throw new AppError(400, "Unexpected mobile redirect URI");
  }

  // PKCE (RFC 7636) is mandatory for the mobile exchange: the app sends the
  // S256 challenge with the authorization request and the matching verifier here.
  if (!codeVerifier) {
    throw new AppError(400, "PKCE code verifier is required", undefined, "PKCE_REQUIRED");
  }

  const tokenResp = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "Braavolabs-OAuth",
    },
    body: JSON.stringify({
      client_id: env.GITHUB_MOBILE_CLIENT_ID,
      client_secret: env.GITHUB_MOBILE_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  });
  if (!tokenResp.ok) {
    throw new AppError(400, `GitHub token exchange failed: ${tokenResp.status}`);
  }
  const tokenJson = (await tokenResp.json()) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!tokenJson.access_token) {
    throw new AppError(
      400,
      `GitHub token exchange returned no token: ${tokenJson.error_description ?? tokenJson.error ?? "unknown"}`,
    );
  }

  const accessToken = tokenJson.access_token;
  const userResp = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "Braavolabs-OAuth",
    },
  });
  if (!userResp.ok) {
    throw new AppError(400, `GitHub /user failed: ${userResp.status}`);
  }
  const ghUser = (await userResp.json()) as GitHubUser;

  return upsertAndIssueTokens({
    provider: "github",
    providerUserId: String(ghUser.id),
    email: "",
    verifiedEmail: () => getVerifiedGitHubEmail(accessToken),
    name: ghUser.name ?? ghUser.login,
    avatarUrl: ghUser.avatar_url,
  });
}

// ─── Email verification (soft gate) ─────────────────────────────────
//
// register() emits a verification token + sends a link. The user can
// log in immediately (no hard block), but UIs surface a "please
// verify" banner until emailVerifiedAt is populated. OAuth flows
// auto-set emailVerifiedAt at sign-in.

/**
 * Redeem a verification token. Returns the canonical user email so
 * the GET endpoint can render a friendly "verified you@example.com"
 * confirmation page.
 *
 * Token is single-use and expires after 7 days. We compare the
 * sha256 of the supplied raw token against the stored hash so a DB
 * compromise can't be replayed against the verification flow.
 */
export async function verifyEmail(rawToken: string): Promise<{ email: string }> {
  if (!rawToken || rawToken.length < 16) {
    throw new AppError(400, "Invalid verification token");
  }
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

  const user = await prisma.user.findFirst({
    where: {
      emailVerifyTokenHash: tokenHash,
      emailVerifyTokenExpiresAt: { gt: new Date() },
    },
  });
  if (!user) {
    throw new AppError(400, "Verification link is invalid or expired");
  }

  await prisma.user.update({
    where: { id: user.id },
    data: {
      emailVerifiedAt: new Date(),
      emailVerifyTokenHash: null,
      emailVerifyTokenExpiresAt: null,
    },
  });

  await prisma.activityLog.create({
    data: {
      tenantId: user.tenantId,
      actor: user.id,
      action: "auth.email_verified",
      resource: "user",
      resourceId: user.id,
    },
  });

  return { email: user.email };
}

/**
 * Re-issue a verification email to the authenticated user. Idempotent:
 * calling twice replaces the old token, so the latest email is the
 * one that works.
 *
 * An already verified user gets the same success as a sent mail. A mail that
 * could not be sent is an error (EMAIL_NOT_SENT), and the link sent before
 * stays valid then.
 */
export async function resendVerifyEmail(userId: string, locale?: string): Promise<{ alreadyVerified: boolean }> {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.emailVerifiedAt) return { alreadyVerified: !!user }; // Nothing to send.

  const rawToken = crypto.randomBytes(32).toString("hex");
  const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");

  // API origin route, not APP_URL — see the comment in register() above.
  const verifyUrl = `${env.API_PUBLIC_URL}/api/v1/auth/verify-email?token=${rawToken}`;
  let sent = false;
  let mayArrive = false;
  try {
    sent = await sendVerifyEmail({ to: user.email, verifyUrl, locale });
  } catch (err) {
    mayArrive = accountMailMayArrive(err);
  }
  // Stored only now: a mail that was refused leaves the earlier link as it is, also when two requests overlap.
  if (sent || mayArrive) {
    await prisma.user.updateMany({
      where: { id: user.id, tenantId: user.tenantId, emailVerifiedAt: null },
      data: { emailVerifyTokenHash: tokenHash, emailVerifyTokenExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) },
    });
  }
  if (!sent) throw new AppError(503, "The email could not be sent. Please try again later.", undefined, "EMAIL_NOT_SENT");
  return { alreadyVerified: false };
}

// ─── Apple Sign-In (Web) ────────────────────────────────────────────
//
// Web flow differs from mobile: Apple POSTs the response back to a
// configured "Return URL" with `response_mode=form_post`. We request
// `response_type=code id_token` so Apple includes the JWS identity
// token directly in the callback body — no separate code exchange
// needed, no client_secret JWT to sign with a .p8 key.
//
// The Service ID (a separate identifier from the iOS bundle id) is
// used both as the OAuth `client_id` in the authorize URL and as the
// `aud` claim during id_token verification.

const APPLE_WEB_AUTHORIZE_URL = "https://appleid.apple.com/auth/authorize";

/** Build the Apple authorize URL we redirect the user to. */
export function getAppleWebAuthUrl(state: string): string {
  if (!env.APPLE_WEB_SERVICE_ID || !env.APPLE_WEB_REDIRECT_URI) {
    throw new AppError(503, "Apple Sign-In is not configured for web");
  }
  const params = new URLSearchParams({
    client_id: env.APPLE_WEB_SERVICE_ID,
    redirect_uri: env.APPLE_WEB_REDIRECT_URI,
    response_type: "code id_token",
    // form_post is required by Apple when scope is requested — Apple
    // POSTs the response to our callback with the params in the body.
    response_mode: "form_post",
    // `email name` triggers the consent screen + asks Apple to share
    // the user's name on the FIRST sign-in only (subsequent sign-ins
    // return just the email/sub claims).
    scope: "email name",
    state,
  });
  return `${APPLE_WEB_AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * Web Apple Sign-In callback handler.
 *
 * Apple POSTs back: { code, id_token, state, user? } as form-urlencoded.
 * We verify the id_token directly against Apple's JWKS — the `code`
 * is ignored because we never need a refresh token or access to
 * Apple's server-to-server APIs.
 *
 * The `user` field is only present on the FIRST sign-in and contains
 * a JSON-encoded `{ name: { firstName, lastName }, email }`. After
 * that, only `sub` + `email` from the id_token are available.
 */
export async function appleWebCallback(
  idToken: string,
  userJson: string | null,
): Promise<{ token: string; refreshToken: string; user: any; tenant: any }> {
  if (!env.APPLE_WEB_SERVICE_ID) {
    throw new AppError(503, "Apple Sign-In is not configured for web");
  }

  // Verify id_token against Apple's JWKS. Pin `aud` to the Service ID
  // for web; the mobile flow's bundle id is rejected here. (We could
  // accept either, but separating them lets us audit by surface.)
  let payload;
  try {
    const result = await jwtVerify(idToken, APPLE_JWKS, {
      issuer: APPLE_ISSUER,
      audience: env.APPLE_WEB_SERVICE_ID,
    });
    payload = result.payload;
  } catch (err) {
    throw new AppError(
      401,
      `Apple identity token verification failed: ${err instanceof Error ? err.message : "unknown"}`,
    );
  }

  const appleSub = payload.sub;
  const emailFromToken = payload.email as string | undefined;
  if (!appleSub) {
    throw new AppError(400, "Apple token missing subject");
  }

  // Pull the user's full name out of the first-time-only `user` blob.
  let fullName: string | null = null;
  if (userJson) {
    try {
      const parsed = JSON.parse(userJson) as {
        name?: { firstName?: string; lastName?: string };
      };
      const first = parsed.name?.firstName?.trim() ?? "";
      const last = parsed.name?.lastName?.trim() ?? "";
      const combined = [first, last].filter(Boolean).join(" ").trim();
      fullName = combined || null;
    } catch {
      // Malformed `user` blob — ignore, the id_token still has what
      // we need to authenticate.
    }
  }

  return upsertAndIssueTokens({
    provider: "apple",
    providerUserId: appleSub,
    // The form's user.email is not signed and cannot authorize an email link.
    email: emailFromToken ?? "",
    emailVerified: payload.email_verified === true || payload.email_verified === "true",
    name: fullName,
    avatarUrl: null,
  });
}
