/**
 * BRA-118 (M-22): TOTP second factor end to end at service level.
 * Real mfa/auth services, real TOTP + AES-GCM; in-memory DB and Redis.
 * No network, no provider, no production database.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";

const secrets = vi.hoisted(() => {
  process.env.ENCRYPTION_KEY = "e".repeat(48); // synthetic, low-entropy test value
  return { jwt: "mfa-test-jwt-secret-at-least-32-characters" };
});
const envMock = vi.hoisted(() => ({
  JWT_SECRET: "mfa-test-jwt-secret-at-least-32-characters",
  JWT_EXPIRES_IN: "1h",
  JWT_REFRESH_EXPIRES_IN: "7d",
  ENCRYPTION_KEY: "e".repeat(48),
}));

type Row = Record<string, any>;
const store = vi.hoisted(() => ({
  mfa: new Map<string, Row>(),
  codes: [] as Row[],
  users: new Map<string, Row>(),
  logs: [] as Row[],
  redis: new Map<string, string>(),
}));

function matches(row: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Row[]).some((w) => matches(row, w));
    if (v !== null && typeof v === "object" && "lt" in (v as Row)) return row[k] !== null && row[k] < (v as Row).lt;
    return row[k] === v;
  });
}

const db = vi.hoisted(() => {
  const fake: any = {
    userMfa: {
      findUnique: async ({ where }: Row) => {
        const r = store.mfa.get(where.userId);
        return r ? { ...r } : null;
      },
      create: async ({ data }: Row) => {
        if (store.mfa.has(data.userId)) throw new Error("P2002 unique constraint");
        store.mfa.set(data.userId, { ...data });
        return {};
      },
      updateMany: async ({ where, data }: Row) => {
        const r = [...store.mfa.values()].filter((x) => matches(x, where));
        r.forEach((x) => Object.assign(x, data));
        return { count: r.length };
      },
      deleteMany: async ({ where }: Row) => {
        let count = 0;
        for (const [k, v] of store.mfa) if (matches(v, where)) { store.mfa.delete(k); count++; }
        return { count };
      },
    },
    mfaRecoveryCode: {
      count: async ({ where }: Row) => store.codes.filter((c) => matches(c, where)).length,
      createMany: async ({ data }: Row) => { for (const d of data) store.codes.push({ usedAt: null, ...d }); return { count: data.length }; },
      deleteMany: async ({ where }: Row) => {
        const keep = store.codes.filter((c) => !matches(c, where));
        const count = store.codes.length - keep.length;
        store.codes.length = 0; store.codes.push(...keep);
        return { count };
      },
      updateMany: async ({ where, data }: Row) => {
        const r = store.codes.filter((c) => matches(c, where));
        r.forEach((c) => Object.assign(c, data));
        return { count: r.length };
      },
    },
    user: {
      findUnique: async ({ where }: Row) => store.users.get(where.id ?? where.email) ?? null,
    },
    activityLog: { create: async ({ data }: Row) => { store.logs.push(data); return {}; } },
    pushSession: { deleteMany: async () => ({ count: 0 }) },
  };
  return fake;
});
const redisMock = vi.hoisted(() => ({
  get: async (k: string) => store.redis.get(k) ?? null,
  set: async (k: string, v: string) => { store.redis.set(k, v); return "OK"; },
  del: async (k: string) => (store.redis.delete(k) ? 1 : 0),
  incr: async (k: string) => { const n = Number(store.redis.get(k) ?? 0) + 1; store.redis.set(k, String(n)); return n; },
  expire: async () => 1,
  call: async (cmd: string, k: string) => { if (cmd !== "GETDEL") throw new Error(cmd); const v = store.redis.get(k) ?? null; store.redis.delete(k); return v; },
}));
const comparePasswordMock = vi.hoisted(() => vi.fn());

vi.mock("../../../config/env", () => ({ env: envMock }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: (fn: (tx: any) => unknown) => fn(db) }));
vi.mock("../../../lib/redis", () => ({ redis: redisMock }));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../lib/pushOwnership", () => ({ createPushSession: async () => true, renewPushSession: async () => true }));
vi.mock("../../../integrations/email-templates", () => ({ sendWelcomeEmail: vi.fn(), sendPasswordResetEmail: vi.fn(), sendVerifyEmail: vi.fn() }));
vi.mock("bcryptjs", () => ({ default: { hashSync: () => "dummy", hash: vi.fn(), compare: vi.fn() } }));
vi.mock("../password-hash", () => ({ comparePassword: (...a: unknown[]) => comparePasswordMock(...a), hashPassword: vi.fn() }));
vi.mock("google-auth-library", () => ({ OAuth2Client: class {} }));
vi.mock("jose", () => ({ createRemoteJWKSet: () => "jwks", jwtVerify: vi.fn() }));

import { completeMfaLogin, issueSessionOrChallenge, login, redeemOAuthExchange, stashOAuthExchange } from "../auth.service";
import {
  beginEnrollment,
  confirmEnrollment,
  disableMfa,
  getMfaStatus,
  regenerateRecoveryCodes,
  requireSecondFactor,
  userHasMfa,
} from "../mfa.service";
import { base32Decode, totpAt } from "../../../lib/totp";
import { decryptForTenant } from "../../../lib/encryption";

const USER = { id: "u1", tenantId: "t1", email: "owner@example.test" };
const NOW = 1_800_000_000_000;

function addUser() {
  store.users.set(USER.id, {
    ...USER, name: "Owner", role: "OWNER", passwordHash: "hash",
    tenant: { id: "t1", name: "T", slug: "t", plan: "FREE" },
  });
  store.users.set(USER.email, store.users.get(USER.id)!);
}
const nextWindow = (n: number) => NOW + n * 30_000;

/** Enrol a user and return the plaintext secret + recovery codes. */
async function enrolled(): Promise<{ secret: string; recoveryCodes: string[] }> {
  vi.setSystemTime(NOW);
  const { secret } = await beginEnrollment(USER);
  const { recoveryCodes } = await confirmEnrollment(USER, totpAt(secret, NOW));
  return { secret, recoveryCodes };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  store.mfa.clear(); store.codes.length = 0; store.users.clear(); store.logs.length = 0; store.redis.clear();
  comparePasswordMock.mockReset().mockResolvedValue(true);
  addUser();
});

