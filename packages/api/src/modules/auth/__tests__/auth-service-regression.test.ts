import { randomUUID } from "node:crypto";
/** Real auth service + JWT/crypto; in-memory DB/Redis and provider/email adapters.
 * No live provider request, email delivery or production database is involved.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "node:crypto";
import jwt from "jsonwebtoken";

const envMock = vi.hoisted(() => ({
  JWT_SECRET: "service-test-secret-at-least-32-characters",
  JWT_EXPIRES_IN: "1h",
  JWT_REFRESH_EXPIRES_IN: "7d",
  GOOGLE_CLIENT_ID: "test-web-client",
  GOOGLE_CLIENT_SECRET: "synthetic-test-secret",
  GOOGLE_REDIRECT_URI: "https://example.invalid/auth/google/callback",
  GOOGLE_IOS_CLIENT_ID: "test-ios-client",
  APPLE_SIWA_BUNDLE_ID: "test.apple.mobile",
  APPLE_WEB_SERVICE_ID: "test.apple.web",
  GITHUB_CLIENT_ID: "test-github-web",
  GITHUB_CLIENT_SECRET: "synthetic-github-secret",
  GITHUB_REDIRECT_URI: "https://example.invalid/auth/github/callback",
  GITHUB_MOBILE_CLIENT_ID: "test-github-mobile",
  GITHUB_MOBILE_CLIENT_SECRET: "synthetic-github-mobile-secret",
}));
const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn(), findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn(), create: vi.fn() },
  tenant: { create: vi.fn() },
  activityLog: { create: vi.fn() },
  pushSession: { deleteMany: vi.fn() },
  device: { deleteMany: vi.fn() },
  $queryRaw: async () => [],
}));
const redisMock = vi.hoisted(() => ({
  get: vi.fn(), del: vi.fn(), set: vi.fn(), call: vi.fn(), scan: vi.fn(), pipeline: vi.fn(),
}));
const PKCE_VERIFIER = "v".repeat(43);
const hashMock = vi.hoisted(() => vi.fn());
const googleVerify = vi.hoisted(() => vi.fn());
const googleGetToken = vi.hoisted(() => vi.fn());
const googleConstructor = vi.hoisted(() => vi.fn());
const appleVerify = vi.hoisted(() => vi.fn());
const providerFetch = vi.hoisted(() => vi.fn());
vi.mock("../../../config/env", () => ({ env: envMock }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: (fn: (tx: typeof db) => unknown) => fn(db) }));
vi.mock("../../../lib/redis", () => ({ redis: redisMock }));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../integrations/email-templates", () => ({
  sendWelcomeEmail: vi.fn(), sendPasswordResetEmail: vi.fn(), sendVerifyEmail: vi.fn(),
}));
vi.mock("bcryptjs", () => ({ default: {
  hashSync: () => "dummy-test-hash",
} }));
vi.mock("../password-hash", () => ({
  hashPassword: (...args: unknown[]) => hashMock(...args),
  comparePassword: vi.fn(),
}));
vi.mock("google-auth-library", () => ({ OAuth2Client: class {
  transporter = { interceptors: { request: { add: () => undefined } } };
  constructor(...args: unknown[]) { googleConstructor(...args); }
  getToken(...args: unknown[]) { return googleGetToken(...args); }
  verifyIdToken(...args: unknown[]) { return googleVerify(...args); }
} }));
vi.mock("jose", () => ({
  createRemoteJWKSet: () => "synthetic-apple-jwks",
  jwtVerify: (...args: unknown[]) => appleVerify(...args),
}));

import {
  appleMobileSignIn, appleWebCallback, githubCallback, githubMobileSignIn,
  googleCallback, googleMobileSignIn, googleMobileCodeSignIn, refreshTokens, resetPassword, redeemOAuthExchange, register, requestPasswordReset, resendVerifyEmail,
} from "../auth.service";
import { sendWelcomeEmail, sendPasswordResetEmail, sendVerifyEmail } from "../../../integrations/email-templates";
import { accountMailReport, resetAccountMailForTests } from "../../../integrations/account-mail";
import { EmailSendError } from "../../../integrations/email-providers";

type UserRow = {
  id: string; tenantId: string; email: string; name: string;
  role: string; googleId: string | null; appleId: string | null; githubId: string | null;
  emailVerifiedAt: Date | null;
  avatarUrl: string | null; passwordHash: string;
  resetTokenHash: string | null; resetTokenExpiresAt: Date | null;
  tenant: { id: string; name: string; slug: string; plan: string };
};
const resetToken = "synthetic-reset-token";
const resetHash = crypto.createHash("sha256").update(resetToken).digest("hex");
let users: UserRow[];
let keys: Map<string, string>;

function makeUser(overrides: Partial<UserRow> = {}): UserRow {
  return {
    id: "user-a", tenantId: "tenant-a", email: "owner@gmail.com", name: "Owner",
    role: "OWNER", googleId: null, appleId: null, githubId: null,
    emailVerifiedAt: null, avatarUrl: null,
    passwordHash: "old-password-hash", resetTokenHash: resetHash,
    resetTokenExpiresAt: new Date(Date.now() + 60_000),
    tenant: { id: "tenant-a", name: "Tenant", slug: "tenant", plan: "INDIVIDUAL" },
    ...overrides,
  };
}

function matches(user: UserRow, where: Record<string, any>): boolean {
  if (where.OR && !where.OR.some((candidate: Record<string, any>) => matches(user, candidate))) return false;
  for (const [field, expected] of Object.entries(where)) {
    if (field === "OR") continue;
    const actual = (user as any)[field];
    if (expected && typeof expected === "object" && "gt" in expected) {
      if (!(actual instanceof Date) || actual <= expected.gt) return false;
    } else if (actual !== expected) return false;
  }
  return true;
}

function refreshTokenFor(user = users[0]) {
  const jti = "original-session";
  keys.set(`refresh:${user.id}:${jti}`, "1");
  return jwt.sign({ userId: user.id, tenantId: user.tenantId, role: "OWNER", typ: "refresh", jti },
    envMock.JWT_SECRET, { algorithm: "HS256", expiresIn: "7d" });
}

const mobileNonce = "a".repeat(64);
function googleProfile(profile: Record<string, unknown>) {
  googleVerify.mockResolvedValue({ getPayload: () => ({ nonce: mobileNonce, exp: Math.floor(Date.now()/1000)+3600, ...profile }) });
}

function appleProfile(profile: Record<string, unknown>) {
  appleVerify.mockResolvedValue({ payload: { nonce: mobileNonce, exp: Math.floor(Date.now()/1000)+3600, ...profile } });
}

function githubProfile(
  profile: Record<string, unknown>,
  emails: Array<{ email: string; primary: boolean; verified: boolean }> = [
    { email: "owner@gmail.com", primary: true, verified: true },
  ],
  emailsStatus = 200,
) {
  providerFetch.mockImplementation(async (url: string) => {
    const data = url === "https://github.com/login/oauth/access_token"
      ? { access_token: "synthetic-github-access-token" }
      : url === "https://api.github.com/user"
        ? { id: 101, login: "test-user", name: "Test User", email: "owner@gmail.com", avatar_url: null, ...profile }
        : url === "https://api.github.com/user/emails" ? emails : undefined;
    if (data === undefined) throw new Error(`Unexpected mocked provider URL: ${url}`);
    return new Response(JSON.stringify(data), { status: url.endsWith("/emails") ? emailsStatus : 200 });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", providerFetch);
  providerFetch.mockImplementation(async () => { throw new Error("Unexpected provider request in auth test"); });
  users = [makeUser()];
  keys = new Map();
  hashMock.mockImplementation(async (password: string) => `test-hash:${password}`);
  db.user.findFirst.mockImplementation(async ({ where }) => {
    const user = users.find((u) => matches(u, where));
    return user ? { ...user } : null;
  });
  db.user.findUnique.mockImplementation(async ({ where }) => {
    const user = users.find((u) => matches(u, where));
    return user ? { ...user } : null;
  });
  db.user.update.mockImplementation(async ({ where, data }) => {
    const user = users.find((u) => matches(u, where));
    if (!user) throw new Error("No matching test user");
    Object.assign(user, data);
    return { ...user };
  });
  db.user.updateMany.mockImplementation(async ({ where, data }) => {
    const selected = users.filter((u) => matches(u, where));
    selected.forEach((u) => Object.assign(u, data, data.tokenVersion?.increment
      ? { tokenVersion: (u.tokenVersion ?? 0) + data.tokenVersion.increment } : {}));
    return { count: selected.length };
  });
  db.user.create.mockImplementation(async ({ data }) => {
    const user = makeUser({ ...data, id: "new-user", tenant: {
      id: data.tenantId, name: "New Tenant", slug: "new-tenant", plan: "FREE",
    } });
    users.push(user);
    return { ...user };
  });
  db.tenant.create.mockResolvedValue({ id: "new-tenant", name: "New Tenant", slug: "new-tenant", plan: "FREE" });
  db.activityLog.create.mockResolvedValue({ id: "audit" });
  redisMock.get.mockImplementation(async (key: string) => keys.get(key) ?? null);
  redisMock.del.mockImplementation(async (key: string) => Number(keys.delete(key)));
  redisMock.set.mockImplementation(async (key: string, value: string) => { keys.set(key, value); return "OK"; });
  redisMock.call.mockImplementation(async (command: string, key: string) => {
    if (command === "SET") { if(keys.has(key)) return null; keys.set(key,"1"); return "OK"; }
    if (command !== "GETDEL") throw new Error("Only GETDEL is supported by the test Redis");
    const value = keys.get(key) ?? null;
    keys.delete(key);
    return value;
  });
  redisMock.scan.mockImplementation(async (_cursor, _match, pattern: string) => ["0", [...keys.keys()].filter((key) => key.startsWith(pattern.slice(0, -1)))]);
  redisMock.pipeline.mockImplementation(() => {
    const pending: string[] = [];
    const pipeline = {
      del(key: string) { pending.push(key); return pipeline; },
      async exec() { pending.forEach((key) => keys.delete(key)); return []; },
    };
    return pipeline;
  });
  googleGetToken.mockResolvedValue({ tokens: { id_token: "synthetic-google-token" } });
});

afterEach(() => { vi.unstubAllGlobals(); });

describe("sending the address check again", () => {
  const [EARLIER, NEWER] = [randomUUID(), randomUUID()];
  const earlier = () => Object.assign(users[0], { emailVerifyTokenHash: EARLIER, emailVerifyTokenExpiresAt: new Date(1) });

  it("replaces the link when the mail left", async () => {
    earlier();
    vi.mocked(sendVerifyEmail).mockResolvedValue(true);
    await resendVerifyEmail("user-a", "tr");
    expect(users[0]).toMatchObject({ emailVerifyTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(sendVerifyEmail).toHaveBeenCalledWith(expect.objectContaining({ to: "owner@gmail.com", locale: "tr" }));
  });

  const refused = () => Promise.reject(new EmailSendError("http_401", "x"));

  it.each([["was refused", refused], ["was only noted in the log", async () => false]])(
    "answers EMAIL_NOT_SENT and keeps the earlier link when the mail %s", async (_name, answer) => {
      earlier();
      vi.mocked(sendVerifyEmail).mockImplementation(answer);
      await expect(resendVerifyEmail("user-a")).rejects.toMatchObject({ statusCode: 503, code: "EMAIL_NOT_SENT" });
      expect(users[0]).toMatchObject({ emailVerifyTokenHash: EARLIER, emailVerifyTokenExpiresAt: new Date(1) });
    });

  it.each([["the answer came too late", new DOMException("late", "TimeoutError")], ["the provider named no message", new EmailSendError("no_confirmation", "x")], ["the provider broke", new EmailSendError("http_502", "x")]])(
    "lets the new link work when %s, because the mail may arrive", async (_name, err) => {
      earlier();
      vi.mocked(sendVerifyEmail).mockRejectedValue(err);
      await expect(resendVerifyEmail("user-a")).rejects.toMatchObject({ code: "EMAIL_NOT_SENT" });
      expect(users[0]).toMatchObject({ emailVerifyTokenHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
      expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: "user-a", tenantId: "tenant-a", emailVerifiedAt: null } }));
    });

  it("two requests at once that are both refused leave the earlier link", async () => {
    earlier();
    vi.mocked(sendVerifyEmail).mockImplementation(refused);
    await Promise.allSettled([resendVerifyEmail("user-a"), resendVerifyEmail("user-a")]);
    expect(users[0]).toMatchObject({ emailVerifyTokenHash: EARLIER });
  });

  it("a refused request leaves the link that another one has delivered meanwhile", async () => {
    earlier();
    vi.mocked(sendVerifyEmail).mockImplementation(async () => { Object.assign(users[0], { emailVerifyTokenHash: NEWER }); return refused(); });
    await expect(resendVerifyEmail("user-a")).rejects.toMatchObject({ code: "EMAIL_NOT_SENT" });
    expect(users[0]).toMatchObject({ emailVerifyTokenHash: NEWER });
  });

  it("sends nothing for a verified address", async () => {
    users[0].emailVerifiedAt = new Date();
    expect(await resendVerifyEmail("user-a")).toEqual({ alreadyVerified: true });
    expect(sendVerifyEmail).not.toHaveBeenCalled();
  });
});

describe("the mails of a sign-up", () => {
  const signUp = () => register({ email: "new@example.test", password: "NewPassword1", name: "Synthetic Person", tenantName: "Synthetic Ltd" } as never);
  const created = { id: "user-new", email: "new@example.test", name: null, role: "OWNER", tokenVersion: 0 };
  beforeEach(() => {
    resetAccountMailForTests();
    db.tenant.create.mockResolvedValue({ id: "tenant-new", name: "Synthetic Ltd", slug: "synthetic", plan: "FREE" });
    db.user.create.mockResolvedValue(created);
    vi.mocked(sendWelcomeEmail).mockResolvedValue(undefined);
  });

  it("a link that cannot be stored sends no mail, is counted, and does not stop the sign-up", async () => {
    db.user.update.mockRejectedValueOnce(new Error("database away"));
    expect((await signUp()).user.id).toBe("user-new");
    await vi.waitFor(() => expect(accountMailReport()).toMatchObject({ lastReason: "not_saved", counts: { verify: { failed: 1 } } }));
    expect(sendVerifyEmail).not.toHaveBeenCalled();
  });

  it("a refused mail does not stop the sign-up and is not counted a second time", async () => {
    db.user.update.mockResolvedValueOnce(created);
    vi.mocked(sendVerifyEmail).mockRejectedValue(new EmailSendError("http_401", "x")); // counted where it is sent
    expect((await signUp()).user.id).toBe("user-new");
    await vi.waitFor(() => expect(sendVerifyEmail).toHaveBeenCalledOnce());
    expect(accountMailReport().counts.verify.failed).toBe(0);
  });
});

describe("refresh token consumption", () => {
  it("allows exactly one of two concurrent redemptions of the same refresh JWT", async () => {
    const token = refreshTokenFor();
    const outcomes = await Promise.allSettled([refreshTokens(token), refreshTokens(token)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter((o) => o.status === "rejected")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ statusCode: 401 });
  });

  it("returns fresh DB role and tenant, then rejects sequential replay", async () => {
    const token = refreshTokenFor();
    users[0].role = "MEMBER";
    users[0].tenantId = "tenant-new";
    users[0].tenant.id = "tenant-new";
    const refreshed = await refreshTokens(token);
    expect(jwt.verify(refreshed.token, envMock.JWT_SECRET)).toMatchObject({ role: "MEMBER", tenantId: "tenant-new" });
    expect(refreshed.tenant.id).toBe("tenant-new");
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("fails closed when Redis is unavailable", async () => {
    const token = refreshTokenFor();
    redisMock.call.mockRejectedValueOnce(new Error("unavailable"));
    redisMock.get.mockRejectedValueOnce(new Error("unavailable"));
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 503 });
    expect(db.user.findUnique).not.toHaveBeenCalled();
  });

  it("does not fall back to non-atomic GET+DEL when GETDEL is unsupported", async () => {
    const token = refreshTokenFor();
    redisMock.call.mockRejectedValueOnce(new Error("unknown command GETDEL"));
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 503 });
    expect(redisMock.get).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it("fails closed if Redis cannot persist the replacement refresh session", async () => {
    const token = refreshTokenFor();
    redisMock.set.mockRejectedValueOnce(new Error("unavailable"));
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 503 });
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("rejects a deleted refresh owner without minting another session", async () => {
    const token = refreshTokenFor();
    users = [];
    await expect(refreshTokens(token)).rejects.toMatchObject({ statusCode: 401 });
    expect(redisMock.set).not.toHaveBeenCalled();
  });
});

/** One answer for unknown, ended, used and superseded links: it says nothing about an account. */
const DEAD_LINK = { statusCode: 400, code: "RESET_LINK_INVALID", message: "Invalid or expired reset token", details: undefined };

