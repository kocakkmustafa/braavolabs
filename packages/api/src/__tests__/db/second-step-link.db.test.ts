/**
 * GUV-01: a provider account that is new to a person with the second step is linked only by the code
 * (docs/sign-in-security.md). Every way in through a provider, with real sign-in, Redis and PostgreSQL; the providers are synthetic.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { newRecoveryCodes, newTotpKey, recoveryDigest, totpCode, totpStep } from "../../lib/totp";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

/** What the synthetic provider says of whoever comes in next. */
const { says } = vi.hoisted(() => ({ says: { sub: "", email: "", tenantId: "", picture: "https://img.example.invalid/new.png" } }));
const { claims } = vi.hoisted(() => ({ claims: () => ({
  sub: says.sub, email: says.email, email_verified: true, picture: says.picture, exp: Math.floor(Date.now() / 1000) + 600, nonce: "n".repeat(40),
}) }));
vi.mock("google-auth-library", () => ({ OAuth2Client: class {
  transporter = { interceptors: { request: { add: () => undefined } } };
  async getToken() { return { tokens: { id_token: "synthetic" } }; }
  async verifyIdToken() { return { getPayload: () => ({ ...claims(), hd: "example.invalid" }) }; }
} }));
vi.mock("jose", () => ({ createRemoteJWKSet: () => "synthetic", jwtVerify: async () => ({ payload: claims() }) }));
vi.mock("../../modules/sso/sso.service", async (original) => ({
  ...await original<object>(), consumeCallback: async () => ({ tenantId: says.tenantId, sub: says.sub, email: says.email, picture: says.picture }),
}));
vi.mock("../../modules/billing/entitlement-ledger.service", async (original) => ({ ...await original<object>(), getEffectivePlan: async () => "BUSINESS" }));

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
type Person = { id: string; tenantId: string; email: string };
type Field = "googleId" | "githubId" | "appleId" | "oidcSubject";
const WAYS: [string, Field][] = [
  ["Google web", "googleId"], ["Google phone", "googleId"], ["Google phone code", "googleId"], ["GitHub web", "githubId"],
  ["GitHub phone", "githubId"], ["Apple web", "appleId"], ["Apple phone", "appleId"], ["company", "oidcSubject"],
];

