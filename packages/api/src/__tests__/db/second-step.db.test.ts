/**
 * GUV-01 over HTTP with real sign-in, Redis and PostgreSQL (docs/sign-in-security.md).
 * Run it as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { totpCode, totpStep } from "../../lib/totp";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

const { mail } = vi.hoisted(() => ({ mail: vi.fn(async (_mail: { to: string; what: string; locale?: string }) => undefined) }));
vi.mock("../../integrations/email-templates", async (original) => ({ ...await original<object>(), sendSecondStepEmail: mail }));

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
const PASSWORD = randomUUID();

type Person = { id: string; tenantId: string; email: string };
type Session = { token: string; refreshToken: string };
/** A person with the second step on: the key in the app and the codes on paper. */
type Guarded = { person: Person; session: Session; appKey: string; paper: string[] };

describe.skipIf(!hasTestDb || !redisUrl)("the second step of a sign-in over HTTP", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  const signing = randomUUID();
  let base = "";
  let stop = async () => {};
  let hash = "";
  let admin: Person;

  async function person(data: Record<string, unknown> = {}): Promise<Person> {
    const { tenantId } = await seedTenant(db, "second-step");
    tenants.push(tenantId);
    const id = randomUUID();
    const email = `${id}@example.invalid`;
    await db.user.create({ data: { id, tenantId, role: "OWNER", email, passwordHash: hash, emailVerifiedAt: new Date(), ...data } });
    return { id, tenantId, email };
  }
  async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...headers, ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  }
  const signIn = (p: Person, password = PASSWORD) => call("POST", "/auth/login", undefined, { email: p.email, password });
  const me = async (s: Session) => (await call("GET", "/me", s.token)).status;
  const claims = (token: string) => jwt.decode(token) as Record<string, unknown>;
  const step = (handle: string, code: string) => call("POST", "/auth/second-step", undefined, { handle, code });
  const own = (s: Session, what: string, body: object = {}) => call("POST", `/auth/second-step/${what}`, s.token, body);
  const now = (appKey: string, offset = 0) => totpCode(appKey, totpStep() + offset);
  /** The app shows a new code every 30 seconds; the tests do not wait for it. */
  const later = (p: Person) => db.secondStep.update({ where: { userId: p.id }, data: { lastStep: totpStep() - 3 } });
  const wrongCode = (appKey: string) => {
    const near = [-2, -1, 0, 1, 2].map((d) => now(appKey, d));
    return ["000000", "111111", "222222", "333333", "444444", "555555"].find((c) => !near.includes(c))!;
  };

  async function guarded(p?: Person): Promise<Guarded> {
    const who = p ?? await person();
    const first = await signIn(who);
    expect(first.status).toBe(200);
    const setup = await own(first.body, "setup", { password: PASSWORD });
    expect(setup.status).toBe(200);
    const done = await own(first.body, "confirm", { code: now(setup.body.key) });
    expect(done.status).toBe(200);
    await later(who);
    return { person: who, session: first.body, appKey: setup.body.key, paper: done.body.recoveryCodes };
  }
  async function handleOf(p: Person): Promise<string> {
    const r = await signIn(p);
    expect(r).toMatchObject({ status: 403, body: { code: "SECOND_STEP_REQUIRED" } });
    return r.body.details.secondStepHandle;
  }

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", signing);
    vi.stubEnv("SECOND_STEP_SIGN_IN", "true");
    hash = await bcrypt.hash(PASSWORD, 4);
    admin = await person();
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", admin.email);
    const { authMiddleware } = await import("../../middleware/auth");
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { secondStepOpsRouter } = await import("../../modules/ops/second-step.router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const app = express();
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/ops/second-step", secondStepOpsRouter);
    app.get("/me", authMiddleware, (req, res) => { res.json(req.auth); });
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
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
    const { redis } = await import("../../lib/redis");
    // Only the per-address counters of these routes: other files count in the same Redis at the same time.
    const keys = (await Promise.all(["rl:auth:login:*", "rl:refresh:*", "rl:auth:logout:*", "rl:auth:reset:*", "rl:auth:second-step*"].map((k) => redis.keys(k)))).flat();
    if (keys.length) await redis.del(...keys);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await stop();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("the password alone gives no session, and the code from the app gives the ordinary answer", async () => {
    const g = await guarded();
    const refused = await signIn(g.person);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("SECOND_STEP_REQUIRED");
    expect(JSON.stringify(refused.body)).not.toMatch(/eyJ/);
    const r = await step(refused.body.details.secondStepHandle, now(g.appKey));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ user: { id: g.person.id, email: g.person.email }, tenant: { id: g.person.tenantId } });
    expect(await me(r.body)).toBe(200);
    expect((await call("POST", "/auth/refresh", undefined, { refreshToken: r.body.refreshToken })).status).toBe(200);
    expect(await db.activityLog.count({ where: { tenantId: g.person.tenantId, action: "auth.second_step.passed" } })).toBe(1);
  });

  it("refuses a wrong code, and codes of an older and of a later time window", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    for (const code of [wrongCode(g.appKey), now(g.appKey, -3), now(g.appKey, 4)]) {
      expect(await step(handle, code)).toMatchObject({ status: 400, body: { code: "SECOND_STEP_WRONG" } });
    }
    expect((await step(handle, now(g.appKey))).status).toBe(200);
  });

  it("refuses a code that was used, also when two sign-ins send it at once", async () => {
    const g = await guarded();
    const code = now(g.appKey);
    const [one, two] = [await handleOf(g.person), await handleOf(g.person)];
    const both = await Promise.all([step(one, code), step(two, code)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await step(await handleOf(g.person), code)).status).toBe(400);
  });

  it("a handle works once, also when it is sent twice at once with two good codes", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    const both = await Promise.all([step(handle, now(g.appKey)), step(handle, g.paper[0]!)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await step(handle, g.paper[1]!)).toMatchObject({ status: 400, body: { code: "SECOND_STEP_EXPIRED" } });
  });

  it("stops after five tries for a handle and five for an account, and a recovery code still opens", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    for (let i = 0; i < 5; i++) expect((await step(handle, wrongCode(g.appKey))).status).toBe(400);
    expect((await step(handle, now(g.appKey))).status).toBe(400);
    const next = await handleOf(g.person);
    expect(await step(next, now(g.appKey))).toMatchObject({ status: 429, body: { code: "SECOND_STEP_TOO_MANY" } });
    expect((await step(next, g.paper[0]!)).status).toBe(200);
  });

  it("a new password gives the tries back to its owner", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    for (let i = 0; i < 5; i++) await step(handle, wrongCode(g.appKey));
    const password = `A1${randomUUID()}`;
    await db.user.update({ where: { id: g.person.id }, data: { passwordHash: await bcrypt.hash(password, 4) } });
    const again = (await signIn(g.person, password)).body.details.secondStepHandle;
    expect((await step(again, now(g.appKey))).status).toBe(200);
  });

  it("new passwords do not give new tries for ever: the person has a count of the day of its own", async () => {
    const g = await guarded();
    const { redis } = await import("../../lib/redis");
    const count = `second-step:tries:person:${createHash("sha256").update(JSON.stringify([g.person.id])).digest("hex")}`;
    let password = PASSWORD;
    const renewed = async () => {
      password = `A1${randomUUID()}`;
      await db.user.update({ where: { id: g.person.id }, data: { passwordHash: await bcrypt.hash(password, 4) } });
    };
    const half = async () => (await signIn(g.person, password)).body.details.secondStepHandle as string;
    expect(await redis.get(count)).toBeNull();
    for (let round = 0; round < 2; round++) {
      const handle = await half();
      for (let i = 0; i < 3; i++) expect((await step(handle, wrongCode(g.appKey))).status).toBe(400);
      await renewed();
    }
    expect(await redis.get(count)).toBe("6");
    // A right code was no guess: it gives back its own try and no other.
    expect((await step(await half(), now(g.appKey))).status).toBe(200);
    expect(await redis.get(count)).toBe("6");
    await later(g.person);
    await redis.set(count, 60, "KEEPTTL");
    await renewed();
    const last = await half();
    expect(await step(last, now(g.appKey))).toMatchObject({ status: 429, body: { code: "SECOND_STEP_TOO_MANY" } });
    expect((await step(last, g.paper[0]!)).status).toBe(200);
    expect(await redis.ttl(count)).toBeGreaterThan(0);
  });

  it("right codes do not use up the tries of the day", async () => {
    const g = await guarded();
    const { redis } = await import("../../lib/redis");
    for (let i = 0; i < 3; i++) {
      expect((await step(await handleOf(g.person), now(g.appKey))).status).toBe(200);
      await later(g.person);
    }
    const hashNow = (await db.user.findUniqueOrThrow({ where: { id: g.person.id } })).passwordHash;
    const day = createHash("sha256").update(JSON.stringify([g.person.id, hashNow])).digest("hex");
    expect(await redis.get(`second-step:tries:86400:${day}`)).toBe("0");
  });

  it("a right password ends the count of wrong ones, also when the code is asked next", async () => {
    const g = await guarded();
    for (const wrong of [4, 1]) {
      for (let i = 0; i < wrong; i++) expect((await signIn(g.person, randomUUID())).status).toBe(401);
      await handleOf(g.person);
    }
  });

  it("the mailbox hears of on and off in the language of the request, not of a refused try", async () => {
    mail.mockClear();
    const p = await person();
    const s = (await signIn(p)).body as Session;
    const german = { "Accept-Language": "de" };
    const { key } = (await own(s, "setup", { password: PASSWORD })).body;
    await own(s, "confirm", { code: wrongCode(key) });
    expect(mail).not.toHaveBeenCalled();
    const done = await call("POST", "/auth/second-step/confirm", s.token, { code: now(key) }, german);
    expect(done.status).toBe(200);
    expect(mail.mock.calls).toEqual([[{ to: p.email, what: "on", locale: "de" }]]);
    await own(s, "off", { code: wrongCode(key) });
    expect(mail).toHaveBeenCalledTimes(1);
    // A mail that is refused changes nothing.
    mail.mockRejectedValueOnce(new Error("refused"));
    expect((await call("POST", "/auth/second-step/off", s.token, { code: done.body.recoveryCodes[0] }, german)).status).toBe(200);
    expect(mail.mock.calls[1]).toEqual([{ to: p.email, what: "off", locale: "de" }]);
  });

  it("lost device: a recovery code opens once, in any spelling, and is never stored as it is", async () => {
    const g = await guarded();
    expect(g.paper).toHaveLength(10);
    const paper = g.paper[0]!;
    expect((await step(await handleOf(g.person), ` ${paper.toLowerCase().replaceAll("-", " ")} `)).status).toBe(200);
    expect(await step(await handleOf(g.person), paper)).toMatchObject({ status: 400, body: { code: "SECOND_STEP_WRONG" } });
    const stored = await db.secondStep.findUniqueOrThrow({ where: { userId: g.person.id }, include: { recoveryCodes: true } });
    const text = JSON.stringify(stored);
    expect(text).not.toContain(g.appKey);
    for (const code of g.paper) expect(text).not.toContain(code.replaceAll("-", ""));
    expect(stored.recoveryCodes.filter((c) => c.usedAt)).toHaveLength(1);
  });

  it("a recovery code sent twice at the same moment opens once", async () => {
    const g = await guarded();
    const [one, two] = [await handleOf(g.person), await handleOf(g.person)];
    const { redis } = await import("../../lib/redis");
    // Both have looked at the code and found it unused before either of them uses it up.
    const real = redis.call.bind(redis) as (...args: unknown[]) => Promise<unknown>;
    let arrived = 0;
    let open = () => {};
    const together = new Promise<void>((resolve) => { open = resolve; });
    const meet = vi.spyOn(redis, "call").mockImplementation((async (...args: unknown[]) => {
      if (args[0] === "GETDEL") {
        if (++arrived === 2) open();
        await together;
      }
      return await real(...args);
    }) as never);
    try {
      const both = await Promise.all([step(one, g.paper[0]!), step(two, g.paper[0]!)]);
      expect(arrived).toBe(2);
      expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(both.find((r) => r.status === 400)!.body).not.toHaveProperty("token");
    } finally { meet.mockRestore(); }
    expect(await db.secondStepRecoveryCode.count({ where: { userId: g.person.id, usedAt: { not: null } } })).toBe(1);
    expect(await db.activityLog.count({ where: { tenantId: g.person.tenantId, action: "auth.second_step.passed" } })).toBe(1);
  });

  it("the person's export says that it is on and since when, and nothing that opens it", async () => {
    const { buildPersonalExport } = await import("../../modules/user/personal-export");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const exported = (p: Person) => runWithTenant(p.tenantId, () => buildPersonalExport(p.id, p.tenantId));
    const g = await guarded();
    const stored = await db.secondStep.findUniqueOrThrow({ where: { userId: g.person.id }, include: { recoveryCodes: true } });
    for (const on of ["true", "false"]) {
      vi.stubEnv("SECOND_STEP_SIGN_IN", on);
      const own = await exported(g.person);
      expect(own.profile.secondStep).toEqual({ on: true, since: stored.confirmedAt });
      const text = JSON.stringify(own);
      for (const secret of [g.appKey, stored.secret, ...stored.recoveryCodes.map((c) => c.digest), ...g.paper]) expect(text).not.toContain(secret);
    }
    vi.stubEnv("SECOND_STEP_SIGN_IN", "true");
    // Not on yet: a set-up without its first code is no second step.
    const half = await person();
    expect((await own((await signIn(half)).body, "setup", { password: PASSWORD })).status).toBe(200);
    expect((await exported(half)).profile).not.toHaveProperty("secondStep");
  });

  it("the codes of one account do not open another, in the same workspace or not", async () => {
    const [a, b] = [await guarded(), await guarded()];
    const mate = await person();
    await db.user.update({ where: { id: mate.id }, data: { tenantId: a.person.tenantId } });
    const c = await guarded({ ...mate, tenantId: a.person.tenantId });
    const handle = await handleOf(a.person);
    for (const code of [now(b.appKey), b.paper[0]!, now(c.appKey), c.paper[0]!]) expect((await step(handle, code)).status).toBe(400);
    expect((await step(handle, a.paper[0]!)).body.user.id).toBe(a.person.id);
  });

  it("a handle is no session, no exchange code and no refresh token", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    expect((await call("GET", "/me", handle)).status).toBe(401);
    expect((await call("POST", "/auth/refresh", undefined, { refreshToken: handle })).status).toBe(401);
    expect((await call("POST", "/auth/oauth/exchange", undefined, { code: handle })).status).toBe(401);
    expect((await call("POST", "/auth/second-step/off", handle, { code: g.paper[0] })).status).toBe(401);
    const { redis } = await import("../../lib/redis");
    expect((await redis.keys(`*${handle}*`))).toEqual([]);
  });

  it("a reset, a sign-out everywhere and a changed second step make a half-finished sign-in void", async () => {
    const g = await guarded();
    const beforeReset = await handleOf(g.person);
    const link = randomUUID();
    await db.user.update({ where: { id: g.person.id }, data: {
      resetTokenHash: createHash("sha256").update(link).digest("hex"), resetTokenExpiresAt: new Date(Date.now() + 60_000),
    } });
    const password = `A1${randomUUID()}`;
    expect((await call("POST", "/auth/reset-password", undefined, { token: link, password })).status).toBe(200);
    expect(await step(beforeReset, now(g.appKey))).toMatchObject({ status: 400, body: { code: "SECOND_STEP_EXPIRED" } });
    // The reset did not switch it off either.
    const half = (await signIn(g.person, password)).body.details.secondStepHandle;
    const inside = await step((await signIn(g.person, password)).body.details.secondStepHandle, g.paper[0]!);
    expect(inside.status).toBe(200);
    expect((await call("POST", "/auth/sign-out-everywhere", inside.body.token, {})).status).toBe(200);
    expect((await step(half, g.paper[1]!)).body.code).toBe("SECOND_STEP_EXPIRED");
    const old = (await signIn(g.person, password)).body.details.secondStepHandle;
    await db.secondStep.update({ where: { userId: g.person.id }, data: { confirmedAt: new Date() } });
    expect((await step(old, g.paper[2]!)).body.code).toBe("SECOND_STEP_EXPIRED");
  });

  it("the web sign-in through a provider carries the question behind its one-time code", async () => {
    const g = await guarded();
    const { issueTokenPair, stashOAuthExchange } = await import("../../modules/auth/auth.service");
    const { closedAccountPass } = await import("../../lib/account-closure-pass");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const code = await runWithoutTenant("test", async () => stashOAuthExchange(
      await (issueTokenPair({ userId: g.person.id, tenantId: g.person.tenantId, role: "OWNER", tokenVersion: 0 }) as Promise<any>).catch(closedAccountPass)));
    const r = await call("POST", "/auth/oauth/exchange", undefined, { code });
    expect(r).toMatchObject({ status: 403, body: { code: "SECOND_STEP_REQUIRED" } });
    expect((await step(r.body.details.secondStepHandle, now(g.appKey))).status).toBe(200);
  });

  it("a closed account is told so only after the step, and gets no session", async () => {
    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    try {
      const g = await guarded();
      const { closeAccount } = await import("../../modules/user/account-closure");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(g.person.tenantId, () =>
        closeAccount({ userId: g.person.id, tenantId: g.person.tenantId }, { reference: "SUP-1", adminId: randomUUID() }));
      const r = await step(await handleOf(g.person), now(g.appKey));
      expect(r).toMatchObject({ status: 403, body: { code: "ACCOUNT_CLOSED" } });
      expect(typeof r.body.details.closedAccountToken).toBe("string");
    } finally { vi.stubEnv("ACCOUNT_CLOSURE", "false"); }
  });

  it("switching on needs the password, a verified address and a first code; until then nothing is asked", async () => {
    const p = await person();
    const s = (await signIn(p)).body;
    expect((await own(s, "setup")).status).toBe(403);
    expect(await own(s, "setup", { password: randomUUID() })).toMatchObject({ status: 403, body: { code: "SECOND_STEP_PROOF" } });
    const first = await own(s, "setup", { password: PASSWORD });
    expect(first.body.link).toContain(`secret=${first.body.key}`);
    expect((await own(s, "confirm", { code: wrongCode(first.body.key) })).body.code).toBe("SECOND_STEP_WRONG");
    expect((await signIn(p)).status).toBe(200);
    // Asked again before the first code: the new key counts, the old one does not.
    const second = await own(s, "setup", { password: PASSWORD });
    expect((await own(s, "confirm", { code: now(first.body.key) })).status).toBe(400);
    expect((await own(s, "confirm", { code: now(second.body.key) })).status).toBe(200);
    expect((await signIn(p)).status).toBe(403);
    expect(await own(s, "setup", { password: PASSWORD })).toMatchObject({ status: 409, body: { code: "SECOND_STEP_ON" } });
    expect((await own(s, "confirm", { code: now(second.body.key, 1) })).status).toBe(409);
    expect(await own((await signIn(await person({ emailVerifiedAt: null }))).body, "setup", { password: PASSWORD }))
      .toMatchObject({ status: 409, body: { code: "VERIFY_EMAIL_FIRST" } });
    // A company vouches for an address, not for the mailbox: its owner may come later with a provider.
    expect(await own((await signIn(await person({ emailVerifiedAt: null, oidcSubject: randomUUID() }))).body, "setup", { password: PASSWORD }))
      .toMatchObject({ status: 409, body: { code: "VERIFY_EMAIL_FIRST" } });
  });

  it("the code that switched it on opens no sign-in, and an old set-up is refused", async () => {
    const p = await person();
    const s = (await signIn(p)).body;
    const code = await own(s, "setup", { password: PASSWORD }).then(async (r) => {
      const c = now(r.body.key);
      expect((await own(s, "confirm", { code: c })).status).toBe(200);
      return c;
    });
    expect((await step(await handleOf(p), code)).status).toBe(400);
    const q = await person();
    const t = (await signIn(q)).body;
    const { key } = (await own(t, "setup", { password: PASSWORD })).body;
    await db.secondStep.update({ where: { userId: q.id }, data: { createdAt: new Date(Date.now() - 16 * 60_000) } });
    expect(await own(t, "confirm", { code: now(key) })).toMatchObject({ status: 409, body: { code: "SECOND_STEP_SETUP_EXPIRED" } });
    expect((await signIn(q)).status).toBe(200);
  });

  it("an account without a password proves itself with a sign-in that is not older than ten minutes", async () => {
    const p = await person({ passwordHash: null, googleId: randomUUID() });
    const { issueTokenPair } = await import("../../modules/auth/auth.service");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const s = await runWithTenant(p.tenantId, () => issueTokenPair({ userId: p.id, tenantId: p.tenantId, role: "OWNER", tokenVersion: 0 }));
    const { exp: _exp, iat: _iat, ...body } = claims(s.token);
    const old = jwt.sign({ ...body, sat: Math.floor(Date.now() / 1000) - 601 }, signing, { algorithm: "HS256", expiresIn: 60 });
    expect(await own({ ...s, token: old }, "setup")).toMatchObject({ status: 403, body: { code: "FRESH_SIGN_IN_NEEDED" } });
    // A renewed session is no new sign-in.
    const renewed = (await call("POST", "/auth/refresh", undefined, { refreshToken: s.refreshToken })).body;
    expect((await own(renewed, "setup")).body.code).toBe("FRESH_SIGN_IN_NEEDED");
    expect((await own(s, "setup")).status).toBe(200);
  });

  it("switching off and new recovery codes need a fresh code each", async () => {
    const g = await guarded();
    expect((await own(g.session, "off")).status).toBe(400);
    expect((await own(g.session, "off", { code: wrongCode(g.appKey) })).body.code).toBe("SECOND_STEP_WRONG");
    expect((await own(g.session, "recovery-codes")).status).toBe(400);
    const fresh = await own(g.session, "recovery-codes", { code: now(g.appKey) });
    expect(fresh.body.recoveryCodes).toHaveLength(10);
    expect((await own(g.session, "off", { code: g.paper[0] })).status).toBe(400);
    expect((await call("GET", "/auth/security", g.session.token)).body).toEqual({
      signOutEverywhere: true, secondStep: { on: true, recoveryCodesLeft: 10, password: true, codeNeeded: true },
    });
    expect((await own(g.session, "off", { code: fresh.body.recoveryCodes[0] })).status).toBe(200);
    expect((await signIn(g.person)).status).toBe(200);
    expect(await db.secondStepRecoveryCode.count({ where: { userId: g.person.id } })).toBe(0);
    expect((await db.activityLog.findMany({ where: { tenantId: g.person.tenantId, resourceId: g.person.id }, select: { action: true } })).map((r) => r.action))
      .toEqual(expect.arrayContaining(["auth.second_step.on", "auth.second_step.recovery_codes", "auth.second_step.off"]));
  });

  it("who came in with the last recovery code can switch it off for ten minutes without another one", async () => {
    const g = await guarded();
    await db.secondStepRecoveryCode.deleteMany({ where: { userId: g.person.id, digest: { not: await digestOf(g, g.paper[0]!) } } });
    const s = (await step(await handleOf(g.person), g.paper[0]!)).body;
    expect((await call("GET", "/auth/security", s.token)).body.secondStep).toMatchObject({ on: true, recoveryCodesLeft: 0, codeNeeded: false });
    const { exp: _exp, iat: _iat, ...body } = claims(s.token);
    const old = jwt.sign({ ...body, sat: Math.floor(Date.now() / 1000) - 601 }, signing, { algorithm: "HS256", expiresIn: 60 });
    expect((await own({ ...s, token: old }, "off")).status).toBe(400);
    expect((await own(s, "off")).status).toBe(200);
    expect((await signIn(g.person)).status).toBe(200);
  });
  async function digestOf(g: Guarded, code: string) {
    return (await import("../../lib/totp")).recoveryDigest(g.person.id, code)!;
  }

  it("guessing with a stolen session is counted with the tries of the account", async () => {
    const g = await guarded();
    for (let i = 0; i < 5; i++) expect((await own(g.session, "off", { code: wrongCode(g.appKey) })).status).toBe(400);
    expect((await own(g.session, "off", { code: now(g.appKey) })).status).toBe(429);
    expect((await step(await handleOf(g.person), now(g.appKey))).status).toBe(429);
  });

  it("nobody passes while the tries cannot be counted", async () => {
    const g = await guarded();
    const handle = await handleOf(g.person);
    const { redis } = await import("../../lib/redis");
    const broken = vi.spyOn(redis, "multi").mockImplementation(() => { throw new Error("no connection"); });
    try { expect((await step(handle, now(g.appKey))).status).toBe(503); } finally { broken.mockRestore(); }
    expect((await step(handle, now(g.appKey))).status).toBe(200);
  });

  it("support removes it for a lost device: every session ends, the first proof opens again, one line stays", async () => {
    const g = await guarded();
    const helper = (await signIn(admin)).body as Session;
    const ask = (s: Session, body: object) => call("POST", "/ops/second-step/remove", s.token, body);
    const body = { email: g.person.email, reference: "SUP-2041", confirm: "REMOVE" };
    expect((await ask(g.session, body)).status).toBe(403);
    expect((await ask(helper, { ...body, confirm: undefined })).status).toBe(400);
    expect((await ask(helper, { ...body, email: admin.email })).status).toBe(409);
    expect((await ask(helper, { ...body, email: `${randomUUID()}@example.invalid` })).status).toBe(404);
    const version = async () => (await db.user.findUniqueOrThrow({ where: { id: g.person.id } })).authorityVersion!;
    const before = await version();
    const pushed = await db.pushSession.count({ where: { userId: g.person.id } });
    expect(pushed).toBeGreaterThan(0);
    await db.device.create({ data: { userId: g.person.id, platform: "ios", pushToken: randomUUID() } });
    expect((await ask(helper, body)).body).toEqual({ removed: true, sessionsEnded: true });
    // What was given from the lost device ends as well (user-authority-version.db.test.ts).
    expect(await version()).toBe(before + 1);
    expect(await db.pushSession.count({ where: { userId: g.person.id } })).toBe(0);
    expect(await db.device.count({ where: { userId: g.person.id } })).toBe(0);
    expect(await me(g.session)).toBe(401);
    expect((await signIn(g.person)).status).toBe(200);
    expect((await ask(helper, body)).body.removed).toBe(false);
    const line = await db.activityLog.findMany({ where: { tenantId: g.person.tenantId, action: "auth.second_step.removed" } });
    expect(line).toHaveLength(1);
    expect(line[0]!.details).toMatchObject({ reference: "SUP-2041" });
    expect(JSON.stringify(line[0])).not.toContain(admin.id);
  });

  it("the sentence of the refusal is in the language of the request", async () => {
    const g = await guarded();
    const german = await call("POST", "/auth/login", undefined, { email: g.person.email, password: PASSWORD }, { "Accept-Language": "de" });
    const english = await signIn(g.person);
    expect(german.body.error).toMatch(/Code/);
    expect(german.body.error).not.toBe(english.body.error);
  });

  it("switched off nothing is asked, stored rows stay, and the routes do not exist", async () => {
    const g = await guarded();
    vi.stubEnv("SECOND_STEP_SIGN_IN", "false");
    const r = await signIn(g.person);
    expect(r.status).toBe(200);
    expect(claims(r.body.token)).not.toHaveProperty("sat");
    expect((await step(randomUUID(), "123456")).status).toBe(404);
    expect((await own(r.body, "setup", { password: PASSWORD })).status).toBe(404);
    expect((await call("GET", "/auth/security", r.body.token)).body).toEqual({ signOutEverywhere: true });
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "false");
    expect((await call("GET", "/auth/security", r.body.token)).status).toBe(404);
    vi.stubEnv("SECOND_STEP_SIGN_IN", "true");
    expect((await signIn(g.person)).status).toBe(403);
    expect((await call("GET", "/auth/security", r.body.token)).body.signOutEverywhere).toBe(false);
  });

  it("a sign-in begun before a switch changed can be finished after it, also when the sign-out switch went off", async () => {
    const g = await guarded();
    expect((await call("POST", "/auth/sign-out-everywhere", g.session.token)).status).toBeLessThan(300);
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "false"); // the number of the person stays raised
    const first = await signIn(g.person);
    expect(first.status).toBe(403);
    vi.stubEnv("SECOND_STEP_SIGN_IN", "false");
    expect((await step(first.body.details.secondStepHandle, now(g.appKey))).status).toBe(404);
    vi.stubEnv("SECOND_STEP_SIGN_IN", "true");
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
    const done = await step(first.body.details.secondStepHandle, now(g.appKey));
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await me(done.body)).toBe(200);
  });
});