describe("enrolment", () => {
  it("a pending enrolment does not gate login and the secret is encrypted at rest", async () => {
    const { secret, otpauthUrl } = await beginEnrollment(USER);
    expect(otpauthUrl).toContain(`secret=${secret}`);
    expect(await userHasMfa(USER.id)).toBe(false);
    expect(await getMfaStatus(USER.id)).toEqual({ enabled: false, pendingEnrollment: true, recoveryCodesRemaining: 0 });
    const row = store.mfa.get(USER.id)!;
    expect(row.secretEnc).not.toContain(secret);
    expect(decryptForTenant(row.secretEnc, "t1", "t1|user_mfa|u1")).toBe(secret);
    // bound to (tenant,user): a different AAD cannot open it
    expect(() => decryptForTenant(row.secretEnc, "t1", "t1|user_mfa|other")).toThrow();
    // password login is exactly as before
    const result = await login({ email: USER.email, password: "x" }, "1.1.1.1");
    expect("token" in result).toBe(true);
  });

  it("confirm with a wrong code fails and counts; the right code enables and returns 10 recovery codes once", async () => {
    const { secret } = await beginEnrollment(USER);
    await expect(confirmEnrollment(USER, "000000")).rejects.toMatchObject({ statusCode: 401 });
    expect(await userHasMfa(USER.id)).toBe(false);
    const { recoveryCodes } = await confirmEnrollment(USER, totpAt(secret, NOW));
    expect(recoveryCodes).toHaveLength(10);
    expect(await userHasMfa(USER.id)).toBe(true);
    expect((await getMfaStatus(USER.id)).recoveryCodesRemaining).toBe(10);
    // only keyed hashes are stored
    const stored = JSON.stringify(store.codes);
    for (const c of recoveryCodes) expect(stored).not.toContain(c.replace("-", ""));
    expect(store.logs.map((l) => l.action)).toEqual(expect.arrayContaining(["auth.mfa_enroll_started", "auth.mfa_enabled"]));
  });

  it("enrolling again while enabled is refused (409) and does not replace the secret", async () => {
    const { secret } = await enrolled();
    const before = store.mfa.get(USER.id)!.secretEnc;
    await expect(beginEnrollment(USER)).rejects.toMatchObject({ statusCode: 409 });
    expect(store.mfa.get(USER.id)!.secretEnc).toBe(before);
    expect(secret).toBeTruthy();
  });

  it("a pending secret can be re-issued (user lost the QR) and the old one stops working", async () => {
    const first = await beginEnrollment(USER);
    const second = await beginEnrollment(USER);
    expect(second.secret).not.toBe(first.secret);
    await expect(confirmEnrollment(USER, totpAt(first.secret, NOW))).rejects.toMatchObject({ statusCode: 401 });
    await expect(confirmEnrollment(USER, totpAt(second.secret, NOW))).resolves.toBeTruthy();
  });
});