describe("password reset single-use boundary", () => {
  // ONY-15: a sealed relay session of a phone ends with the login it was opened in.
  describe("with sealed sessions on", () => {
    beforeEach(() => { vi.stubEnv("RELAY_SEALED_ENVELOPE", "true"); });
    afterEach(() => { vi.unstubAllEnvs(); });
    const mine = { where: { userId: "user-a", tenantId: "tenant-a" } };

    it("ends the person's logins before the new password counts, and once more after it", async () => {
      const at: string[] = [];
      db.pushSession.deleteMany.mockImplementation(async () => { at.push(users[0].passwordHash); return { count: 1 }; });
      await resetPassword(resetToken, "NewPassword1");
      expect(at).toEqual(["old-password-hash", "test-hash:NewPassword1"]);
      expect(db.pushSession.deleteMany.mock.calls).toEqual([[mine], [mine]]);
    });

    it("changes nothing and keeps the link when the logins cannot be ended", async () => {
      db.pushSession.deleteMany.mockRejectedValueOnce(new Error("unavailable"));
      await expect(resetPassword(resetToken, "NewPassword1")).rejects.toThrow("unavailable");
      expect(users[0].passwordHash).toBe("old-password-hash");
      db.pushSession.deleteMany.mockResolvedValue({ count: 0 });
      await resetPassword(resetToken, "NewPassword1");
      expect(users[0].passwordHash).toBe("test-hash:NewPassword1");
    });

    it("stays done when only the second look fails", async () => {
      db.pushSession.deleteMany.mockResolvedValueOnce({ count: 1 }).mockRejectedValueOnce(new Error("unavailable"));
      await resetPassword(resetToken, "NewPassword1");
      expect(users[0].passwordHash).toBe("test-hash:NewPassword1");
    });
  });

  it("leaves the logins alone while sealed sessions are off", async () => {
    await resetPassword(resetToken, "NewPassword1");
    expect(db.pushSession.deleteMany).not.toHaveBeenCalled();
  });

  it("allows exactly one concurrent reset and does not overwrite its winning password", async () => {
    const outcomes = await Promise.allSettled([
      resetPassword(resetToken, "FirstPassword1"),
      resetPassword(resetToken, "SecondPassword2"),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject(DEAD_LINK);
    expect(users[0].passwordHash).toBe("test-hash:FirstPassword1");
    expect(users[0].resetTokenHash).toBeNull();
    expect(db.activityLog.create).toHaveBeenCalledOnce();
  });

  it("rejects expiry during password hashing without changing the password", async () => {
    hashMock.mockImplementationOnce(async () => {
      users[0].resetTokenExpiresAt = new Date(0);
      return "late-password-hash";
    });
    await expect(resetPassword(resetToken, "NewPassword1")).rejects.toMatchObject(DEAD_LINK);
    expect(users[0].passwordHash).toBe("old-password-hash");
  });

  describe("with a sender that counts", () => {
    beforeEach(() => { vi.stubEnv("ACCOUNT_MAIL_PROVIDER", "google"); });
    afterEach(() => { vi.unstubAllEnvs(); });

    it.each([
      ["daily_cap", true], ["address_cap", true], ["cap_unknown", true], ["http_401", false], ["timeout", false],
    ])("a new link refused with %s: the earlier link stays valid = %s", async (reason, stays) => {
      const earlier = { hash: users[0].resetTokenHash, until: users[0].resetTokenExpiresAt };
      // As google-mail.ts does it: refused by the count before the link is saved, by Google after it.
      const send = vi.mocked(sendPasswordResetEmail).mockImplementation(async mail => {
        if (!stays) await mail.beforeSend?.();
        throw new EmailSendError(reason, "synthetic refusal");
      });
      await requestPasswordReset(users[0].email);
      await expect(send.mock.results[0]!.value).rejects.toThrow("synthetic refusal");
      expect(users[0].resetTokenHash === earlier.hash).toBe(stays);
      expect(users[0].resetTokenExpiresAt === earlier.until).toBe(stays);
    });

    it("of many requests in the same moment only the one with a mail changes the link", async () => {
      const links: string[] = [];
      const sends: Array<() => Promise<void>> = [];
      vi.mocked(sendPasswordResetEmail).mockImplementation(mail => new Promise((resolve, reject) => {
        const mine = sends.length;
        sends.push(async () => {
          if (mine !== 1) return reject(new EmailSendError("address_cap", "synthetic refusal"));
          await mail.beforeSend?.();
          links.push(new URL(mail.resetUrl).searchParams.get("token")!);
          resolve();
        });
      }));
      await Promise.all([1, 2, 3].map(() => requestPasswordReset(users[0].email)));
      for (const send of sends.reverse()) await send();
      await resetPassword(links[0]!, "NewPassword1");
      expect(users[0].passwordHash).toBe("test-hash:NewPassword1");
    });
  });

  it("without a sender that counts the link is saved before its mail goes out", async () => {
    const earlier = users[0].resetTokenHash;
    let atSend: string | null = earlier;
    vi.mocked(sendPasswordResetEmail).mockImplementation(async () => { atSend = users[0].resetTokenHash; });
    await requestPasswordReset(users[0].email);
    await vi.waitFor(() => expect(sendPasswordResetEmail).toHaveBeenCalledOnce());
    expect(atSend).not.toBe(earlier);
    expect(vi.mocked(sendPasswordResetEmail).mock.calls[0]![0]).not.toHaveProperty("beforeSend");
  });

  it("the answer waits neither for the link to be saved nor for the mail, so its time tells nothing", async () => {
    let saved!: () => void;
    db.user.update.mockImplementationOnce(() => new Promise<void>(resolve => { saved = resolve; }));
    vi.mocked(sendPasswordResetEmail).mockReturnValue(new Promise(() => undefined));
    await requestPasswordReset(users[0].email); // would hang here
    expect(sendPasswordResetEmail).not.toHaveBeenCalled();
    saved();
    await vi.waitFor(() => expect(sendPasswordResetEmail).toHaveBeenCalledOnce());
  });

  it("a link that cannot be saved answers as an unknown address does; no mail goes out and it is counted", async () => {
    resetAccountMailForTests();
    db.user.update.mockRejectedValueOnce(new Error("database away"));
    await expect(requestPasswordReset(users[0].email)).resolves.toBeUndefined();
    await expect(requestPasswordReset("unknown@example.test")).resolves.toBeUndefined();
    await vi.waitFor(() => expect(accountMailReport()).toMatchObject({ lastReason: "not_saved", counts: { reset: { failed: 1 } } }));
    expect(sendPasswordResetEmail).not.toHaveBeenCalled();
  });

  it("rejects a link superseded during hashing and preserves the newer token", async () => {
    hashMock.mockImplementationOnce(async () => {
      users[0].resetTokenHash = "new-reset-hash";
      return "stale-password-hash";
    });
    await expect(resetPassword(resetToken, "NewPassword1")).rejects.toMatchObject(DEAD_LINK);
    expect(users[0].resetTokenHash).toBe("new-reset-hash");
    expect(users[0].passwordHash).toBe("old-password-hash");
  });

  it("preserves a normal reset and rejects expired, invalid and replayed links", async () => {
    await expect(resetPassword("unknown-reset-token", "NewPassword1")).rejects.toMatchObject(DEAD_LINK);
    users[0].resetTokenExpiresAt = new Date(0);
    await expect(resetPassword(resetToken, "NewPassword1")).rejects.toMatchObject(DEAD_LINK);
    users[0].resetTokenExpiresAt = new Date(Date.now() + 60_000);
    await resetPassword(resetToken, "NewPassword1");
    expect(users[0].passwordHash).toBe("test-hash:NewPassword1");
    await expect(resetPassword(resetToken, "AnotherPassword2")).rejects.toMatchObject(DEAD_LINK);
  });
});

describe.each([
  ["web", () => googleCallback("synthetic-code")],
  ["mobile", () => googleMobileSignIn("header.google-payload.signature", mobileNonce)],
] as const)("Google %s identity ownership", (_surface, signIn) => {
  it("prefers the exact provider subject even when its email now matches another account", async () => {
    const own = makeUser({ id: "subject-owner", googleId: "google-own", email: "old@example.test" });
    users = [makeUser({ id: "email-victim" }), own];
    googleProfile({ sub: "google-own", email: "owner@gmail.com", email_verified: true });
    const result = await signIn();
    expect(result.user.id).toBe("subject-owner");
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("keeps an existing provider subject usable without relying on email ownership claims", async () => {
    users[0].googleId = "google-own";
    googleProfile({ sub: "google-own" });
    expect((await signIn()).user.id).toBe("user-a");
  });

  it("rejects an unverified email fallback without linking or issuing tokens", async () => {
    googleProfile({ sub: "google-new", email: "owner@gmail.com", email_verified: false });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("does not auto-link a verified third-party email whose current owner Google cannot vouch for", async () => {
    users[0].email = "owner@third-party.test";
    googleProfile({ sub: "google-new", email: users[0].email, email_verified: true });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("does not treat an existing account's earlier mailbox verification as a Google linking challenge", async () => {
    users[0].email = "owner@third-party.test";
    users[0].emailVerifiedAt = new Date();
    googleProfile({ sub: "google-new", email: users[0].email, email_verified: true });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("rejects a different existing Google subject even for the same verified Gmail email", async () => {
    users[0].googleId = "google-existing";
    googleProfile({ sub: "google-different", email: "owner@gmail.com", email_verified: true });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("links a verified Gmail account and canonicalizes its email", async () => {
    googleProfile({ sub: "google-new", email: "OWNER@GMAIL.COM", email_verified: true });
    const result = await signIn();
    expect(result.user.id).toBe("user-a");
    expect(users[0].googleId).toBe("google-new");
  });

  it("does not overwrite a Google subject linked after the email lookup", async () => {
    googleProfile({ sub: "google-new", email: "owner@gmail.com", email_verified: true });
    db.user.updateMany.mockImplementationOnce(async () => {
      users[0].googleId = "google-other";
      return { count: 0 };
    });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(users[0].googleId).toBe("google-other");
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("links a verified Workspace email only when its hosted domain matches", async () => {
    users[0].email = "owner@workspace.test";
    googleProfile({ sub: "google-new", email: users[0].email, email_verified: true, hd: "workspace.test" });
    expect((await signIn()).user.id).toBe("user-a");
    expect(users[0].googleId).toBe("google-new");
  });

  it("rejects an unrelated hosted-domain claim", async () => {
    users[0].email = "owner@third-party.test";
    googleProfile({ sub: "google-new", email: users[0].email, email_verified: true, hd: "different.test" });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
  });

  it("preserves new third-party Google signup without auto-verifying mailbox ownership", async () => {
    users = [];
    googleProfile({ sub: "google-new", email: "new@third-party.test", email_verified: true });
    const result = await signIn();
    expect(result.user.email).toBe("new@third-party.test");
    expect(users[0].googleId).toBe("google-new");
    expect(users[0].emailVerifiedAt).toBeNull();
  });

  it("rejects a new Google identity with an unverified mailbox", async () => {
    users = [];
    googleProfile({ sub: "google-new", email: "new@gmail.com", email_verified: false });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(db.user.create).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });
});

describe.each([
  { surface: "Apple web", provider: "apple", field: "appleId", subject: "apple-own",
    signIn: () => appleWebCallback("synthetic-apple-token", null),
    profile: (email?: string) => appleProfile({ sub: "apple-own", email, email_verified: true }) },
  { surface: "Apple mobile", provider: "apple", field: "appleId", subject: "apple-own",
    signIn: () => appleMobileSignIn("header.apple-payload.signature", null, mobileNonce),
    profile: (email?: string) => appleProfile({ sub: "apple-own", email, email_verified: true }) },
  { surface: "GitHub web", provider: "github", field: "githubId", subject: "101",
    signIn: () => githubCallback("synthetic-github-code"),
    profile: (email?: string) => githubProfile({ email: email ?? null }, email ? [{ email, primary: true, verified: true }] : [], 503) },
  { surface: "GitHub mobile", provider: "github", field: "githubId", subject: "101",
    signIn: () => githubMobileSignIn("synthetic-github-code", "braavolabs://oauth/github/callback", PKCE_VERIFIER),
    profile: (email?: string) => githubProfile({ email: email ?? null }, email ? [{ email, primary: true, verified: true }] : [], 503) },
])("$surface stable identity ownership", ({ provider, field, subject, signIn, profile }) => {
  it("selects the subject owner ahead of another account matching the token/profile email", async () => {
    users = [makeUser({ id: "email-victim" }), makeUser({
      id: "subject-owner", email: "old@example.test", [field]: subject,
    })];
    profile("owner@gmail.com");
    const result = await signIn();
    expect(result.user.id).toBe("subject-owner");
    expect(jwt.verify(result.token, envMock.JWT_SECRET)).toMatchObject({ userId: "subject-owner" });
    expect((users[0] as any)[field]).toBeNull();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
  });

  it("allows the exact subject without email evidence and does not verify a different mailbox", async () => {
    (users[0] as any)[field] = subject;
    profile();
    expect((await signIn()).user.id).toBe("user-a");
    expect(users[0].emailVerifiedAt).toBeNull();
    expect(providerFetch.mock.calls.filter(([url]) => url.endsWith("/emails"))).toHaveLength(0);
  });

  it("rejects a conflicting existing subject even with a verified matching email", async () => {
    (users[0] as any)[field] = `${provider}-different`;
    if (provider === "apple") appleProfile({ sub: subject, email: "owner@gmail.com", email_verified: true });
    else githubProfile({});
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect((users[0] as any)[field]).toBe(`${provider}-different`);
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
  });

  it("conditionally links a verified address with matching canonical email", async () => {
    if (provider === "apple") appleProfile({ sub: subject, email: "OWNER@GMAIL.COM", email_verified: true });
    else githubProfile({ email: "OWNER@GMAIL.COM" }, [{ email: "OWNER@GMAIL.COM", primary: true, verified: true }]);
    const result = await signIn();
    expect(result.user.id).toBe("user-a");
    expect((users[0] as any)[field]).toBe(subject);
    expect(users[0].emailVerifiedAt).toBeInstanceOf(Date);
    expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: "user-a", email: "owner@gmail.com", [field]: null, emailVerifiedAt: null },
    }));
  });

  it("rejects a link lost to a concurrent subject change without overwriting its winner", async () => {
    if (provider === "apple") appleProfile({ sub: subject, email: "owner@gmail.com", email_verified: true });
    else githubProfile({});
    const lookupWithRace = async ({ where }: { where: Record<string, unknown> }) => {
      const row = users.find((u) => matches(u, where));
      const snapshot = row ? { ...row } : null;
      if (snapshot && (where.email || where.OR)) (row as any)[field] = `${provider}-winner`;
      return snapshot;
    };
    db.user.findFirst.mockImplementation(lookupWithRace);
    db.user.findUnique.mockImplementation(lookupWithRace);
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect((users[0] as any)[field]).toBe(`${provider}-winner`);
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it("allows only one concurrent claim of an unlinked address", async () => {
    if (provider === "apple") appleProfile({ sub: subject, email: "owner@gmail.com", email_verified: true });
    else githubProfile({});
    const outcomes = await Promise.allSettled([signIn(), signIn()]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toMatchObject({ statusCode: 401 });
    expect((users[0] as any)[field]).toBe(subject);
    expect(redisMock.set).toHaveBeenCalledOnce();
  });
});

describe.each([
  ["web", () => appleWebCallback("synthetic-apple-token", null), envMock.APPLE_WEB_SERVICE_ID],
  ["mobile", () => appleMobileSignIn("header.apple-payload.signature", null, mobileNonce), envMock.APPLE_SIWA_BUNDLE_ID],
] as const)("Apple %s email proof", (_surface, signIn, audience) => {
  it.each([false, "false", undefined])("rejects unknown subjects with email_verified=%s", async (email_verified) => {
    appleProfile({ sub: "apple-new", email: "owner@gmail.com", email_verified });
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.updateMany).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it.each([true, "true"])("permits verified new identities with email_verified=%s", async (email_verified) => {
    users = [];
    appleProfile({ sub: "apple-new", email: "new@privaterelay.appleid.com", email_verified });
    const result = await signIn();
    expect(result.user.email).toBe("new@privaterelay.appleid.com");
    expect(users[0].appleId).toBe("apple-new");
    expect(users[0].emailVerifiedAt).toBeInstanceOf(Date);
    expect(appleVerify).toHaveBeenCalledWith(_surface === "mobile" ? "header.apple-payload.signature" : "synthetic-apple-token", "synthetic-apple-jwks", {
      issuer: "https://appleid.apple.com", audience,
    });
  });

  it("rejects verifier failure before account lookup or writes", async () => {
    appleVerify.mockRejectedValueOnce(new Error("wrong audience"));
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.user.findFirst).not.toHaveBeenCalled();
    expect(redisMock.set).not.toHaveBeenCalled();
  });
});

it("does not treat the unsigned Apple web user.email form field as verified identity", async () => {
  appleProfile({ sub: "apple-new", email_verified: true });
  await expect(appleWebCallback("synthetic-apple-token", JSON.stringify({
    email: "owner@gmail.com", name: { firstName: "Test", lastName: "User" },
  }))).rejects.toMatchObject({ statusCode: 401 });
  expect(users[0].appleId).toBeNull();
  expect(redisMock.set).not.toHaveBeenCalled();
});

describe.each([
  ["web", () => githubCallback("synthetic-github-code")],
  ["mobile", () => githubMobileSignIn("synthetic-github-code", "braavolabs://oauth/github/callback", PKCE_VERIFIER)],
] as const)("GitHub %s verified email proof", (_surface, signIn) => {
  it("requires verified /user/emails evidence even when the public profile includes an email", async () => {
    githubProfile({}, [{ email: "owner@gmail.com", primary: true, verified: false }]);
    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });
    expect(users[0].githubId).toBeNull();
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(providerFetch).toHaveBeenCalledWith("https://api.github.com/user/emails", expect.objectContaining({
      headers: expect.objectContaining({ Authorization: "Bearer synthetic-github-access-token" }),
    }));
  });

  it("uses the authenticated verified address ahead of an unproven public email", async () => {
    githubProfile({}, [{ email: "own@example.test", primary: true, verified: true }]);
    const result = await signIn();
    expect(result.user.email).toBe("own@example.test");
    expect(result.user.id).toBe("new-user");
    expect(users[0].githubId).toBeNull();
    expect(users[1].emailVerifiedAt).toBeInstanceOf(Date);
  });

  it("preserves a verified private secondary address when no verified primary is available", async () => {
    githubProfile({ email: null }, [
      { email: "unverified@example.test", primary: true, verified: false },
      { email: "owner@gmail.com", primary: false, verified: true },
    ]);
    expect((await signIn()).user.id).toBe("user-a");
    expect(users[0].githubId).toBe("101");
  });

  it("fails closed on unavailable email evidence instead of using the public profile", async () => {
    githubProfile({}, [], 503);
    await expect(signIn()).rejects.toMatchObject({ statusCode: 503 });
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(db.user.update).not.toHaveBeenCalled();
    expect(db.user.create).not.toHaveBeenCalled();
  });
});

 describe.each(["google", "apple"] as const)("mobile %s nonce and replay", (provider) => {
  const signIn = (nonce?: string) => provider === "google" ? googleMobileSignIn("header.signed-payload.signature", nonce) : appleMobileSignIn("header.signed-payload.signature", null, nonce);
  beforeEach(() => { users[0].googleId = "subject"; users[0].appleId = "subject"; googleProfile({sub:"subject"}); appleProfile({sub:"subject"}); });
  it("rejects missing nonce before account mutation", async () => { await expect(signIn()).rejects.toMatchObject({statusCode:401}); expect(db.user.create).not.toHaveBeenCalled(); expect(redisMock.call).not.toHaveBeenCalled(); expect(db.user.findFirst).not.toHaveBeenCalled(); });
  it("rejects mismatched nonce", async () => { await expect(signIn("b".repeat(64))).rejects.toMatchObject({statusCode:401}); expect(redisMock.call).not.toHaveBeenCalled(); expect(db.user.findFirst).not.toHaveBeenCalled(); });
  it("rejects signed token without nonce", async () => { googleProfile({sub:"subject",nonce:undefined}); appleProfile({sub:"subject",nonce:undefined}); await expect(signIn(mobileNonce)).rejects.toMatchObject({statusCode:401}); });
  it("rejects expired token", async () => { googleProfile({sub:"subject",exp:1}); appleProfile({sub:"subject",exp:1}); await expect(signIn(mobileNonce)).rejects.toMatchObject({statusCode:401}); });
  it("rejects missing or non-finite expiry", async () => { googleProfile({sub:"subject",exp:NaN}); appleProfile({sub:"subject",exp:undefined}); await expect(signIn(mobileNonce)).rejects.toMatchObject({statusCode:401}); expect(redisMock.call).not.toHaveBeenCalled(); });
  it("issues one session and refuses replay", async () => { await expect(signIn(mobileNonce)).resolves.toMatchObject({user:{id:"user-a"}}); await expect(signIn(mobileNonce)).rejects.toMatchObject({statusCode:401}); expect(redisMock.set).toHaveBeenCalledOnce(); });
  it("fails closed when replay store is unavailable", async () => { redisMock.call.mockRejectedValueOnce(new Error("offline")); await expect(signIn(mobileNonce)).rejects.toMatchObject({statusCode:503}); expect(redisMock.set).not.toHaveBeenCalled(); });
 });

it.skipIf(!process.env.LOCAL_REDIS_TEST_URL)("consumes concurrent verified mobile token atomically in private real Redis", async () => {
  const { default: Redis } = await import("ioredis");
  const client = new Redis(process.env.LOCAL_REDIS_TEST_URL!, {maxRetriesPerRequest:1});
  try {
    const actual = await vi.importActual<typeof import("jose")>("jose");
    const signingKey = new TextEncoder().encode("fixture-google-signing-key-32-characters");
    const issue = () => new actual.SignJWT({nonce:mobileNonce}).setProtectedHeader({alg:"HS256"}).setSubject("subject").setIssuer("https://accounts.google.com").setAudience(envMock.GOOGLE_CLIENT_ID).setJti(crypto.randomUUID()).setExpirationTime("1h").sign(signingKey);
    const token = await issue();
    users[0].googleId = "subject";
    googleVerify.mockImplementation(async ({idToken,audience}) => {
      const result=await actual.jwtVerify(idToken,signingKey,{issuer:"https://accounts.google.com",audience});
      return {getPayload:()=>result.payload};
    });
    redisMock.call.mockImplementation((...args: any[]) => (client.call as any)(...args));
    const results = await Promise.allSettled([googleMobileSignIn(token, mobileNonce), googleMobileSignIn(token+"=", mobileNonce)]);
    expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
    const failure = results.find(x => x.status === "rejected") as PromiseRejectedResult;
    expect(failure.reason).toMatchObject({statusCode:401});
    expect(redisMock.set).toHaveBeenCalledOnce();
    await expect(googleMobileSignIn(await issue(), mobileNonce)).resolves.toMatchObject({user:{id:"user-a"}});
  } finally { client.disconnect(); }
});

describe("native Google mobile authorization code exchange", () => {
 beforeEach(() => { users[0].googleId = "subject"; googleProfile({sub:"subject"}); });
 it("exchanges native code without browser redirect and pins web-client audience", async () => {
  await expect(googleMobileCodeSignIn("native-code")).resolves.toMatchObject({user:{id:"user-a"}});
  expect(googleGetToken).toHaveBeenCalledWith({code:"native-code",redirect_uri:""});
  expect(googleVerify).toHaveBeenCalledWith({idToken:"synthetic-google-token",audience:envMock.GOOGLE_CLIENT_ID});
 });
 it("requires server client configuration before exchange", async () => {
  const original=envMock.GOOGLE_CLIENT_SECRET; envMock.GOOGLE_CLIENT_SECRET="";
  try { await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:503}); expect(googleGetToken).not.toHaveBeenCalled(); }
  finally {envMock.GOOGLE_CLIENT_SECRET=original;}
 });
 it("refuses missing returned identity token", async () => {googleGetToken.mockResolvedValueOnce({tokens:{}});await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401});expect(db.user.findFirst).not.toHaveBeenCalled();});
 it("refuses invalid signature or audience without exposing provider details", async () => {googleVerify.mockRejectedValueOnce(new Error("synthetic-sensitive-token"));await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401,message:"Google mobile authorization code verification failed"});expect(db.user.findFirst).not.toHaveBeenCalled();});
 it("refuses missing subject", async () => {googleProfile({sub:undefined});await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401});expect(db.user.findFirst).not.toHaveBeenCalled();});
 it("propagates the provider's one-time code rejection on replay", async () => { googleGetToken.mockResolvedValueOnce({tokens:{id_token:"synthetic-google-token"}}).mockRejectedValueOnce(new Error("invalid_grant")); await expect(googleMobileCodeSignIn("native-code")).resolves.toMatchObject({user:{id:"user-a"}});await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401});expect(redisMock.set).toHaveBeenCalledOnce();});
 it("does not issue a session on exchange failure", async () => {googleGetToken.mockRejectedValueOnce(new Error("provider unavailable"));await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401});expect(redisMock.set).not.toHaveBeenCalled();});
 it("retains third-party mailbox collision protection", async () => {users[0].googleId=null;googleProfile({sub:"other",email:"owner@gmail.com",email_verified:false});await expect(googleMobileCodeSignIn("native-code")).rejects.toMatchObject({statusCode:401});expect(db.user.create).not.toHaveBeenCalled();});
});

