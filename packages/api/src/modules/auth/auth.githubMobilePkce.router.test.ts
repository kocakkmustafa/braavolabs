/** Actual router layers for POST /github/mobile with a mocked service. No socket, database or provider request. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mobileSignIn = vi.hoisted(() => vi.fn());
const webCallback = vi.hoisted(() => vi.fn());
vi.mock("../../config/env", () => ({ env: { JWT_SECRET: "pkce-router-test-secret-at-least-32-characters", NODE_ENV: "test" } }));
vi.mock("../../lib/redis", () => ({ redis: {} }));
vi.mock("../../lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("./auth.service", () => ({
  revokeAllRefreshTokens: vi.fn(), sessionFromRefreshToken: vi.fn(),
  register: vi.fn(), login: vi.fn(), getGoogleAuthUrl: vi.fn(), googleCallback: vi.fn(),
  getGitHubAuthUrl: vi.fn(), githubCallback: webCallback, requestPasswordReset: vi.fn(),
  resetPassword: vi.fn(), refreshTokens: vi.fn(), stashOAuthExchange: vi.fn(), redeemOAuthExchange: vi.fn(),
  appleMobileSignIn: vi.fn(), googleMobileSignIn: vi.fn(), googleMobileCodeSignIn: vi.fn(),
  githubMobileSignIn: mobileSignIn, verifyEmail: vi.fn(), resendVerifyEmail: vi.fn(),
  getAppleWebAuthUrl: vi.fn(), appleWebCallback: vi.fn(),
}));

import { authRouter } from "./auth.router";
import { runWithoutTenant } from "../../lib/tenant-context";

const layers: Array<(req: any, res: any, next: (e?: unknown) => void) => unknown> =
  (authRouter as any).stack.find((l: any) => l.route?.path === "/github/mobile" && l.route.methods.post)
    .route.stack.map((l: any) => l.handle);
const VERIFIER = "a".repeat(43);

async function post(body: Record<string, unknown>) {
  const res: any = { statusCode: 200, body: undefined,
    status(c: number) { this.statusCode = c; return this; },
    json(v: unknown) { this.body = v; return this; } };
  const req: any = { method: "POST", headers: {}, body };
  let nextErr: unknown;
  // layers: systemScope, rate limit, validate, handler
  await runWithoutTenant("route:auth", async () => {
    for (const layer of layers) {
      let advanced = false;
      await layer(req, res, (e?: unknown) => { advanced = true; if (e) nextErr = e; });
      if (!advanced || nextErr) break;
    }
  });
  return { res, nextErr };
}

beforeEach(() => {
  vi.resetAllMocks();
  mobileSignIn.mockResolvedValue({ token: "t" });
});

describe("POST /github/mobile codeVerifier validation", () => {
  it("accepts an RFC 7636 verifier and forwards it to the service", async () => {
    const { res } = await post({ code: "c", redirectUri: "braavolabs://oauth/github/callback", codeVerifier: VERIFIER });
    expect(res.statusCode).toBe(200);
    expect(mobileSignIn).toHaveBeenCalledWith("c", "braavolabs://oauth/github/callback", VERIFIER);
  });

  it.each([
    ["too short", "a".repeat(42)],
    ["too long", "a".repeat(129)],
    ["illegal character", "a".repeat(42) + "+"],
    ["whitespace", "a".repeat(42) + " "],
  ])("rejects a %s verifier with 400", async (_n, codeVerifier) => {
    const { res } = await post({ code: "c", redirectUri: "braavolabs://oauth/github/callback", codeVerifier });
    expect(res.statusCode).toBe(400);
    expect(mobileSignIn).not.toHaveBeenCalled();
  });

  it("accepts the 128 character boundary and the full unreserved set", async () => {
    const codeVerifier = ("Aa0-._~".repeat(19)).slice(0, 128);
    const { res } = await post({ code: "c", redirectUri: "braavolabs://oauth/github/callback", codeVerifier });
    expect(res.statusCode).toBe(200);
  });
});