describe("password login with MFA enabled", () => {
  it("returns an opaque challenge and NO tokens, and the challenge is not usable as an access token", async () => {
    await enrolled();
    const result = await login({ email: USER.email, password: "x" }, "1.1.1.1");
    expect(result).toMatchObject({ mfaRequired: true, methods: ["totp", "recovery_code"] });
    if (!("mfaToken" in result)) throw new Error("expected challenge");
    expect(result).not.toHaveProperty("token");
    expect(result).not.toHaveProperty("refreshToken");
    // opaque value: not a JWT (the access-token middleware would accept any HS256 token without typ=refresh)
    expect(() => jwt.verify(result.mfaToken, secrets.jwt, { algorithms: ["HS256"] })).toThrow();
    expect(result.mfaToken.split(".").length).not.toBe(3);
  });

  it("a wrong password still returns 401 before any challenge is created", async () => {
    await enrolled();
    comparePasswordMock.mockResolvedValue(false);
    await expect(login({ email: USER.email, password: "bad" }, "1.1.1.1")).rejects.toMatchObject({ statusCode: 401 });
    expect([...store.redis.keys()].some((k) => k.startsWith("mfa:chal:"))).toBe(false);
  });

  it("the correct code completes the login and issues the token pair", async () => {
    const { secret } = await enrolled();
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    vi.setSystemTime(nextWindow(1));
    const done = await completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, nextWindow(1)) });
    expect(done.token).toBeTruthy();
    expect(done.refreshToken).toBeTruthy();
    expect(done.user).toMatchObject({ id: "u1", email: USER.email, role: "OWNER" });
    expect(store.logs.map((l) => l.action)).toContain("auth.login");
  });

  it("the challenge is single use: replaying it after success gives 401", async () => {
    const { secret } = await enrolled();
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    vi.setSystemTime(nextWindow(1));
    await completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, nextWindow(1)) });
    vi.setSystemTime(nextWindow(2));
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, nextWindow(2)) })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("a TOTP code cannot be used twice (replay), even inside its validity window", async () => {
    const { secret } = await enrolled(); // enrolment consumed step of NOW
    vi.setSystemTime(nextWindow(1));
    const code = totpAt(secret, nextWindow(1));
    const a = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await completeMfaLogin({ mfaToken: a.mfaToken, code });
    const b = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: b.mfaToken, code })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("the code that confirmed enrolment cannot be replayed to log in", async () => {
    const { secret } = await enrolled();
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, NOW) })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("a recovery code logs in once and is then dead; recovery use is audited", async () => {
    const { recoveryCodes } = await enrolled();
    const a = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    const done = await completeMfaLogin({ mfaToken: a.mfaToken, recoveryCode: recoveryCodes[0]!.toLowerCase() });
    expect(done.token).toBeTruthy();
    expect(store.logs.map((l) => l.action)).toContain("auth.login_recovery_code");
    expect((await getMfaStatus(USER.id)).recoveryCodesRemaining).toBe(9);
    const b = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: b.mfaToken, recoveryCode: recoveryCodes[0]! })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("two parallel redemptions of one recovery code: exactly one wins", async () => {
    const { recoveryCodes } = await enrolled();
    const a = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    const b = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    const results = await Promise.allSettled([
      completeMfaLogin({ mfaToken: a.mfaToken, recoveryCode: recoveryCodes[1]! }),
      completeMfaLogin({ mfaToken: b.mfaToken, recoveryCode: recoveryCodes[1]! }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  it("supplying both factors, or neither, is refused", async () => {
    const { secret, recoveryCodes } = await enrolled();
    vi.setSystemTime(nextWindow(1));
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, nextWindow(1)), recoveryCode: recoveryCodes[2]! })).rejects.toMatchObject({ statusCode: 401 });
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("five wrong codes lock the second factor and kill the challenge; even the right code then gets 429/401", async () => {
    const { secret } = await enrolled();
    vi.setSystemTime(nextWindow(1));
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    for (let i = 0; i < 5; i++) {
      await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: "000000" })).rejects.toMatchObject({ statusCode: 401 });
    }
    // challenge is gone
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: totpAt(secret, nextWindow(1)) })).rejects.toMatchObject({ statusCode: 401 });
    // a fresh password step is allowed, but the user's second factor is locked for 15 min
    const ch2 = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch2.mfaToken, code: totpAt(secret, nextWindow(1)) })).rejects.toMatchObject({ statusCode: 429 });
  });

  it("an unknown or malformed challenge is 401 without touching any user", async () => {
    await expect(completeMfaLogin({ mfaToken: "x".repeat(40), code: "123456" })).rejects.toMatchObject({ statusCode: 401 });
    await expect(completeMfaLogin({ mfaToken: "short", code: "123456" })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("Redis outage while creating the challenge fails closed (503), never a token", async () => {
    await enrolled();
    const set = redisMock.set;
    redisMock.set = async () => { throw new Error("down"); };
    try {
      await expect(login({ email: USER.email, password: "x" }, "1.1.1.1")).rejects.toMatchObject({ statusCode: 503 });
    } finally {
      redisMock.set = set;
    }
  });
});

describe("hardening from the independent review", () => {
  const USER_PW = { ...USER, passwordHash: "stored-hash" };

  it("an account with a password must re-enter it to start enrolment; a stolen access token alone cannot", async () => {
    comparePasswordMock.mockResolvedValue(false);
    await expect(beginEnrollment(USER_PW, "wrong")).rejects.toMatchObject({ statusCode: 401 });
    await expect(beginEnrollment(USER_PW)).rejects.toMatchObject({ statusCode: 401 });
    expect(store.mfa.size).toBe(0);
    comparePasswordMock.mockResolvedValue(true);
    await expect(beginEnrollment(USER_PW, "right")).resolves.toHaveProperty("secret");
    expect(store.mfa.size).toBe(1);
  });

  it("MFA password check goes through the worker pool helper", async () => {
    comparePasswordMock.mockResolvedValue(true);
    await expect(beginEnrollment(USER_PW, "right")).resolves.toHaveProperty("secret");
    expect(comparePasswordMock).toHaveBeenCalledWith("right", "stored-hash");
  });

  it("a worker pool failure during the MFA password check propagates and never passes", async () => {
    comparePasswordMock.mockRejectedValue(new Error("synthetic worker failure"));
    await expect(beginEnrollment(USER_PW, "right")).rejects.toThrow("synthetic worker failure");
    expect(store.mfa.size).toBe(0);
  });

  it("an OAuth-only account (no password) can enrol without one", async () => {
    await expect(beginEnrollment({ ...USER, passwordHash: null })).resolves.toHaveProperty("secret");
  });

  it("repeated wrong passwords on enrolment lock that path (429) and never touch the second-factor counter", async () => {
    comparePasswordMock.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) await expect(beginEnrollment(USER_PW, "wrong")).rejects.toMatchObject({ statusCode: 401 });
    comparePasswordMock.mockResolvedValue(true);
    await expect(beginEnrollment(USER_PW, "right")).rejects.toMatchObject({ statusCode: 429 });
    expect(store.redis.has("mfa:fail:u1")).toBe(false);
    expect(store.redis.has("mfa:lock:u1")).toBe(false);
  });

  it("a late enrol request cannot turn an already confirmed factor off or swap its secret", async () => {
    const { secret } = await enrolled();
    const snap = () => JSON.stringify(store.mfa.get(USER.id), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const before = snap();
    await expect(beginEnrollment(USER)).rejects.toMatchObject({ statusCode: 409 });
    expect(snap()).toBe(before);
    expect(await userHasMfa(USER.id)).toBe(true);
    expect(secret).toBeTruthy();
  });

  it("even if the confirm lands between the enrol request's read and write, the write is refused (409), nothing is replaced", async () => {
    const { secret } = await enrolled();
    const snap = () => JSON.stringify(store.mfa.get(USER.id), (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    const before = snap();
    const realFind = db.userMfa.findUnique;
    // the enrol request still sees the old "pending" state when it reads...
    db.userMfa.findUnique = async () => ({ enabledAt: null });
    try {
      await expect(beginEnrollment(USER)).rejects.toMatchObject({ statusCode: 409 });
    } finally {
      db.userMfa.findUnique = realFind;
    }
    expect(snap()).toBe(before); // ...but the guarded write found no pending row and the create hit the existing one
    expect(secret).toBeTruthy();
  });

  it("locking writes an audit entry (auth.mfa_locked) exactly when the 5th wrong code arrives", async () => {
    await enrolled();
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    for (let i = 0; i < 4; i++) await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: "000000" })).rejects.toBeTruthy();
    expect(store.logs.map((l) => l.action)).not.toContain("auth.mfa_locked");
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: "000000" })).rejects.toBeTruthy();
    expect(store.logs.map((l) => l.action)).toContain("auth.mfa_locked");
  });

  it("the failure counter is shared: wrong disable/regenerate/confirm codes count toward the same lock", async () => {
    const { secret } = await enrolled();
    await expect(disableMfa(USER, { code: "000000" })).rejects.toMatchObject({ statusCode: 401 });
    await expect(regenerateRecoveryCodes(USER, "000000")).rejects.toMatchObject({ statusCode: 401 });
    await expect(disableMfa(USER, { code: "000000" })).rejects.toMatchObject({ statusCode: 401 });
    await expect(regenerateRecoveryCodes(USER, "000000")).rejects.toMatchObject({ statusCode: 401 });
    await expect(disableMfa(USER, { code: "000000" })).rejects.toMatchObject({ statusCode: 401 });
    // locked now: even the right code is refused on every path, including the login step
    vi.setSystemTime(nextWindow(1));
    const good = totpAt(secret, nextWindow(1));
    await expect(regenerateRecoveryCodes(USER, good)).rejects.toMatchObject({ statusCode: 429 });
    await expect(disableMfa(USER, { code: good })).rejects.toMatchObject({ statusCode: 429 });
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, code: good })).rejects.toMatchObject({ statusCode: 429 });
    expect(await userHasMfa(USER.id)).toBe(true);
  });

  it("confirming enrolment: five wrong codes lock it as well", async () => {
    const { secret } = await beginEnrollment(USER);
    for (let i = 0; i < 5; i++) await expect(confirmEnrollment(USER, "000000")).rejects.toMatchObject({ statusCode: 401 });
    await expect(confirmEnrollment(USER, totpAt(secret, NOW))).rejects.toMatchObject({ statusCode: 429 });
    expect(await userHasMfa(USER.id)).toBe(false);
  });

  it("regenerate with a wrong code changes nothing", async () => {
    const { recoveryCodes } = await enrolled();
    await expect(regenerateRecoveryCodes(USER, "000000")).rejects.toMatchObject({ statusCode: 401 });
    expect((await getMfaStatus(USER.id)).recoveryCodesRemaining).toBe(10);
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, recoveryCode: recoveryCodes[0]! })).resolves.toBeTruthy();
  });

  it("a challenge presented with neither factor is 401 and counts as a failure", async () => {
    await enrolled();
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken })).rejects.toMatchObject({ statusCode: 401 });
    expect(store.redis.get("mfa:fail:u1")).toBe("1");
  });
});

