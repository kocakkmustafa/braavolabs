/**
 * BRA-181 — router contract for the second step on social sign-in.
 *
 * auth.service, mfa.service and the database are mocked; handlers are taken
 * straight off the Router stack (same zero-network harness as
 * auth-cookie-router.test.ts). What is proven here:
 *  - a challenge result from any provider path never becomes a cookie and never
 *    carries a token: web callbacks stash it behind the exchange code and put
 *    ONLY that code in the redirect URL; mobile endpoints answer 200 with the
 *    challenge body; /oauth/exchange returns the stored body unchanged;
 *  - an account whose email nobody has verified cannot start or confirm a second
 *    factor (otherwise anyone could squat another person's address and block
 *    that person's provider sign-in).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

const svc = vi.hoisted(() => ({
  googleCallback: vi.fn(),
  githubCallback: vi.fn(),
  stashOAuthExchange: vi.fn(),
  redeemOAuthExchange: vi.fn(),
  appleMobileSignIn: vi.fn(),
  googleMobileSignIn: vi.fn(),
  googleMobileCodeSignIn: vi.fn(),
  githubMobileSignIn: vi.fn(),
}));
const mfaSvc = vi.hoisted(() => ({ beginEnrollment: vi.fn(), confirmEnrollment: vi.fn() }));
const dbMock = vi.hoisted(() => ({ userFindUnique: vi.fn() }));
const redisMock = vi.hoisted(() => ({ call: vi.fn() }));
const revokeAllMock = vi.hoisted(() => vi.fn());

vi.mock("../auth.service", () => ({
  ...svc,
  revokeAllRefreshTokens: (...a: unknown[]) => revokeAllMock(...a),
}));
vi.mock("../mfa.service", () => ({
  ...mfaSvc,
  completeMfaLogin: vi.fn(),
  disableMfa: vi.fn(),
  getMfaStatus: vi.fn(),
  regenerateRecoveryCodes: vi.fn(),
}));
vi.mock("../../../lib/redis", () => ({ redis: redisMock }));
vi.mock("../../../lib/db", () => ({
  prisma: { user: { findUnique: (...a: unknown[]) => dbMock.userFindUnique(...a) } },
}));
const setAuthCookiesMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/authCookies", () => ({
  setAuthCookies: (...a: unknown[]) => setAuthCookiesMock(...a),
  clearAuthCookies: vi.fn(),
  getCookieAccessToken: vi.fn(),
  getCookieRefreshToken: vi.fn(),
  csrfOkForCookieAuth: vi.fn(),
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
    redirectedTo: undefined as string | undefined,
    cookiesSet: [] as unknown[],
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    redirect(url: string) { this.redirectedTo = url; return this; },
    cookie(...a: unknown[]) { this.cookiesSet.push(a); return this; },
    clearCookie() { return this; },
  };
  return res;
}

async function invoke(handler: any, req: any) {
  const res = mockRes();
  let nextErr: any = undefined;
  await handler(
    { headers: {}, method: "POST", body: {}, query: {}, ip: "1.2.3.4", ...req },
    res,
    (err?: any) => { nextErr = err; },
  );
  return { res, nextErr };
}

const CHALLENGE = {
  mfaRequired: true,
  mfaToken: "opaque-challenge-value-123",
  methods: ["totp", "recovery_code"],
};

beforeEach(() => {
  vi.clearAllMocks();
  redisMock.call.mockResolvedValue("1");
});

describe("web callbacks with a challenge result", () => {
  for (const [provider, fn] of [["google", svc.googleCallback], ["github", svc.githubCallback]] as const) {
    it(`${provider}: stashes the challenge, redirects with the exchange code only, sets no cookie`, async () => {
      fn.mockResolvedValue(CHALLENGE);
      svc.stashOAuthExchange.mockResolvedValue("test-placeholder-exchange");
      const state = "state-1";
      const { res, nextErr } = await invoke(getHandler(authRouter, "get", `/${provider}/callback`), {
        method: "GET",
        query: { code: "provider-code", state },
        headers: { cookie: `bv_oauth_state_${provider}=${state}` },
      });
      expect(nextErr).toBeUndefined();
      expect(svc.stashOAuthExchange).toHaveBeenCalledWith(CHALLENGE);
      const url = new URL(res.redirectedTo!);
      expect([...url.searchParams.keys()]).toEqual(["code"]);
      expect(url.searchParams.get("code")).toBe("test-placeholder-exchange");
      expect(res.redirectedTo).not.toContain(CHALLENGE.mfaToken);
      expect(setAuthCookiesMock).not.toHaveBeenCalled();
    });
  }

  it("a refused new-provider link (403) never reaches the stash or the redirect", async () => {
    const refusal = Object.assign(new Error("Two-factor authentication is enabled"), { statusCode: 403 });
    svc.googleCallback.mockRejectedValue(refusal);
    const { res, nextErr } = await invoke(getHandler(authRouter, "get", "/google/callback"), {
      method: "GET",
      query: { code: "provider-code", state: "state-2" },
      headers: { cookie: "bv_oauth_state_google=state-2" },
    });
    expect(nextErr).toBe(refusal);
    expect(svc.stashOAuthExchange).not.toHaveBeenCalled();
    expect(res.redirectedTo).toBeUndefined();
  });
});

describe("POST /oauth/exchange", () => {
  it("returns a stored challenge unchanged and sets no cookie", async () => {
    svc.redeemOAuthExchange.mockResolvedValue(CHALLENGE);
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/oauth/exchange"), {
      body: { code: "test-placeholder-exchange" },
    });
    expect(nextErr).toBeUndefined();
    expect(res.body).toBe(CHALLENGE);
    expect(res.body).not.toHaveProperty("token");
    expect(setAuthCookiesMock).not.toHaveBeenCalled();
  });
});

describe("mobile endpoints with a challenge result", () => {
  const nonce = "n".repeat(40);
  const idToken = "t".repeat(40);
  const cases: Array<[string, any, any]> = [
    ["/apple/mobile", svc.appleMobileSignIn, { identityToken: idToken, nonce }],
    ["/google/mobile", svc.googleMobileSignIn, { idToken, nonce }],
    ["/google/mobile/code", svc.googleMobileCodeSignIn, { code: "c".repeat(24) }],
    ["/github/mobile", svc.githubMobileSignIn, { code: "gh-code", redirectUri: "app://cb" }],
  ];
  for (const [path, fn, body] of cases) {
    it(`${path}: 200 with the challenge body only, no cookie`, async () => {
      fn.mockResolvedValue(CHALLENGE);
      const { res, nextErr } = await invoke(getHandler(authRouter, "post", path), { body });
      expect(nextErr).toBeUndefined();
      expect(res.statusCode).toBe(200);
      expect(res.body).toBe(CHALLENGE);
      expect(res.body).not.toHaveProperty("token");
      expect(res.body).not.toHaveProperty("refreshToken");
      expect(setAuthCookiesMock).not.toHaveBeenCalled();
    });

    it(`${path}: forwards a refused new-provider link as the service error`, async () => {
      const refusal = Object.assign(new Error("Two-factor authentication is enabled"), { statusCode: 403 });
      fn.mockRejectedValue(refusal);
      const { res, nextErr } = await invoke(getHandler(authRouter, "post", path), { body });
      expect(nextErr).toBe(refusal);
      expect(res.body).toBeUndefined();
    });
  }
});

describe("second factor needs a verified email", () => {
  const baseUser = { id: "u1", tenantId: "t1", email: "a@b.com", passwordHash: null };
  const auth = { userId: "u1", tenantId: "t1" };

  it("POST /mfa/enroll refuses an unverified account (403 EMAIL_NOT_VERIFIED) before any secret is issued", async () => {
    dbMock.userFindUnique.mockResolvedValue({ ...baseUser, emailVerifiedAt: null });
    const { nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/enroll"), { auth, body: {} });
    expect(nextErr).toMatchObject({ statusCode: 403, code: "EMAIL_NOT_VERIFIED" });
    expect(mfaSvc.beginEnrollment).not.toHaveBeenCalled();
  });

  it("POST /mfa/enroll/confirm refuses an unverified account and signs nobody out", async () => {
    dbMock.userFindUnique.mockResolvedValue({ ...baseUser, emailVerifiedAt: null });
    const { nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/enroll/confirm"), {
      auth, body: { code: "123456" },
    });
    expect(nextErr).toMatchObject({ statusCode: 403, code: "EMAIL_NOT_VERIFIED" });
    expect(mfaSvc.confirmEnrollment).not.toHaveBeenCalled();
    expect(revokeAllMock).not.toHaveBeenCalled();
  });

  it("POST /mfa/enroll/confirm revokes every refresh session after a successful confirmation", async () => {
    dbMock.userFindUnique.mockResolvedValue({ ...baseUser, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") });
    mfaSvc.confirmEnrollment.mockResolvedValue({ recoveryCodes: ["AAAA-BBBB"] });
    revokeAllMock.mockResolvedValue(undefined);
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/enroll/confirm"), {
      auth, body: { code: "123456" },
    });
    expect(nextErr).toBeUndefined();
    expect(revokeAllMock).toHaveBeenCalledWith("u1");
    expect(res.body).toMatchObject({ recoveryCodes: ["AAAA-BBBB"], otherSessionsSignedOut: true });
  });

  it("POST /mfa/enroll/confirm with a wrong code (service throws) revokes nothing", async () => {
    dbMock.userFindUnique.mockResolvedValue({ ...baseUser, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") });
    mfaSvc.confirmEnrollment.mockRejectedValue(Object.assign(new Error("Invalid verification code"), { statusCode: 401 }));
    const { nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/enroll/confirm"), {
      auth, body: { code: "000000" },
    });
    expect(nextErr).toMatchObject({ statusCode: 401 });
    expect(revokeAllMock).not.toHaveBeenCalled();
  });

  it("POST /mfa/enroll proceeds for a verified account and hands the service only the identity fields", async () => {
    dbMock.userFindUnique.mockResolvedValue({ ...baseUser, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") });
    mfaSvc.beginEnrollment.mockResolvedValue({ secret: "s", otpauthUrl: "otpauth://x" });
    const { res, nextErr } = await invoke(getHandler(authRouter, "post", "/mfa/enroll"), {
      auth, body: { password: "x" },
    });
    expect(nextErr).toBeUndefined();
    expect(mfaSvc.beginEnrollment).toHaveBeenCalledWith(baseUser, "x");
    expect(res.body).toEqual({ secret: "s", otpauthUrl: "otpauth://x" });
  });
});
