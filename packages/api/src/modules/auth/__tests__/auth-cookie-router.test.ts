/**
 * D-007 / E9 — auth router wires the cookie helpers correctly.
 *
 * The MODE gate (does a cookie actually get set?) lives inside lib/authCookies
 * and is proven in middleware/__tests__/auth-cookie.test.ts. Here we prove the
 * ROUTER contract that holds in BOTH modes:
 *   • login / register / refresh call setAuthCookies with the issued bundle,
 *     and the JSON response body is unchanged (mobile/existing clients safe);
 *   • refresh prefers a body token, else falls back to the refresh cookie
 *     behind the CSRF gate, else preserves the strict-400 validation;
 *   • logout clears the cookies.
 *
 * auth.service and lib/authCookies are mocked; handlers are extracted straight
 * off the Router stack (same zero-network harness as pipeline-router tests).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const loginMock = vi.hoisted(() => vi.fn());
const registerMock = vi.hoisted(() => vi.fn());
const refreshTokensMock = vi.hoisted(() => vi.fn());
const revokeAllMock = vi.hoisted(() => vi.fn());
const userIdFromRefreshMock = vi.hoisted(() => vi.fn());
const passwordResetMock = vi.hoisted(() => vi.fn());
const resendVerifyMock = vi.hoisted(() => vi.fn());
const completeMfaLoginMock = vi.hoisted(() => vi.fn());
const redeemExchangeMock = vi.hoisted(() => vi.fn());

// Mock the whole service module — only the functions the tested handlers
// call need real behavior; the rest are referenced only inside untested
// handlers, so `undefined` is harmless.
vi.mock("../auth.service", () => ({
  login: (...a: unknown[]) => loginMock(...a),
  completeMfaLogin: (...a: unknown[]) => completeMfaLoginMock(...a),
  register: (...a: unknown[]) => registerMock(...a),
  refreshTokens: (...a: unknown[]) => refreshTokensMock(...a),
  revokeAllRefreshTokens: (...a: unknown[]) => revokeAllMock(...a),
  userIdFromRefreshToken: (...a: unknown[]) => userIdFromRefreshMock(...a),
  requestPasswordReset: (...a: unknown[]) => passwordResetMock(...a),
  resendVerifyEmail: (...a: unknown[]) => resendVerifyMock(...a),
  redeemOAuthExchange: (...a: unknown[]) => redeemExchangeMock(...a),
}));
// Handler fixtures must not instantiate the production Redis client through
// the router's rate-limit dependency. No socket is needed for cookie contracts.
vi.mock("../../../lib/redis", () => ({ redis: {} }));

// jwt.verify checks access and push-cleanup refresh proofs on auth-optional logout. Mocking it
// lets us drive "valid access" vs "expired access → fall back to refresh"
// without signing real tokens.
const jwtVerifyMock = vi.hoisted(() => vi.fn());
vi.mock("jsonwebtoken", () => ({
  default: { verify: (...a: unknown[]) => jwtVerifyMock(...a) },
}));

const setAuthCookiesMock = vi.hoisted(() => vi.fn());
const clearAuthCookiesMock = vi.hoisted(() => vi.fn());
const getCookieAccessTokenMock = vi.hoisted(() => vi.fn());
const getCookieRefreshTokenMock = vi.hoisted(() => vi.fn());
const csrfOkMock = vi.hoisted(() => vi.fn());
const bodyMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/authCookies", () => ({
  setAuthCookies: (...a: unknown[]) => setAuthCookiesMock(...a),
  clearAuthCookies: (...a: unknown[]) => clearAuthCookiesMock(...a),
  getCookieAccessToken: (...a: unknown[]) => getCookieAccessTokenMock(...a),
  getCookieRefreshToken: (...a: unknown[]) => getCookieRefreshTokenMock(...a),
  csrfOkForCookieAuth: (...a: unknown[]) => csrfOkMock(...a),
  authResponseBody: (...a: unknown[]) => bodyMock(...a),
}));

import { authRouter } from "../auth.router";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function invoke(handler: any, req: any) {
  const res = mockRes();
  let nextErr: any = undefined;
  await handler(
    { headers: {}, method: "POST", body: {}, query: {}, ip: "1.2.3.4", ...req },
    res,
    (err?: any) => {
      nextErr = err;
    },
  );
  return { res, nextErr };
}

const BUNDLE = {
  token: "access-jwt",
  refreshToken: "refresh-jwt",
  user: { id: "u1", email: "a@b.com", name: "A", role: "admin" },
  tenant: { id: "t1", name: "Acme", slug: "acme", plan: "FREE" },
};

beforeEach(() => {
  vi.clearAllMocks();
  csrfOkMock.mockReturnValue(true);
  bodyMock.mockImplementation((_req: unknown, b: unknown) => b);
  getCookieAccessTokenMock.mockReturnValue(null);
  getCookieRefreshTokenMock.mockReturnValue(null);
});

describe("POST /login", () => {
  const handler = getHandler(authRouter, "post", "/login");

  it("sets auth cookies with the bundle and returns the unchanged body", async () => {
    loginMock.mockResolvedValue(BUNDLE);
    const { res, nextErr } = await invoke(handler, {
      body: { email: "a@b.com", password: "x" },
    });
    expect(nextErr).toBeUndefined();
    expect(loginMock).toHaveBeenCalledWith({ email: "a@b.com", password: "x" }, "1.2.3.4");
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(res.body).toBe(BUNDLE); // body identical → mobile/existing clients safe
  });
});

describe("BRA-118 second factor at the router", () => {
  const CHALLENGE = { mfaRequired: true, mfaToken: "opaque-challenge-value-123", methods: ["totp", "recovery_code"] };

  it("POST /login with a challenge result sets NO cookies and returns the challenge body only", async () => {
    const handler = getHandler(authRouter, "post", "/login");
    loginMock.mockResolvedValue(CHALLENGE);
    const { res, nextErr } = await invoke(handler, { body: { email: "a@b.com", password: "x" } });
    expect(nextErr).toBeUndefined();
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
    expect(res.body).toBe(CHALLENGE);
    expect(res.body).not.toHaveProperty("token");
  });

  it("POST /mfa/verify passes the body to the service, sets the cookies and returns the bundle", async () => {
    const handler = getHandler(authRouter, "post", "/mfa/verify");
    completeMfaLoginMock.mockResolvedValue(BUNDLE);
    const body = { mfaToken: "opaque-challenge-value-123", code: "123456" };
    const { res, nextErr } = await invoke(handler, { body });
    expect(nextErr).toBeUndefined();
    expect(completeMfaLoginMock).toHaveBeenCalledWith(body);
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(res.body).toBe(BUNDLE);
  });

  it("POST /mfa/verify (cookie mode, web request): cookies get the full bundle, body is filtered", async () => {
    const SAFE = { user: BUNDLE.user, tenant: BUNDLE.tenant };
    completeMfaLoginMock.mockResolvedValue(BUNDLE);
    bodyMock.mockReturnValue(SAFE);
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/verify"), {
      headers: { "x-requested-with": "XMLHttpRequest" },
      body: { mfaToken: "opaque-challenge-value-123", code: "123456" },
    });
    expect(nextErr).toBeUndefined();
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(bodyMock).toHaveBeenCalledWith(expect.anything(), BUNDLE);
    expect(res.body).toBe(SAFE);
    expect(res.body).not.toHaveProperty("token");
    expect(res.body).not.toHaveProperty("refreshToken");
  });

  it("POST /mfa/verify (mobile, no web header): body keeps the bundle", async () => {
    completeMfaLoginMock.mockResolvedValue(BUNDLE);
    const { res } = await invoke(getHandler(authRouter, "post", "/mfa/verify"), {
      body: { mfaToken: "opaque-challenge-value-123", code: "123456" },
    });
    expect(bodyMock).toHaveBeenCalledWith(expect.objectContaining({ headers: {} }), BUNDLE);
    expect(res.body).toBe(BUNDLE);
  });

  it("POST /oauth/exchange with a second-factor challenge sets NO cookies and returns the challenge", async () => {
    redeemExchangeMock.mockResolvedValue(CHALLENGE);
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/oauth/exchange"), { body: { code: "c" } });
    expect(nextErr).toBeUndefined();
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
    expect(res.body).toBe(CHALLENGE);
  });

  it("POST /mfa/verify forwards a service refusal and sets no cookie", async () => {
    const handler = getHandler(authRouter, "post", "/mfa/verify");
    const err = Object.assign(new Error("Invalid verification code"), { statusCode: 401 });
    completeMfaLoginMock.mockRejectedValue(err);
    const { nextErr } = await invoke(handler, { body: { mfaToken: "opaque-challenge-value-123", code: "000000" } });
    expect(nextErr).toBe(err);
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
  });

  it("request schemas: challenge 16-128 chars; code 6-8; recovery 10-14", async () => {
    const { mfaVerifySchema, mfaCodeSchema, mfaDisableSchema } = await import("../auth.router");
    expect(mfaVerifySchema.safeParse({ mfaToken: "short", code: "123456" }).success).toBe(false);
    expect(mfaVerifySchema.safeParse({ mfaToken: "x".repeat(32), code: "123456" }).success).toBe(true);
    expect(mfaVerifySchema.safeParse({ mfaToken: "x".repeat(32), recoveryCode: "ABCDE-FGHJK" }).success).toBe(true);
    expect(mfaVerifySchema.safeParse({ mfaToken: "x".repeat(200), code: "123456" }).success).toBe(false);
    expect(mfaCodeSchema.safeParse({ code: "12345" }).success).toBe(false);
    expect(mfaCodeSchema.safeParse({ code: "123 456" }).success).toBe(true);
    expect(mfaDisableSchema.safeParse({ recoveryCode: "AB" }).success).toBe(false);
    // "exactly one factor" is enforced by the service (401), not by the schema
    expect(mfaDisableSchema.safeParse({}).success).toBe(true);
  });

  it("every /mfa route exists with scope + limiter + handler layers", () => {
    const routes: Array<[string, string]> = [
      ["post", "/mfa/verify"], ["get", "/mfa"], ["post", "/mfa/enroll"],
      ["post", "/mfa/enroll/confirm"], ["post", "/mfa/disable"], ["post", "/mfa/recovery-codes"],
    ];
    for (const [method, path] of routes) {
      const layer = (authRouter as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods[method]);
      expect(layer, `${method} ${path}`).toBeTruthy();
      expect(layer.route.stack.length).toBeGreaterThanOrEqual(3);
    }
  });
});

describe("POST /register", () => {
  const handler = getHandler(authRouter, "post", "/register");

  it("sets auth cookies and returns 201 with the unchanged body", async () => {
    registerMock.mockResolvedValue(BUNDLE);
    const { res, nextErr } = await invoke(handler, {
      body: { email: "a@b.com", password: "Strong1Pass", name: "A", tenantName: "Acme" },
    });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(res.body).toBe(BUNDLE);
  });

  it("forwards a bounded canonical presentation choice without adding it to account input", async () => {
    registerMock.mockResolvedValue(BUNDLE);
    const body = { email: "a@b.com", password: "Strong1Pass", name: "A", tenantName: "Acme" };
    const { nextErr } = await invoke(handler, { body, headers: { "accept-language": "zh-Hant;q=1,pt-PT;q=0.9" } });
    expect(nextErr).toBeUndefined();
    expect(registerMock).toHaveBeenCalledWith(body, "pt-BR");
  });
});

describe("POST /oauth/exchange", () => {
  const handler = getHandler(authRouter, "post", "/oauth/exchange");

  it("sets auth cookies with the redeemed bundle (no-op when the flag is off) and keeps the body", async () => {
    redeemExchangeMock.mockResolvedValue(BUNDLE);
    const { res, nextErr } = await invoke(handler, { body: { code: "one-time-code" } });
    expect(nextErr).toBeUndefined();
    expect(redeemExchangeMock).toHaveBeenCalledWith("one-time-code");
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(res.body).toBe(BUNDLE);
  });

  it("does not set cookies when the code is invalid", async () => {
    redeemExchangeMock.mockRejectedValue(new Error("invalid"));
    const { nextErr } = await invoke(handler, { body: { code: "bad" } });
    expect(nextErr).toBeDefined();
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
  });
});

describe("web response bodies carry no tokens in cookie mode (BRA-018 v)", () => {
  const SAFE = { user: BUNDLE.user, tenant: BUNDLE.tenant };
  const cases: Array<[string, string, () => void, Record<string, unknown>]> = [
    ["/login", "login", () => loginMock.mockResolvedValue(BUNDLE), { email: "a@b.com", password: "x" }],
    ["/register", "register", () => registerMock.mockResolvedValue(BUNDLE), { email: "a@b.com", password: "Strong1Pass", name: "A", tenantName: "Acme" }],
    ["/refresh", "refresh", () => refreshTokensMock.mockResolvedValue(BUNDLE), { refreshToken: "r" }],
    ["/oauth/exchange", "exchange", () => redeemExchangeMock.mockResolvedValue(BUNDLE), { code: "c" }],
  ];
  for (const [path, label, arm, body] of cases) {
    it(`${label}: responds with the filtered body while cookies get the full bundle`, async () => {
      arm();
      bodyMock.mockReturnValue(SAFE);
      const { res, nextErr } = await invoke(getHandler(authRouter, "post", path), { body });
      expect(nextErr).toBeUndefined();
      expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
      expect(bodyMock).toHaveBeenCalledWith(expect.anything(), BUNDLE);
      expect(res.body).toBe(SAFE);
    });
  }
});

describe("transactional auth presentation metadata", () => {
  it("passes the requested reset language while retaining the enumeration-safe response", async () => {
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/forgot-password"), {
      body: { email: "unknown@example.invalid" }, headers: { "accept-language": "ar-SA" },
    });
    expect(nextErr).toBeUndefined();
    expect(passwordResetMock).toHaveBeenCalledWith("unknown@example.invalid", "ar");
    expect(res.body).toEqual({ message: "If that email exists, a reset link has been sent." });
  });
  it("binds resend identity to authenticated user rather than caller body or presentation locale", async () => {
    const { nextErr } = await invoke(getHandler(authRouter, "post", "/verify-email/resend"), {
      auth: { userId: "owner-A" }, body: { userId: "owner-B", locale: "ar" }, headers: { "accept-language": "tr" },
    });
    expect(nextErr).toBeUndefined();
    expect(resendVerifyMock).toHaveBeenCalledWith("owner-A", "tr");
  });
});

describe("POST /refresh", () => {
  const handler = getHandler(authRouter, "post", "/refresh");

  it("prefers the body token and never consults the cookie", async () => {
    refreshTokensMock.mockResolvedValue(BUNDLE);
    const { res, nextErr } = await invoke(handler, { body: { refreshToken: "body-refresh" } });
    expect(nextErr).toBeUndefined();
    expect(refreshTokensMock).toHaveBeenCalledWith("body-refresh");
    expect(getCookieRefreshTokenMock).not.toHaveBeenCalled();
    expect(setAuthCookiesMock).toHaveBeenCalledWith(res, BUNDLE);
    expect(res.body).toBe(BUNDLE);
  });

  it("falls back to the refresh cookie (CSRF ok) when the body omits the token", async () => {
    getCookieRefreshTokenMock.mockReturnValue("cookie-refresh");
    csrfOkMock.mockReturnValue(true);
    refreshTokensMock.mockResolvedValue(BUNDLE);
    const { res, nextErr } = await invoke(handler, {
      body: {},
      headers: { "x-requested-with": "XMLHttpRequest" },
    });
    expect(nextErr).toBeUndefined();
    expect(refreshTokensMock).toHaveBeenCalledWith("cookie-refresh");
    expect(res.body).toBe(BUNDLE);
  });

  it("403s a cookie-sourced refresh with no CSRF header, without refreshing", async () => {
    getCookieRefreshTokenMock.mockReturnValue("cookie-refresh");
    csrfOkMock.mockReturnValue(false);
    const { res, nextErr } = await invoke(handler, { body: {} });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: "Missing CSRF header for cookie-based auth" });
    expect(refreshTokensMock).not.toHaveBeenCalled();
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
  });

  it("preserves the strict-400 contract with neither body token nor cookie", async () => {
    getCookieRefreshTokenMock.mockReturnValue(null); // flag-off equivalent
    const { nextErr } = await invoke(handler, { body: {} });
    // zod .parse throws ZodError → forwarded to next() → 400 (unchanged).
    expect(nextErr).toBeDefined();
    expect(refreshTokensMock).not.toHaveBeenCalled();
  });
});

describe("POST /logout (auth-optional — audit #1)", () => {
  const handler = getHandler(authRouter, "post", "/logout");

  it("revokes by the Bearer access token's userId when it is valid", async () => {
    revokeAllMock.mockResolvedValue(undefined);
    jwtVerifyMock.mockReturnValue({ userId: "u1" });
    const { res, nextErr } = await invoke(handler, {
      headers: { authorization: "Bearer good-access" },
    });
    expect(nextErr).toBeUndefined();
    expect(revokeAllMock).toHaveBeenCalledWith("u1");
    expect(userIdFromRefreshMock).not.toHaveBeenCalled(); // access path won — no fallback
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
    expect(res.body).toEqual({ message: "Logged out successfully." });
  });

  it("THE #1 FIX: expired access token → falls back to the refresh token in the body", async () => {
    revokeAllMock.mockResolvedValue(undefined);
    jwtVerifyMock.mockImplementation(() => { throw new Error("jwt expired"); });
    userIdFromRefreshMock.mockReturnValue("u1");
    const { res, nextErr } = await invoke(handler, {
      headers: { authorization: "Bearer expired-access" },
      body: { refreshToken: "still-valid-refresh" },
    });
    expect(nextErr).toBeUndefined();
    expect(userIdFromRefreshMock).toHaveBeenCalledWith("still-valid-refresh");
    expect(revokeAllMock).toHaveBeenCalledWith("u1"); // revoked despite the dead access token
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res);
  });

  it("revokes from the refresh body even with NO access token at all", async () => {
    revokeAllMock.mockResolvedValue(undefined);
    userIdFromRefreshMock.mockReturnValue("u2");
    const { res, nextErr } = await invoke(handler, {
      body: { refreshToken: "r2" },
    });
    expect(nextErr).toBeUndefined();
    // No access proof exists; shared push cleanup still verifies the supplied refresh proof with the pinned algorithm.
    expect(jwtVerifyMock).toHaveBeenCalledExactlyOnceWith("r2", expect.any(String), { algorithms: ["HS256"] });
    expect(revokeAllMock).toHaveBeenCalledWith("u2");
  });

  it("is a safe 200 no-op with no credentials (never a token-validity oracle)", async () => {
    const { res, nextErr } = await invoke(handler, { body: {} });
    expect(nextErr).toBeUndefined();
    expect(revokeAllMock).not.toHaveBeenCalled();
    expect(clearAuthCookiesMock).toHaveBeenCalledWith(res); // cookies still cleared
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ message: "Logged out successfully." });
  });

  it("does NOT revoke a forged/invalid refresh token (userIdFromRefreshToken → null)", async () => {
    userIdFromRefreshMock.mockReturnValue(null); // signature check failed
    const { res, nextErr } = await invoke(handler, {
      body: { refreshToken: "forged" },
    });
    expect(nextErr).toBeUndefined();
    expect(revokeAllMock).not.toHaveBeenCalled();
    expect(res.body).toEqual({ message: "Logged out successfully." }); // identical response → no oracle
  });

  it("does NOT resolve a REFRESH token in the bearer slot via the access path — falls through to the body (typ guard, audit #1)", async () => {
    revokeAllMock.mockResolvedValue(undefined);
    jwtVerifyMock.mockReturnValue({ userId: "attacker-from-access", typ: "refresh" }); // refresh in bearer
    userIdFromRefreshMock.mockReturnValue("u9"); // the body token verifies to the real user
    const { nextErr } = await invoke(handler, {
      headers: { authorization: "Bearer a-refresh-token" },
      body: { refreshToken: "same-or-other-refresh" },
    });
    expect(nextErr).toBeUndefined();
    // access path rejected typ:refresh → body path owns the userId
    expect(userIdFromRefreshMock).toHaveBeenCalledWith("same-or-other-refresh");
    expect(revokeAllMock).toHaveBeenCalledWith("u9");
    expect(revokeAllMock).not.toHaveBeenCalledWith("attacker-from-access");
  });

  it("403s a cookie-sourced refresh logout with no CSRF header, without revoking", async () => {
    getCookieRefreshTokenMock.mockReturnValue("cookie-refresh");
    csrfOkMock.mockReturnValue(false);
    const { res, nextErr } = await invoke(handler, { body: {} });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(res.body).toEqual({ error: "Missing CSRF header for cookie-based auth" });
    expect(revokeAllMock).not.toHaveBeenCalled();
  });

  it("403s a cookie-ACCESS logout with no CSRF header (cookie-mode) — the web client MUST send x-requested-with (audit #3)", async () => {
    // Documents the latent web gap: under AUTH_COOKIE_MODE the browser auto-attaches
    // the access cookie; without the CSRF header the handler 403s BEFORE the
    // body-refresh fallback, so the web client must send x-requested-with or its
    // own logout silently fails to revoke. (Web apiFetch now sends that header.)
    getCookieAccessTokenMock.mockReturnValue("cookie-access-jwt");
    csrfOkMock.mockReturnValue(false);
    const { res, nextErr } = await invoke(handler, { body: { refreshToken: "r" } });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(403);
    expect(jwtVerifyMock).not.toHaveBeenCalled(); // 403 before verifying
    expect(revokeAllMock).not.toHaveBeenCalled();
  });
});