describe("provider sign-in tail (BRA-181)", () => {
  const subject = () => ({ ...store.users.get(USER.id)! }) as any;

  it("without MFA the gate issues the usual session", async () => {
    const out: any = await issueSessionOrChallenge(subject());
    expect(out.token).toBeTruthy();
    expect(out.refreshToken).toBeTruthy();
    expect(out.user).toMatchObject({ id: "u1" });
  });

  it("with MFA the gate returns a challenge that /mfa/verify turns into the session (same code path as password login)", async () => {
    const { secret } = await enrolled();
    const out: any = await issueSessionOrChallenge(subject());
    expect(out).toMatchObject({ mfaRequired: true, methods: ["totp", "recovery_code"] });
    expect(out).not.toHaveProperty("token");
    expect(store.logs.map((l) => l.action)).toContain("auth.login_mfa_challenge");
    vi.setSystemTime(nextWindow(1));
    const done = await completeMfaLogin({ mfaToken: out.mfaToken, code: totpAt(secret, nextWindow(1)) });
    expect(done.token).toBeTruthy();
    // single use: the same challenge cannot be replayed
    vi.setSystemTime(nextWindow(2));
    await expect(completeMfaLogin({ mfaToken: out.mfaToken, code: totpAt(secret, nextWindow(2)) })).rejects.toMatchObject({ statusCode: 401 });
  });

  it("the web exchange code carries a challenge exactly once; the URL value is the exchange code, not the challenge", async () => {
    await enrolled();
    const out: any = await issueSessionOrChallenge(subject());
    const code = await stashOAuthExchange(out);
    expect(code).not.toContain(out.mfaToken);
    const redeemed: any = await redeemOAuthExchange(code);
    expect(redeemed).toEqual(out);
    await expect(redeemOAuthExchange(code)).rejects.toMatchObject({ statusCode: 401 });
  });

  it("a provider-issued challenge is subject to the same lock as every other second-factor check", async () => {
    const { secret } = await enrolled();
    const out: any = await issueSessionOrChallenge(subject());
    for (let i = 0; i < 5; i++) await expect(completeMfaLogin({ mfaToken: out.mfaToken, code: "000000" })).rejects.toBeTruthy();
    vi.setSystemTime(nextWindow(1));
    const again: any = await issueSessionOrChallenge(subject());
    await expect(completeMfaLogin({ mfaToken: again.mfaToken, code: totpAt(secret, nextWindow(1)) })).rejects.toMatchObject({ statusCode: 429 });
  });
});