it("uses one replay key for actual jose-verified signature padding aliases", async () => {
 const actual = await vi.importActual<typeof import("jose")>("jose");
 const key = new TextEncoder().encode("fixture-hmac-key-at-least-32-characters");
 const token = await new actual.SignJWT({nonce:mobileNonce}).setProtectedHeader({alg:"HS256"}).setSubject("subject").setIssuer("https://appleid.apple.com").setAudience(envMock.APPLE_SIWA_BUNDLE_ID).setExpirationTime("1h").sign(key);
 const alias = token+"=";
 await actual.jwtVerify(alias,key,{issuer:"https://appleid.apple.com",audience:envMock.APPLE_SIWA_BUNDLE_ID});
 appleVerify.mockImplementation(async (raw: string, _jwks:unknown, opts:any) => actual.jwtVerify(raw,key,opts));
 users[0].appleId="subject";
 await expect(appleMobileSignIn(token,null,mobileNonce)).resolves.toMatchObject({user:{id:"user-a"}});
 await expect(appleMobileSignIn(alias,null,mobileNonce)).rejects.toMatchObject({statusCode:401});
 expect(redisMock.set).toHaveBeenCalledOnce();
});
it("refuses malformed verified fixture tokens before consuming or account lookup", async () => {
 googleProfile({sub:"subject"});
 await expect(googleMobileSignIn("not-a-jws",mobileNonce)).rejects.toMatchObject({statusCode:401});
 expect(redisMock.call).not.toHaveBeenCalled();expect(db.user.findFirst).not.toHaveBeenCalled();
});

