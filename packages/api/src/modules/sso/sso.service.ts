/**
 * Enterprise SSO service — generic OIDC flow.
 *
 * Supports any spec-compliant identity provider: Microsoft Entra
 * (Azure AD), Okta, Google Workspace, Auth0, JumpCloud, OneLogin,
 * Keycloak, …  The tenant's admin enters issuer + client_id +
 * client_secret + redirect_uri once via `PUT /api/v1/sso/oidc`; the
 * service handles discovery (`/.well-known/openid-configuration`),
 * caches the resolved endpoints, signs the authorization redirect,
 * and consumes the callback.
 *
 * `clientSecret` is AES-256-GCM at rest with AAD bound to the
 * tenantId + column so a DB lift can't be replayed onto a different
 * tenant.
 *
 * The auth state cookie (Redis-stored) carries the CSRF state, the
 * PKCE code_verifier (RFC 7636) and the tenant slug so the callback
 * route knows which IdP we just bounced through. PKCE is mandatory
 * even though we have a client_secret — Microsoft Entra accepts both
 * and PKCE turns a stolen client_secret into a strictly downgraded
 * threat.
 */

import crypto from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload } from "jose";
import { prisma } from "../../lib/db";
import { redis } from "../../lib/redis";
import { encrypt, decrypt } from "../../lib/encryption";
import { AppError } from "../../middleware/error";
import { logger } from "../../lib/logger";
import { env } from "../../config/env";
import { assertSafeExternalUrl, safeExternalFetch, SsrfError } from "../../lib/ssrf";
import { egressRulesEnforced } from "../../lib/egress-rules";

// ── Plan gate ──────────────────────────────────────────────
//
// SSO is a BUSINESS+ feature. The router consults this before any
// write; reads pass through so a customer who downgrades doesn't lose
// the ability to inspect their own config.
export const SSO_PLANS: ReadonlySet<string> = new Set(["BUSINESS", "ENTERPRISE"]);

// ── State store ────────────────────────────────────────────

const STATE_TTL_SECONDS = 600; // 10 minutes — IdP round-trip max

interface AuthStatePayload {
  tenantId: string;
  codeVerifier: string;
  /** Random value bound to the id_token via the `nonce` claim (replay defence). */
  nonce?: string;
  redirectAfter?: string;
}

export async function stashAuthState(payload: AuthStatePayload): Promise<string> {
  const state = crypto.randomBytes(32).toString("hex");
  await redis.set(
    `sso:state:${state}`,
    JSON.stringify(payload),
    "EX",
    STATE_TTL_SECONDS,
    "NX",
  );
  return state;
}

// Atomic read-and-delete for platforms without GETDEL (Redis < 6.2). A
// non-atomic get + del would let two concurrent callbacks both read the state.
const GET_AND_DELETE_LUA =
  "local v = redis.call('GET', KEYS[1]); if v then redis.call('DEL', KEYS[1]); end; return v";

export async function redeemAuthState(state: string): Promise<AuthStatePayload> {
  const key = `sso:state:${state}`;
  let raw: string | null;
  try {
    raw = (await redis.call("GETDEL", key)) as string | null;
  } catch {
    try {
      raw = (await redis.eval(GET_AND_DELETE_LUA, 1, key)) as string | null;
    } catch {
      // Fail closed: never fall back to a non-atomic get + del, which could
      // leave the state redeemable twice if the delete fails.
      throw new AppError(503, "SSO state store is unavailable");
    }
  }
  if (!raw) throw new AppError(400, "SSO state is invalid or already used");
  return JSON.parse(raw) as AuthStatePayload;
}

// ── PKCE ───────────────────────────────────────────────────

export function makePkce(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = crypto.randomBytes(64).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return { codeVerifier, codeChallenge };
}

// ── Discovery cache ────────────────────────────────────────
//
// Discovery responses are cached on the row for 24h. Refresh window
// is deliberately conservative — Microsoft / Google rotate jwks_uri
// signing keys roughly every 24-72h and we want our cache to be
// shorter than that worst case.

const DISCOVERY_TTL_MS = 24 * 60 * 60 * 1000;

interface DiscoveryDoc {
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  issuer: string;
}