describe("disable and recovery-code regeneration", () => {
  it("disable needs a valid code; a wrong code changes nothing", async () => {
    const { secret } = await enrolled();
    await expect(disableMfa(USER, { code: "000000" })).rejects.toMatchObject({ statusCode: 401 });
    expect(await userHasMfa(USER.id)).toBe(true);
    vi.setSystemTime(nextWindow(1));
    await disableMfa(USER, { code: totpAt(secret, nextWindow(1)) });
    expect(await userHasMfa(USER.id)).toBe(false);
    expect(store.codes).toHaveLength(0);
    // after disabling, login is the plain password login again
    const result = await login({ email: USER.email, password: "x" }, "1.1.1.1");
    expect("token" in result).toBe(true);
  });

  it("disable also accepts a recovery code (lost phone)", async () => {
    const { recoveryCodes } = await enrolled();
    await disableMfa(USER, { recoveryCode: recoveryCodes[3]! });
    expect(await userHasMfa(USER.id)).toBe(false);
  });

  it("disable when MFA is not enabled is 409", async () => {
    await expect(disableMfa(USER, { code: "123456" })).rejects.toMatchObject({ statusCode: 409 });
  });

  it("regenerating replaces all recovery codes; old ones stop working", async () => {
    const { secret, recoveryCodes } = await enrolled();
    vi.setSystemTime(nextWindow(1));
    const fresh = await regenerateRecoveryCodes(USER, totpAt(secret, nextWindow(1)));
    expect(fresh.recoveryCodes).toHaveLength(10);
    expect(fresh.recoveryCodes.some((c) => recoveryCodes.includes(c))).toBe(false);
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, recoveryCode: recoveryCodes[0]! })).rejects.toMatchObject({ statusCode: 401 });
    await expect(completeMfaLogin({ mfaToken: ch.mfaToken, recoveryCode: fresh.recoveryCodes[0]! })).resolves.toBeTruthy();
  });

  it("a user in another tenant cannot use this user's row (tenant mismatch → no factor)", async () => {
    const { secret } = await enrolled();
    vi.setSystemTime(nextWindow(1));
    await expect(disableMfa({ id: USER.id, tenantId: "other-tenant", email: USER.email }, { code: totpAt(secret, nextWindow(1)) }))
      .rejects.toMatchObject({ statusCode: 401 }); // row not usable under another tenant
    expect(await userHasMfa(USER.id)).toBe(true);
  });
});

