/**
 * OIDC id_token verification (signature, iss/aud/exp, nonce, email_verified)
 * and single-use state redemption. Hermetic: the IdP key set is a local JWKS
 * injected in place of the remote one; the token endpoint is stubbed.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, customFetch, exportJWK, generateKeyPair, type JWK, type KeyLike } from "jose";

const jwks = vi.hoisted(() => ({ current: null as unknown, factory: vi.fn() }));
vi.mock("jose", async (importOriginal) => {
  const actual = await importOriginal<typeof import("jose")>();
  return {
    ...actual,
    createRemoteJWKSet: (...args: unknown[]) => {
      jwks.factory(...args);
      return (header: any, token: any) => (jwks.current as any)(header, token);
    },
  };
});

const net = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("../../../lib/ssrf", () => ({
  SsrfError: class SsrfError extends Error {},
  assertSafeExternalUrl: vi.fn(),
  safeExternalFetch: net.fetch,
}));

const db = vi.hoisted(() => ({ find: vi.fn(), update: vi.fn() }));
vi.mock("../../../lib/db", () => ({
  prisma: { oidcConnection: { findUnique: db.find, update: db.update } },
}));
const redis = vi.hoisted(() => ({ call: vi.fn(), eval: vi.fn(), get: vi.fn(), del: vi.fn(), set: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis }));
vi.mock("../../../lib/encryption", () => ({ encrypt: vi.fn(), decrypt: vi.fn(() => "client-secret") }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.example.com" } }));

import { buildAuthUrl, consumeCallback, getOidcConnection, redeemAuthState } from "../sso.service";

const ISSUER = "https://idp.example.com";
const CLIENT_ID = "client-1";
const NONCE = "nonce-abc";
const JWKS_URI = `${ISSUER}/jwks`;

let signKey: KeyLike;
let otherKey: KeyLike;

beforeAll(async () => {
  const good = await generateKeyPair("RS256", { extractable: true });
  const other = await generateKeyPair("RS256", { extractable: true });
  signKey = good.privateKey;
  otherKey = other.privateKey;
  const pub: JWK = { ...(await exportJWK(good.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  jwks.current = createLocalJWKSet({ keys: [pub] });
});

function connection(overrides: Record<string, unknown> = {}) {
  return {
    id: "conn-1",
    tenantId: "tenant-1",
    isActive: true,
    issuer: ISSUER,
    discoveryUrl: null,
    discoveredAt: new Date(),
    authorizationEndpoint: `${ISSUER}/authorize`,
    tokenEndpoint: `${ISSUER}/token`,
    jwksUri: JWKS_URI,
    clientId: CLIENT_ID,
    encryptedSecret: "enc",
    redirectUri: "https://api.example.com/cb",
    scopes: "openid email",
    domains: "",
    ...overrides,
  };
}

const goodClaims = { email: "Ann@Example.com", email_verified: true, nonce: NONCE };

async function mint(
  claims: Record<string, unknown> = goodClaims,
  o: {
    key?: KeyLike;
    iss?: string;
    aud?: string | string[];
    exp?: string | number | null;
    sub?: string | null;
    kid?: string;
  } = {},
) {
  const jwt = new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", kid: o.kid ?? "k1" })
    .setIssuer(o.iss ?? ISSUER)
    .setAudience(o.aud ?? CLIENT_ID)
    .setIssuedAt();
  if (o.sub !== null) jwt.setSubject(o.sub ?? "user-1");
  if (o.exp !== null) jwt.setExpirationTime(o.exp ?? "5m");
  return jwt.sign(o.key ?? signKey);
}

function b64(obj: unknown) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

function respondWith(idToken: string) {
  net.fetch.mockImplementation(async () => new Response(JSON.stringify({ id_token: idToken }), { status: 200 }));
}

function stateInRedis(payload: Record<string, unknown> = { nonce: NONCE }) {
  redis.call.mockResolvedValue(JSON.stringify({ tenantId: "tenant-1", codeVerifier: "v", ...payload }));
}

beforeEach(() => {
  db.find.mockResolvedValue(connection());
  stateInRedis();
});
afterEach(() => {
  vi.clearAllMocks();
});

const run = () => consumeCallback({ code: "c", state: "s" });

describe("id_token verification", () => {
  it("accepts a correctly signed token and lowercases the email", async () => {
    respondWith(await mint());
    const r = await run();
    expect(r).toMatchObject({ email: "ann@example.com", sub: "user-1", tenantId: "tenant-1" });
  });

  it("fetches keys for the discovered jwks_uri once per URI (process-level cache)", async () => {
    const uri = `${ISSUER}/jwks-cache-probe`;
    db.find.mockResolvedValue(connection({ jwksUri: uri }));
    respondWith(await mint());
    await run();
    await run();
    expect(jwks.factory.mock.calls.filter((c) => String(c[0]) === uri)).toHaveLength(1);
  });

  it("rejects a token with a forged signature", async () => {
    const t = await mint();
    const [h, p] = t.split(".");
    respondWith(`${h}.${p}.${Buffer.from("not-the-signature").toString("base64url")}`);
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a token whose payload was tampered after signing", async () => {
    const t = await mint();
    const [h, , s] = t.split(".");
    const p = b64({ iss: ISSUER, aud: CLIENT_ID, sub: "admin", exp: 9999999999, ...goodClaims });
    respondWith(`${h}.${p}.${s}`);
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a token signed with a different key", async () => {
    respondWith(await mint(goodClaims, { key: otherKey }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects alg none", async () => {
    const t = `${b64({ alg: "none", typ: "JWT" })}.${b64({
      iss: ISSUER, aud: CLIENT_ID, sub: "u", exp: 9999999999, ...goodClaims,
    })}.`;
    respondWith(t);
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects an HS256 token (key-confusion attempt)", async () => {
    const t = await new SignJWT(goodClaims)
      .setProtectedHeader({ alg: "HS256", kid: "k1" })
      .setIssuer(ISSUER).setAudience(CLIENT_ID).setSubject("u").setExpirationTime("5m")
      .sign(new TextEncoder().encode("shared-secret-shared-secret-1234567"));
    respondWith(t);
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a wrong issuer", async () => {
    respondWith(await mint(goodClaims, { iss: "https://evil.example.com" }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a wrong audience", async () => {
    respondWith(await mint(goodClaims, { aud: "someone-else" }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects an expired token", async () => {
    respondWith(await mint(goodClaims, { exp: Math.floor(Date.now() / 1000) - 3600 }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a validly signed token without exp", async () => {
    respondWith(await mint(goodClaims, { exp: null }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a validly signed token without sub", async () => {
    respondWith(await mint(goodClaims, { sub: null }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects HS256 even when the key set holds a matching oct key (algorithm allowlist)", async () => {
    const secret = new TextEncoder().encode("shared-secret-shared-secret-1234567");
    const rsaSet = jwks.current;
    jwks.current = createLocalJWKSet({
      keys: [{ kty: "oct", kid: "oct1", alg: "HS256", k: Buffer.from(secret).toString("base64url") }],
    });
    try {
      const t = await new SignJWT(goodClaims)
        .setProtectedHeader({ alg: "HS256", kid: "oct1" })
        .setIssuer(ISSUER)
        .setAudience(CLIENT_ID)
        .setSubject("u")
        .setExpirationTime("5m")
        .sign(secret);
      respondWith(t);
      await expect(run()).rejects.toMatchObject({ statusCode: 401 });
    } finally {
      jwks.current = rsaSet;
    }
  });

  it("accepts a multi-audience token only when azp is the client id", async () => {
    respondWith(await mint({ ...goodClaims, azp: CLIENT_ID }, { aud: [CLIENT_ID, "other"] }));
    await expect(run()).resolves.toMatchObject({ email: "ann@example.com" });
  });

  it("rejects a multi-audience token with a missing azp", async () => {
    respondWith(await mint(goodClaims, { aud: [CLIENT_ID, "other"] }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a multi-audience token with a foreign azp", async () => {
    respondWith(await mint({ ...goodClaims, azp: "other" }, { aud: [CLIENT_ID, "other"] }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a wrong nonce", async () => {
    respondWith(await mint({ ...goodClaims, nonce: "other" }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a missing nonce claim", async () => {
    respondWith(await mint({ email: "a@example.com", email_verified: true }));
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects when the stored state carries no nonce", async () => {
    stateInRedis({ nonce: undefined });
    respondWith(await mint());
    await expect(run()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects email_verified false", async () => {
    respondWith(await mint({ ...goodClaims, email_verified: false }));
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects email_verified missing", async () => {
    respondWith(await mint({ email: "a@example.com", nonce: NONCE }));
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects email_verified given as a string", async () => {
    respondWith(await mint({ ...goodClaims, email_verified: "true" }));
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("stops with an explicit error when the provider publishes no jwks_uri", async () => {
    db.find.mockResolvedValue(connection({ jwksUri: null }));
    net.fetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
          }),
          { status: 200 },
        ),
    );
    await expect(run()).rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining("jwks_uri") });
  });
});

describe("authorization request", () => {
  it("sends a random nonce and stores the same value with the state", async () => {
    redis.set.mockResolvedValue("OK");
    const a = await buildAuthUrl("tenant-1");
    const b = await buildAuthUrl("tenant-1");
    const nonceA = new URL(a.url).searchParams.get("nonce");
    const nonceB = new URL(b.url).searchParams.get("nonce");
    expect(nonceA).toBeTruthy();
    expect(nonceA).not.toBe(nonceB);
    const stored = JSON.parse(redis.set.mock.calls[0][1]);
    expect(stored.nonce).toBe(nonceA);
    expect(redis.set.mock.calls[0][0]).toBe(`sso:state:${a.state}`);
  });
});

describe("single-use state", () => {
  it("uses GETDEL when available", async () => {
    stateInRedis();
    await expect(redeemAuthState("s")).resolves.toMatchObject({ tenantId: "tenant-1" });
    expect(redis.eval).not.toHaveBeenCalled();
  });

  it("falls back to an atomic script (not separate get + del) without GETDEL", async () => {
    redis.call.mockRejectedValue(new Error("ERR unknown command 'GETDEL'"));
    redis.eval.mockResolvedValue(JSON.stringify({ tenantId: "tenant-1", codeVerifier: "v" }));
    await expect(redeemAuthState("s")).resolves.toMatchObject({ tenantId: "tenant-1" });
    expect(redis.eval).toHaveBeenCalledTimes(1);
    expect(redis.get).not.toHaveBeenCalled();
    expect(redis.del).not.toHaveBeenCalled();
  });

  it("rejects the second use of a state (GETDEL path)", async () => {
    redis.call
      .mockResolvedValueOnce(JSON.stringify({ tenantId: "tenant-1", codeVerifier: "v" }))
      .mockResolvedValueOnce(null);
    await redeemAuthState("s");
    await expect(redeemAuthState("s")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("rejects the second use of a state (script path)", async () => {
    redis.call.mockRejectedValue(new Error("unknown command"));
    redis.eval
      .mockResolvedValueOnce(JSON.stringify({ tenantId: "tenant-1", codeVerifier: "v" }))
      .mockResolvedValueOnce(null);
    await redeemAuthState("s");
    await expect(redeemAuthState("s")).rejects.toMatchObject({ statusCode: 400 });
  });

  it("fails closed when neither atomic path works", async () => {
    redis.call.mockRejectedValue(new Error("unknown command"));
    redis.eval.mockRejectedValue(new Error("NOSCRIPT disabled"));
    await expect(redeemAuthState("s")).rejects.toMatchObject({ statusCode: 503 });
    expect(redis.get).not.toHaveBeenCalled();
  });
});

describe("connections without a stored jwks_uri", () => {
  it("re-runs discovery when discovery is fresh but jwksUri is null, and stores jwksUri", async () => {
    db.find.mockResolvedValue(connection({ jwksUri: null }));
    db.update.mockResolvedValue({});
    net.fetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            issuer: ISSUER,
            authorization_endpoint: `${ISSUER}/authorize`,
            token_endpoint: `${ISSUER}/token`,
            jwks_uri: JWKS_URI,
          }),
          { status: 200 },
        ),
    );
    const conn = await getOidcConnection("tenant-1");
    expect(net.fetch).toHaveBeenCalledTimes(1);
    expect(conn.jwksUri).toBe(JWKS_URI);
    expect(db.update.mock.calls[0][0].data.jwksUri).toBe(JWKS_URI);
  });

  it("does not re-run discovery when everything is stored and fresh", async () => {
    await getOidcConnection("tenant-1");
    expect(net.fetch).not.toHaveBeenCalled();
  });
});

describe("Microsoft Entra email verification (xms_edov)", () => {
  const TID = "0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d";
  const ENTRA = "https://login.microsoftonline.com/" + TID + "/v2.0";
  const noVerified = { email: "ann@example.com", nonce: NONCE };

  it("accepts an Entra token with xms_edov true and no email_verified", async () => {
    db.find.mockResolvedValue(connection({ issuer: ENTRA }));
    respondWith(await mint({ ...noVerified, xms_edov: true }, { iss: ENTRA }));
    await expect(run()).resolves.toMatchObject({ email: "ann@example.com" });
  });

  for (const [name, extra] of [
    ["missing", {}],
    ["false", { xms_edov: false }],
    ["a string", { xms_edov: "true" }],
  ] as const) {
    it("rejects an Entra token with xms_edov " + name, async () => {
      db.find.mockResolvedValue(connection({ issuer: ENTRA }));
      respondWith(await mint({ ...noVerified, ...extra }, { iss: ENTRA }));
      await expect(run()).rejects.toMatchObject({ statusCode: 403 });
    });
  }

  it("rejects xms_edov true from a non-Entra issuer", async () => {
    respondWith(await mint({ ...noVerified, xms_edov: true }));
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
  });

  it("rejects xms_edov true when email_verified is explicitly false", async () => {
    db.find.mockResolvedValue(connection({ issuer: ENTRA }));
    respondWith(await mint({ ...noVerified, email_verified: false, xms_edov: true }, { iss: ENTRA }));
    await expect(run()).rejects.toMatchObject({ statusCode: 403 });
  });
});

describe("remote key set plumbing", () => {
  it("routes key fetches through the SSRF-guarded fetch", async () => {
    const uri = ISSUER + "/jwks-fetch-probe";
    db.find.mockResolvedValue(connection({ jwksUri: uri }));
    respondWith(await mint());
    await run();
    const call = jwks.factory.mock.calls.find((c) => String(c[0]) === uri)!;
    const guarded = call[1][customFetch] as (u: string, i: RequestInit) => Promise<Response>;
    net.fetch.mockClear();
    net.fetch.mockImplementation(async () => new Response("{}", { status: 200 }));
    await guarded(uri, { method: "GET" });
    expect(net.fetch).toHaveBeenCalledTimes(1);
    expect(net.fetch.mock.calls[0][0]).toBe(uri);
    expect(net.fetch.mock.calls[0][2]).toMatchObject({ requireHttps: true });
  });

  it("bounds the key-set cache at 256 and drops the oldest first", async () => {
    const uri = (i: number) => ISSUER + "/jwks-cap-" + i;
    const built = (i: number) => jwks.factory.mock.calls.filter((c) => String(c[0]) === uri(i)).length;
    for (let i = 0; i < 257; i++) {
      db.find.mockResolvedValue(connection({ jwksUri: uri(i) }));
      respondWith(await mint());
      await run();
    }
    expect(built(0)).toBe(1);
    db.find.mockResolvedValue(connection({ jwksUri: uri(256) }));
    respondWith(await mint());
    await run();
    expect(built(256)).toBe(1); // newest still cached
    db.find.mockResolvedValue(connection({ jwksUri: uri(0) }));
    respondWith(await mint());
    await run();
    expect(built(0)).toBe(2); // oldest was evicted and rebuilt
  });
});