describe.skipIf(!hasTestDb || !redisUrl)("a new provider and the second step", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  let base = "";
  let stop = async () => {};

  async function person(guarded: boolean): Promise<Person & { appKey: string; paper: string }> {
    const { tenantId } = await seedTenant(db, "second-step-link");
    tenants.push(tenantId);
    const id = randomUUID();
    const email = `${id}@example.invalid`;
    await db.user.create({ data: { id, tenantId, role: "OWNER", email, emailVerifiedAt: new Date() } });
    const appKey = newTotpKey();
    const paper = newRecoveryCodes()[0]!;
    if (guarded) {
      const { sealAppKey } = await import("../../lib/second-step");
      await db.secondStep.create({ data: { userId: id, tenantId, confirmedAt: new Date(), secret: sealAppKey(appKey, { userId: id, tenantId }) } });
      await db.secondStepRecoveryCode.create({ data: { userId: id, tenantId, digest: recoveryDigest(id, paper)! } });
    }
    return { id, tenantId, email, appKey, paper };
  }
  const row = (p: Person) => db.user.findUniqueOrThrow({ where: { id: p.id } });
  const passed = async (p: Person) => (await db.activityLog.findMany({
    where: { tenantId: p.tenantId, action: "auth.second_step.passed" }, orderBy: { createdAt: "asc" },
  })).map((l) => l.details);

  async function post(path: string, body: object) {
    const res = await fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as any };
  }
  const step = (handle: string, code: string) => post("/auth/second-step", { handle, code });

  /** Comes in through a provider; the answer is the one the client reads. */
  async function comeIn(way: string, p: Person, sub: string) {
    Object.assign(says, { sub, email: p.email, tenantId: p.tenantId });
    if (way === "company") {
      const res = await fetch(`${base}/auth/sso/any/callback?code=c&state=s`, { redirect: "manual", headers: { cookie: "bv_sso_state=s" } });
      expect(res.status).toBe(302);
      return await post("/auth/oauth/exchange", { code: new URL(res.headers.get("location")!).searchParams.get("code") });
    }
    const s = await import("../../modules/auth/auth.service");
    const { closedAccountPass } = await import("../../lib/account-closure-pass");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const signed = `${randomUUID()}.b.c`;
    const nonce = "n".repeat(40);
    const calls: Record<string, () => Promise<any>> = {
      "Google web": () => s.googleCallback("c"),
      "Google phone": () => s.googleMobileSignIn(signed, nonce),
      "Google phone code": () => s.googleMobileCodeSignIn("c"),
      "GitHub web": () => s.githubCallback("c"),
      "GitHub phone": () => s.githubMobileSignIn("c", "braavolabs://oauth/github/callback", "v".repeat(43)),
      "Apple web": () => s.appleWebCallback(signed, null),
      "Apple phone": () => s.appleMobileSignIn(signed, null, nonce),
    };
    const code = await runWithoutTenant("test", async () => s.stashOAuthExchange(await calls[way]!().catch(closedAccountPass)));
    return await post("/auth/oauth/exchange", { code });
  }
  async function asked(way: string, p: Person, sub: string): Promise<string> {
    const r = await comeIn(way, p, sub);
    expect(r).toMatchObject({ status: 403, body: { code: "SECOND_STEP_REQUIRED" } });
    // The answer stays what clients know: the handle, and nothing about the link.
    expect(Object.keys(r.body.details)).toEqual(["secondStepHandle"]);
    return r.body.details.secondStepHandle;
  }

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    const { env } = await import("../../config/env");
    Object.assign(env, {
      GOOGLE_CLIENT_ID: "synthetic", GOOGLE_CLIENT_SECRET: randomUUID(), GOOGLE_REDIRECT_URI: "https://app.example.invalid/g",
      GITHUB_CLIENT_ID: "synthetic", GITHUB_CLIENT_SECRET: randomUUID(), GITHUB_REDIRECT_URI: "https://app.example.invalid/h",
      GITHUB_MOBILE_CLIENT_ID: "synthetic", GITHUB_MOBILE_CLIENT_SECRET: randomUUID(),
      APPLE_SIWA_BUNDLE_ID: "invalid.example", APPLE_WEB_SERVICE_ID: "invalid.example.web",
    });
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
      const at = String(url);
      if (at.startsWith(base)) return real(url, init);
      const answer = at.endsWith("/access_token") ? { access_token: "synthetic" }
        : at.endsWith("/user") ? { id: Number(says.sub), login: "x", name: null, email: null, avatar_url: says.picture }
          : at.endsWith("/user/emails") ? [{ email: says.email, primary: true, verified: true }] : null;
      if (!answer) throw new Error("no call leaves this test: " + at);
      return new Response(JSON.stringify(answer), { status: 200 });
    });
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { ssoAuthRouter } = await import("../../modules/sso/sso.router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const app = express();
    app.use(express.json());
    app.use("/auth/sso", ssoAuthRouter);
    app.use("/auth", authRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    };
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv("SECOND_STEP_SIGN_IN", "true");
    const { redis } = await import("../../lib/redis");
    // Only the per-address counters of these routes: other files count in the same Redis at the same time.
    // The exchange of a provider's code is counted with the refresh.
    const keys = (await Promise.all(["rl:auth:second-step*", "rl:refresh:*"].map((k) => redis.keys(k)))).flat();
    if (keys.length) await redis.del(...keys);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await stop();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });
  const subject = () => String(Math.floor(Math.random() * 1e12));

  it.each(WAYS)("%s: nothing of the person changes before the code, and the code links it", async (way, field) => {
    const p = await person(true);
    const before = await row(p);
    const sub = subject();
    const handle = await asked(way, p, sub);
    expect(await step(handle, "abcdefgh")).toMatchObject({ status: 400 });
    expect(await row(p)).toEqual(before);
    const r = await step(handle, totpCode(p.appKey, totpStep()));
    expect(r).toMatchObject({ status: 200, body: { user: { id: p.id }, tenant: { id: p.tenantId } } });
    expect(r.body.token).toBeTruthy();
    expect(await row(p)).toMatchObject({ [field]: sub });
    const linked = field === "oidcSubject" ? "company" : field.slice(0, -2);
    expect(await passed(p)).toEqual([{ by: "app", linked }]);
    // From now on it is known, and the step is asked as before.
    expect((await step(await asked(way, p, sub), p.paper)).status).toBe(200);
    expect(await passed(p)).toEqual([{ by: "app", linked }, { by: "recovery" }]);
  });

  it("a recovery code links it as well, and the picture comes with it", async () => {
    const p = await person(true);
    const sub = subject();
    expect((await step(await asked("Google phone", p, sub), p.paper)).status).toBe(200);
    expect(await row(p)).toMatchObject({ googleId: sub, avatarUrl: says.picture });
  });

  it("two sign-ins with the same new account: both can be finished", async () => {
    const p = await person(true);
    const sub = subject();
    const [one, two] = [await asked("Google phone", p, sub), await asked("Google web", p, sub)];
    expect((await step(one, totpCode(p.appKey, totpStep()))).status).toBe(200);
    expect((await step(two, p.paper)).status).toBe(200);
    expect((await row(p)).googleId).toBe(sub);
  });

  it.each(["another account of the provider is linked", "the provider account belongs to somebody else", "the address is another one"])(
    "%s by the time the code comes: no session, no link, and the code is not used up", async (what) => {
      const p = await person(true);
      const sub = subject();
      const handle = await asked("Google phone", p, sub);
      if (what.startsWith("another")) await db.user.update({ where: { id: p.id }, data: { googleId: "other-" + sub } });
      if (what.startsWith("the provider")) await db.user.update({ where: { id: (await person(false)).id }, data: { googleId: sub } });
      if (what.startsWith("the address")) await db.user.update({ where: { id: p.id }, data: { email: `new-${p.email}` } });
      expect(await step(handle, p.paper)).toMatchObject({ status: 400, body: { code: "SECOND_STEP_EXPIRED" } });
      expect((await row(p)).googleId).not.toBe(sub);
      expect(await db.secondStepRecoveryCode.count({ where: { userId: p.id, usedAt: null } })).toBe(1);
      expect(await passed(p)).toEqual([]);
    });

  it.each(["no second step", "the switch off"])("%s: linked at once, with a session, as before", async (what) => {
    const p = await person(what === "the switch off");
    if (what === "the switch off") vi.stubEnv("SECOND_STEP_SIGN_IN", "false");
    for (const [way, field] of WAYS.filter(([w]) => !w.includes("phone"))) {
      const sub = subject();
      expect(await comeIn(way, p, sub), way).toMatchObject({ status: 200, body: { user: { id: p.id } } });
      expect(await row(p), way).toMatchObject({ [field]: sub });
    }
  });
});