describe("parallel wrong codes: the attempt is reserved before verification", () => {
  /** Counts how many attempts actually reach the verifier (it reads the MFA row first). */
  function countVerifierCalls() {
    const orig = db.userMfa.findUnique;
    let n = 0;
    db.userMfa.findUnique = async (a: Row) => { n++; return orig(a); };
    return { calls: () => n, restore: () => { db.userMfa.findUnique = orig; } };
  }
  const statuses = (rs: PromiseSettledResult<unknown>[]) =>
    rs.map((r) => (r.status === "rejected" ? (r.reason as { statusCode: number }).statusCode : 200));

  it("requireSecondFactor: 8 concurrent wrong codes reach the verifier at most 5 times, the rest get 429", async () => {
    await enrolled();
    vi.setSystemTime(nextWindow(1));
    const spy = countVerifierCalls();
    try {
      const rs = await Promise.allSettled(Array.from({ length: 8 }, () => requireSecondFactor(USER, { code: "000000" })));
      const st = statuses(rs);
      expect(spy.calls()).toBeLessThanOrEqual(5);
      expect(st.filter((c) => c === 401).length).toBeLessThanOrEqual(5);
      expect(st.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
      expect(store.redis.has("mfa:lock:u1")).toBe(true);
      expect(store.logs.filter((l) => l.action === "auth.mfa_locked")).toHaveLength(1);
    } finally { spy.restore(); }
  });

  it("completeMfaLogin: 8 concurrent wrong codes reach the verifier at most 5 times, the rest get 429 or an expired challenge", async () => {
    await enrolled();
    vi.setSystemTime(nextWindow(1));
    const ch = (await login({ email: USER.email, password: "x" }, "1.1.1.1")) as { mfaToken: string };
    const spy = countVerifierCalls();
    try {
      const rs = await Promise.allSettled(Array.from({ length: 8 }, () => completeMfaLogin({ mfaToken: ch.mfaToken, code: "000000" })));
      const st = statuses(rs);
      expect(spy.calls()).toBeLessThanOrEqual(5);
      expect(st.filter((c) => c === 401).length).toBeLessThanOrEqual(5);
      expect(st.filter((c) => c === 429).length).toBeGreaterThanOrEqual(3);
      expect(store.redis.has("mfa:lock:u1")).toBe(true);
    } finally { spy.restore(); }
  });
});

describe("TOTP replay guard under parallel requests", () => {
  it("the same valid code sent twice at once succeeds exactly once; the other gets 401", async () => {
    const { secret } = await enrolled();
    vi.setSystemTime(nextWindow(1));
    const code = totpAt(secret, nextWindow(1));
    const rs = await Promise.allSettled([requireSecondFactor(USER, { code }), requireSecondFactor(USER, { code })]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = rs.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({ statusCode: 401 });
  });
});