it("sends an explicit empty native redirect using actual installed Google library", async () => {
 users[0].googleId="subject";googleProfile({sub:"subject"});
 await googleMobileCodeSignIn("native-code");
 const options=googleConstructor.mock.calls[0][0];
 expect(options).toEqual({clientId:envMock.GOOGLE_CLIENT_ID,clientSecret:envMock.GOOGLE_CLIENT_SECRET,redirect_uris:[""]});
 const actual=await vi.importActual<typeof import("google-auth-library")>("google-auth-library");
 const client=new actual.OAuth2Client(options);
 const transport=vi.spyOn(client.transporter,"request").mockResolvedValue({data:{id_token:"fixture"},headers:new Headers()} as any);
 await client.getToken({code:"native-code",redirect_uri:""});
 const body=transport.mock.calls[0][0].data as URLSearchParams;
 expect(body.get("redirect_uri")).toBe("");expect(body.get("code")).toBe("native-code");
});


describe("OAuth exchange atomic consumption", () => {
  it("allows exactly one concurrent redemption", async () => {
    keys.set("oauth:exchange:synthetic-code", JSON.stringify({ token: "synthetic-bundle" }));
    const outcomes = await Promise.allSettled([
      redeemOAuthExchange("synthetic-code"), redeemOAuthExchange("synthetic-code"),
    ]);
    expect(outcomes.filter(o => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.filter(o => o.status === "rejected")).toHaveLength(1);
    expect(redisMock.get).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
  });

  it.each(["unknown command GETDEL", "connection lost"])("fails closed on %s without non-atomic fallback", async error => {
    keys.set("oauth:exchange:synthetic-code", JSON.stringify({ token: "synthetic-bundle" }));
    redisMock.call.mockRejectedValueOnce(new Error(error));
    await expect(redeemOAuthExchange("synthetic-code")).rejects.toMatchObject({ statusCode: 503 });
    expect(redisMock.get).not.toHaveBeenCalled();
    expect(redisMock.del).not.toHaveBeenCalled();
    expect(keys.has("oauth:exchange:synthetic-code")).toBe(true);
  });
});

describe.each([
  { surface: "Google web", signIn: () => googleCallback("synthetic-code"),
    profile: (email: string) => googleProfile({ sub: "google-new", email, email_verified: true }) },
  { surface: "Google mobile", signIn: () => googleMobileSignIn("header.google-payload.signature", mobileNonce),
    profile: (email: string) => googleProfile({ sub: "google-new", email, email_verified: true }) },
  { surface: "Apple web", signIn: () => appleWebCallback("synthetic-apple-token", null),
    profile: (email: string) => appleProfile({ sub: "apple-own", email, email_verified: true }) },
  { surface: "GitHub web", signIn: () => githubCallback("synthetic-github-code"),
    profile: (email: string) => githubProfile({ email }, [{ email, primary: true, verified: true }]) },
])("$surface linking to an account created with an unproven email", ({ signIn, profile }) => {
  it("raises the session number with the link, and the proven owner gets the new one", async () => {
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
    try {
      users = [makeUser({ passwordHash: "chosen-at-registration", tokenVersion: 4 } as never)];
      profile("owner@gmail.com");
      const result = await signIn();
      expect((users[0] as { tokenVersion?: number }).tokenVersion).toBe(5);
      expect(jwt.decode(result.token)).toMatchObject({ tv: 5 });
      expect(jwt.decode(result.refreshToken)).toMatchObject({ tv: 5 });
    } finally { vi.unstubAllEnvs(); }
  });

  it("drops the registration password and reset token and ends earlier sessions", async () => {
    const other = makeUser({ id: "bystander", email: "other@example.test" });
    users = [makeUser({ passwordHash: "chosen-at-registration" }), other];
    const earlierRefresh = refreshTokenFor(users[0]);
    profile("owner@gmail.com");

    const result = await signIn();

    expect(result.user.id).toBe("user-a");
    expect(users[0].passwordHash).toBeNull();
    expect(users[0].resetTokenHash).toBeNull();
    expect(users[0].resetTokenExpiresAt).toBeNull();
    expect(users[0].emailVerifiedAt).toBeInstanceOf(Date);
    expect(db.user.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ passwordHash: null, resetTokenHash: null, resetTokenExpiresAt: null }),
    }));
    // A session that existed before the link no longer refreshes...
    await expect(refreshTokens(earlierRefresh)).rejects.toMatchObject({ statusCode: 401 });
    // ...while the session issued for the proven owner does.
    await expect(refreshTokens(result.refreshToken)).resolves.toMatchObject({ user: { id: "user-a" } });
    // Other accounts are untouched.
    expect(users[1].passwordHash).toBe("old-password-hash");
    expect(users[1].resetTokenHash).toBe(resetHash);
  });

  it("removes push sessions and devices of the unproven account before and after the link", async () => {
    users = [makeUser({ passwordHash: "chosen-at-registration" })];
    profile("owner@gmail.com");

    await signIn();

    for (const del of [db.pushSession.deleteMany, db.device.deleteMany]) {
      expect(del).toHaveBeenCalledWith({ where: { userId: "user-a" } });
      expect(del.mock.calls.length).toBe(2);
    }
    // First purge happens before the link is written, the second after it.
    const link = db.user.updateMany.mock.invocationCallOrder[0]!;
    const sessionPurges = db.pushSession.deleteMany.mock.invocationCallOrder;
    expect(sessionPurges[0]!).toBeLessThan(link);
    expect(sessionPurges[1]!).toBeGreaterThan(link);
  });

  it("does not touch push state of an account whose email was already verified", async () => {
    users = [makeUser({ emailVerifiedAt: new Date() })];
    profile("owner@gmail.com");

    await signIn();

    expect(db.pushSession.deleteMany).not.toHaveBeenCalled();
    expect(db.device.deleteMany).not.toHaveBeenCalled();
  });

  it("does not link or take over when the email became verified between read and write", async () => {
    users = [makeUser({ passwordHash: "owner-password-hash" })];
    profile("owner@gmail.com");
    // The account gets verified (by its real owner) after it was read by the link flow.
    const realUpdateMany = db.user.updateMany.getMockImplementation()!;
    db.user.updateMany.mockImplementationOnce(async (args: any) => {
      users[0].emailVerifiedAt = new Date();
      return realUpdateMany(args);
    });

    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });

    expect(users[0].passwordHash).toBe("owner-password-hash");
    expect(users[0].googleId).toBeNull();
    expect((users[0] as any).appleId).toBeNull();
    expect((users[0] as any).githubId).toBeNull();
  });

  it("keeps the password and sessions of an account whose email was already verified", async () => {
    users = [makeUser({ passwordHash: "owner-password-hash", emailVerifiedAt: new Date() })];
    const earlierRefresh = refreshTokenFor(users[0]);
    profile("owner@gmail.com");

    const result = await signIn();

    expect(result.user.id).toBe("user-a");
    expect(users[0].passwordHash).toBe("owner-password-hash");
    expect(users[0].resetTokenHash).toBe(resetHash);
    await expect(refreshTokens(earlierRefresh)).resolves.toMatchObject({ user: { id: "user-a" } });
  });

  it("changes nothing when the link is refused", async () => {
    users = [makeUser({ passwordHash: "chosen-at-registration", googleId: "google-existing",
      appleId: "apple-existing", githubId: "999" })];
    const earlierRefresh = refreshTokenFor(users[0]);
    profile("owner@gmail.com");

    await expect(signIn()).rejects.toMatchObject({ statusCode: 401 });

    expect(users[0].passwordHash).toBe("chosen-at-registration");
    await expect(refreshTokens(earlierRefresh)).resolves.toMatchObject({ user: { id: "user-a" } });
  });
});

describe("GitHub mobile PKCE exchange", () => {
  const redirect = "braavolabs://oauth/github/callback";
  const tokenCall = () => providerFetch.mock.calls.find(([url]) => url === "https://github.com/login/oauth/access_token");

  it("forwards the verifier to GitHub as code_verifier", async () => {
    githubProfile({});
    await githubMobileSignIn("synthetic-github-code", redirect, PKCE_VERIFIER);
    const body = JSON.parse(tokenCall()![1].body);
    expect(body.code_verifier).toBe(PKCE_VERIFIER);
    expect(body.code).toBe("synthetic-github-code");
  });

  it.each([undefined, ""])("rejects a mobile exchange without a verifier (%j) before any provider request", async (v) => {
    githubProfile({});
    await expect(githubMobileSignIn("synthetic-github-code", redirect, v as any)).rejects.toMatchObject({
      statusCode: 400, code: "PKCE_REQUIRED",
    });
    expect(providerFetch).not.toHaveBeenCalled();
  });

  it("leaves the web exchange unchanged: no code_verifier is sent", async () => {
    githubProfile({});
    await githubCallback("synthetic-github-code");
    const body = JSON.parse(tokenCall()![1].body);
    expect(body).not.toHaveProperty("code_verifier");
  });
});