const IDP_REQUEST_TIMEOUT_MS = 10_000;

/**
 * Validate an endpoint advertised by an IdP discovery document before it is
 * stored. Discovery content is remote-controlled, so it is treated like any
 * other external URL: https only, and server-contacted endpoints must resolve
 * to public addresses. They may live on a different origin than the issuer
 * (e.g. Google), so origin equality is deliberately not required.
 */
async function assertDiscoveredEndpoint(
  field: string,
  value: unknown,
  opts: { serverContacted: boolean },
): Promise<string> {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw new AppError(400, `OIDC discovery ${field} is missing or invalid`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new AppError(400, `OIDC discovery ${field} is not a valid URL`);
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new AppError(400, `OIDC discovery ${field} must be a plain https URL`);
  }
  if (opts.serverContacted) {
    try {
      await assertSafeExternalUrl(parsed.toString(), { requireHttps: true });
    } catch (err) {
      if (err instanceof SsrfError) {
        throw new AppError(400, `OIDC discovery ${field} rejected: ${err.message}`);
      }
      throw err;
    }
  }
  return parsed.toString();
}

export async function getOidcConnection(tenantId: string) {
  const conn = await prisma.oidcConnection.findUnique({
    where: { tenantId },
  });
  if (!conn) throw new AppError(404, "SSO not configured for this tenant");
  if (!conn.isActive) throw new AppError(403, "SSO connection is disabled");

  // Refresh discovery if stale.
  const stale =
    !conn.discoveredAt ||
    Date.now() - conn.discoveredAt.getTime() > DISCOVERY_TTL_MS ||
    !conn.authorizationEndpoint ||
    !conn.tokenEndpoint ||
    !conn.jwksUri;
  if (stale) {
    const url = conn.discoveryUrl ?? `${conn.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    // The discovery fetch is pinned to the validated address; redirects stay on
    // the same origin and every hop is re-validated (see lib/ssrf).
    let res: Response;
    try {
      res = await safeExternalFetch(
        url,
        { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(IDP_REQUEST_TIMEOUT_MS) },
        { requireHttps: true, maxResponseBytes: 1024 * 1024, tenantEgress: { purpose: "sso", tenantId } },
      );
    } catch (err) {
      if (err instanceof SsrfError) {
        throw new AppError(400, `Discovery URL rejected: ${err.message}`);
      }
      throw err;
    }
    if (!res.ok) {
      throw new AppError(502, `OIDC discovery failed: ${res.status}`);
    }
    const doc = (await res.json()) as DiscoveryDoc;
    if (doc.issuer && doc.issuer !== conn.issuer) {
      logger.warn(
        { tenantId, expected: conn.issuer, actual: doc.issuer },
        "OIDC discovery returned an issuer that disagrees with config — refusing to cache",
      );
      throw new AppError(400, "OIDC discovery issuer mismatch");
    }
    // Endpoints from the document are untrusted: validate before they are
    // stored (and later contacted with the client secret).
    const authorizationEndpoint = await assertDiscoveredEndpoint(
      "authorization_endpoint",
      doc.authorization_endpoint,
      { serverContacted: false },
    );
    const tokenEndpoint = await assertDiscoveredEndpoint("token_endpoint", doc.token_endpoint, {
      serverContacted: true,
    });
    const jwksUri = await assertDiscoveredEndpoint("jwks_uri", doc.jwks_uri, { serverContacted: true });
    await prisma.oidcConnection.update({
      where: { id: conn.id },
      data: {
        authorizationEndpoint,
        tokenEndpoint,
        jwksUri,
        discoveredAt: new Date(),
      },
    });
    return {
      ...conn,
      authorizationEndpoint,
      tokenEndpoint,
      jwksUri,
    };
  }
  return conn;
}

// ── Authorization URL builder ──────────────────────────────

export async function buildAuthUrl(
  tenantId: string,
  options: { redirectAfter?: string } = {},
): Promise<{ url: string; state: string }> {
  const conn = await getOidcConnection(tenantId);
  const { codeVerifier, codeChallenge } = makePkce();
  const nonce = crypto.randomBytes(32).toString("base64url");
  const state = await stashAuthState({
    tenantId,
    codeVerifier,
    nonce,
    redirectAfter: options.redirectAfter,
  });

  const params = new URLSearchParams({
    response_type: "code",
    client_id: conn.clientId,
    redirect_uri: conn.redirectUri,
    scope: conn.scopes,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return {
    url: `${conn.authorizationEndpoint}?${params.toString()}`,
    state,
  };
}

// ── Callback consumer ──────────────────────────────────────

interface ConsumeResult {
  email: string;
  sub: string;
  name?: string;
  picture?: string;
  hostedDomain?: string;
  tenantId: string;
  redirectAfter?: string;
}

const SSO_SECRET_AAD_PURPOSE = "oidc_connection|client_secret";
function aadFor(tenantId: string): string {
  return `${tenantId}|${SSO_SECRET_AAD_PURPOSE}`;
}

export async function consumeCallback(params: {
  code: string;
  state: string;
}): Promise<ConsumeResult> {
  const stateData = await redeemAuthState(params.state);
  const conn = await getOidcConnection(stateData.tenantId);
  if (!conn.tokenEndpoint) {
    throw new AppError(500, "OIDC token endpoint not discovered");
  }

  // Decrypt the client secret with the AAD that was used at encrypt
  // time. A mismatched tenantId means the row was lifted from another
  // tenant — decryption fails authentication, blocking the attack.
  let clientSecret: string;
  try {
    clientSecret = decrypt(conn.encryptedSecret, aadFor(conn.tenantId));
  } catch {
    throw new AppError(500, "Failed to decrypt OIDC client secret");
  }

  // Exchange the auth code for tokens (PKCE-bound).
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: params.code,
    redirect_uri: conn.redirectUri,
    client_id: conn.clientId,
    client_secret: clientSecret,
    code_verifier: stateData.codeVerifier,
  });
  // The stored endpoint may predate validation (or the host's DNS may have
  // changed since): re-validate and pin at request time, https only.
  let tokenRes: Response;
  try {
    tokenRes = await safeExternalFetch(
      conn.tokenEndpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        signal: AbortSignal.timeout(IDP_REQUEST_TIMEOUT_MS),
      },
      { requireHttps: true, maxResponseBytes: 1024 * 1024, tenantEgress: { purpose: "sso", tenantId: conn.tenantId } },
    );
  } catch (err) {
    if (err instanceof SsrfError) {
      logger.warn({ tenantId: conn.tenantId }, "OIDC token endpoint rejected by outbound guard");
      throw new AppError(502, "OIDC token endpoint is not reachable");
    }
    throw err;
  }
  if (!tokenRes.ok) {
    // FINDINGS L1 — do NOT log the raw IdP response body: a non-spec IdP
    // could return tokens inside an error body, leaking them to logs (pino
    // redaction won't catch a free-form string). Log status + the
    // allowlisted OAuth error fields only.
    let errCode: string | undefined;
    let errDesc: string | undefined;
    try {
      const j = (await tokenRes.json()) as { error?: string; error_description?: string };
      errCode = typeof j.error === "string" ? j.error.slice(0, 100) : undefined;
      errDesc = typeof j.error_description === "string" ? j.error_description.slice(0, 200) : undefined;
    } catch {
      /* non-JSON error body — log status only */
    }
    logger.warn(
      { tenantId: conn.tenantId, status: tokenRes.status, error: errCode, errorDescription: errDesc },
      "OIDC token exchange failed",
    );
    throw new AppError(401, `OIDC token exchange failed: ${tokenRes.status}`);
  }
  const tokenJson = (await tokenRes.json()) as { id_token?: string };
  if (!tokenJson.id_token) {
    throw new AppError(401, "OIDC token response missing id_token");
  }

  const decoded = await verifyIdToken(tokenJson.id_token, {
    issuer: conn.issuer,
    clientId: conn.clientId,
    jwksUri: conn.jwksUri,
    nonce: stateData.nonce,
    tenantId: conn.tenantId,
  });

  // Only trust an address the IdP says it verified. A missing claim is treated
  // as unverified (fail closed): accepting it would let a tenant user claim any
  // address at the IdP, including one belonging to an existing account.
  //
  // Microsoft Entra does not emit `email_verified`. It offers the optional
  // `xms_edov` claim (email domain owner verified) instead, which must be
  // enabled on the app registration; we honour it only for an Entra issuer
  // and only when it is boolean true. Anything else keeps the strict rejection.
  const verified =
    decoded.email_verified === true ||
    (decoded.email_verified === undefined && isEntraIssuer(conn.issuer) && decoded.xms_edov === true);
  if (!verified) {
    throw new AppError(403, "OIDC email is not verified by the identity provider");
  }

  const email = typeof decoded.email === "string" ? decoded.email.toLowerCase() : "";
  if (!email) throw new AppError(400, "OIDC token has no email claim");

  // Domain allowlist enforcement.
  if (conn.domains) {
    const allowed = conn.domains
      .split(",")
      .map((d) => d.trim().toLowerCase())
      .filter(Boolean);
    if (allowed.length > 0) {
      const emailDomain = email.split("@")[1] ?? "";
      const hd = String(decoded.hd ?? "").toLowerCase();
      const ok = allowed.includes(emailDomain) || (hd && allowed.includes(hd));
      if (!ok) {
        throw new AppError(403, "Email domain is not in this tenant's allowlist");
      }
    }
  }

  if (typeof decoded.sub !== "string" || !decoded.sub) {
    throw new AppError(401, "OIDC token has no subject");
  }

  return {
    email,
    sub: decoded.sub,
    name: typeof decoded.name === "string" ? decoded.name : undefined,
    picture: typeof decoded.picture === "string" ? decoded.picture : undefined,
    hostedDomain: typeof decoded.hd === "string" ? decoded.hd : undefined,
    tenantId: conn.tenantId,
    redirectAfter: stateData.redirectAfter,
  };
}

// ── id_token verification ──────────────────────────────────

const ALLOWED_ID_TOKEN_ALGS = ["RS256", "RS384", "RS512", "ES256", "ES384", "ES512", "PS256"];
const CLOCK_TOLERANCE_SECONDS = 30;

// One remote key set per jwks_uri, kept for the life of the process. jose
// caches and rotates the keys inside the set (by `kid`).
// Bounded: the oldest entry is dropped past the cap (Map keeps insertion order).
const JWKS_CACHE_MAX = 256;
const jwksSets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

const ENTRA_ISSUER_RE = /^https:\/\/login\.microsoftonline\.com\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/v2\.0$/i;
function isEntraIssuer(issuer: string): boolean {
  return ENTRA_ISSUER_RE.test(issuer);
}

function getJwks(jwksUri: string, tenantId: string) {
  // Under the egress rules a key set is fetched on its own tenant's approval.
  const key = egressRulesEnforced() ? `${tenantId} ${jwksUri}` : jwksUri;
  let set = jwksSets.get(key);
  if (!set) {
    set = createRemoteJWKSet(new URL(jwksUri), {
      timeoutDuration: IDP_REQUEST_TIMEOUT_MS,
      // Keys are fetched through the same outbound guard as discovery and the
      // token endpoint (https only, public addresses, pinned, same-origin redirects).
      [customFetch]: (url: string, init: RequestInit) =>
        safeExternalFetch(url, init, { requireHttps: true, maxResponseBytes: 1024 * 1024, tenantEgress: { purpose: "sso", tenantId } }),
    });
    if (jwksSets.size >= JWKS_CACHE_MAX) {
      const oldest = jwksSets.keys().next().value;
      if (oldest !== undefined) jwksSets.delete(oldest);
    }
    jwksSets.set(key, set);
  }
  return set;
}

async function verifyIdToken(
  idToken: string,
  opts: { issuer: string; clientId: string; jwksUri?: string | null; nonce?: string; tenantId: string },
): Promise<JWTPayload & { email?: unknown; email_verified?: unknown; hd?: unknown; azp?: unknown; xms_edov?: unknown; name?: unknown; picture?: unknown }> {
  // Fail closed: without a known key set there is nothing to verify against.
  if (!opts.jwksUri) {
    throw new AppError(500, "OIDC jwks_uri is not configured for this connection");
  }
  // A state without a nonce cannot be matched against the token.
  if (!opts.nonce) {
    throw new AppError(401, "OIDC state has no nonce");
  }
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(idToken, getJwks(opts.jwksUri, opts.tenantId), {
      issuer: opts.issuer,
      audience: opts.clientId,
      algorithms: ALLOWED_ID_TOKEN_ALGS,
      clockTolerance: CLOCK_TOLERANCE_SECONDS,
      requiredClaims: ["exp", "sub"],
    }));
  } catch (err) {
    logger.warn(
      { tenantId: opts.tenantId, reason: err instanceof Error ? err.name : "unknown" },
      "OIDC id_token verification failed",
    );
    throw new AppError(401, "OIDC id_token verification failed");
  }
  // OIDC Core 3.1.3.7: with several audiences, `azp` must be present and be us.
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== opts.clientId) {
    throw new AppError(401, "OIDC authorized party mismatch");
  }
  if (typeof payload.nonce !== "string" || payload.nonce !== opts.nonce) {
    throw new AppError(401, "OIDC nonce mismatch");
  }
  return payload;
}

// ── Config CRUD ────────────────────────────────────────────

export async function upsertOidcConnection(
  tenantId: string,
  input: {
    issuer: string;
    clientId: string;
    clientSecret?: string;
    redirectUri: string;
    scopes?: string;
    domains?: string;
    discoveryUrl?: string;
    isActive?: boolean;
  },
): Promise<{ id: string }> {
  // Validate the issuer is a real https:// URL and that any tenant-
  // supplied discovery URL passes the SSRF guard.
  try {
    await assertSafeExternalUrl(input.issuer);
    await assertSafeExternalUrl(input.redirectUri);
    if (input.discoveryUrl) await assertSafeExternalUrl(input.discoveryUrl);
  } catch (err) {
    const message = err instanceof SsrfError ? err.message : String(err);
    throw new AppError(400, `OIDC config URL rejected: ${message}`);
  }

  const existing = await prisma.oidcConnection.findUnique({ where: { tenantId } });
  const aad = aadFor(tenantId);
  const encryptedSecret =
    input.clientSecret !== undefined
      ? encrypt(input.clientSecret, aad)
      : existing?.encryptedSecret;
  if (!encryptedSecret) {
    throw new AppError(400, "clientSecret is required when creating a new OIDC connection");
  }

  const row = await prisma.oidcConnection.upsert({
    where: { tenantId },
    create: {
      tenantId,
      issuer: input.issuer,
      clientId: input.clientId,
      encryptedSecret,
      redirectUri: input.redirectUri,
      scopes: input.scopes ?? "openid email profile",
      domains: input.domains ?? "",
      discoveryUrl: input.discoveryUrl ?? null,
      isActive: input.isActive ?? true,
    },
    update: {
      issuer: input.issuer,
      clientId: input.clientId,
      encryptedSecret,
      redirectUri: input.redirectUri,
      scopes: input.scopes ?? existing?.scopes ?? "openid email profile",
      domains: input.domains ?? existing?.domains ?? "",
      discoveryUrl: input.discoveryUrl ?? existing?.discoveryUrl ?? null,
      isActive: input.isActive ?? existing?.isActive ?? true,
      // Re-trigger discovery on config change.
      authorizationEndpoint: null,
      tokenEndpoint: null,
      jwksUri: null,
      discoveredAt: null,
    },
  });
  return { id: row.id };
}

export async function deleteOidcConnection(tenantId: string): Promise<void> {
  await prisma.oidcConnection.deleteMany({ where: { tenantId } });
}

export async function getOidcConfigSafe(tenantId: string) {
  const conn = await prisma.oidcConnection.findUnique({ where: { tenantId } });
  if (!conn) return null;
  return {
    issuer: conn.issuer,
    clientId: conn.clientId,
    redirectUri: conn.redirectUri,
    scopes: conn.scopes,
    domains: conn.domains,
    discoveryUrl: conn.discoveryUrl,
    isActive: conn.isActive,
    discoveredAt: conn.discoveredAt,
    // clientSecret deliberately omitted — the dashboard never sees the
    // plaintext, only a "configured ✓" badge.
    hasSecret: true,
  };
}
