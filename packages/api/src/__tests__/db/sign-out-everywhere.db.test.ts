/**
 * GUV-02 over HTTP with real sign-in, Redis and PostgreSQL (docs/sign-in-security.md).
 * Run it as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
const PASSWORD = randomUUID();

type Person = { id: string; tenantId: string; email: string };
type Session = { token: string; refreshToken: string };

describe.skipIf(!hasTestDb || !redisUrl)("signing out everywhere over HTTP", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  const signing = randomUUID();
  let base = "";
  let stop = async () => {};
  let hash = "";

  async function person(): Promise<Person> {
    const { tenantId } = await seedTenant(db, "sign-out");
    tenants.push(tenantId);
    const id = randomUUID();
    const email = `${id}@example.invalid`;
    await db.user.create({ data: { id, tenantId, role: "OWNER", email, passwordHash: hash, emailVerifiedAt: new Date() } });
    return { id, tenantId, email };
  }
  async function call(method: string, path: string, token?: string, body?: unknown) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : null };
  }
  const signIn = (p: Person, password = PASSWORD) => call("POST", "/auth/login", undefined, { email: p.email, password });
  async function session(p: Person, password?: string): Promise<Session> {
    const r = await signIn(p, password);
    expect(r.status).toBe(200);
    return r.body;
  }
  const me = async (s: Session) => (await call("GET", "/me", s.token)).status;
  const refresh = (s: Session) => call("POST", "/auth/refresh", undefined, { refreshToken: s.refreshToken });
  const everywhere = (s: Session) => call("POST", "/auth/sign-out-everywhere", s.token, {});
  const version = async (p: Person) => (await db.user.findUniqueOrThrow({ where: { id: p.id } })).tokenVersion;
  const claims = (token: string) => jwt.decode(token) as Record<string, unknown>;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", signing);
    hash = await bcrypt.hash(PASSWORD, 4);
    const { authMiddleware } = await import("../../middleware/auth");
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const app = express();
    app.use(express.json());
    app.use("/auth", authRouter);
    app.use("/collaboration", (await import("../../modules/collaboration/router")).collaborationRouter);
    app.use("/users", (await import("../../modules/user/user.router")).userRouter);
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
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
    const { redis } = await import("../../lib/redis");
    // Only the per-address counters of these routes: other files count in the same Redis at the same time.
    const keys = (await Promise.all(["rl:auth:login:*", "rl:refresh:*", "rl:auth:logout:*", "rl:auth:reset:*"].map((k) => redis.keys(k)))).flat();
    if (keys.length) await redis.del(...keys);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await stop();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("refuses every session of the person at the next request and refresh, and nobody else's", async () => {
    const p = await person();
    const other = await person();
    const [here, there, stranger] = [await session(p), await session(p), await session(other)];
    expect((await everywhere(here)).status).toBe(200);
    for (const s of [here, there]) {
      expect(await me(s)).toBe(401);
      expect((await refresh(s)).status).toBe(401);
    }
    expect(await me(stranger)).toBe(200);
    expect((await refresh(stranger)).status).toBe(200);
    expect(await me(await session(p))).toBe(200);
  });

  it("refuses a refresh key that Redis still knows", async () => {
    const p = await person();
    const s = await session(p);
    await db.user.update({ where: { id: p.id }, data: { tokenVersion: { increment: 1 } } });
    const { redis } = await import("../../lib/redis");
    expect(await redis.exists(`refresh:${p.id}:${claims(s.refreshToken).jti}`)).toBe(1);
    expect((await refresh(s)).status).toBe(401);
  });

  it("a sign-in that comes between the sign-out and its clean-up keeps its refresh key", async () => {
    const p = await person();
    const old = await session(p);
    const { signOutEverywhere } = await import("../../modules/auth/sign-out-everywhere");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { redis } = await import("../../lib/redis");
    const key = (s: Session) => `refresh:${p.id}:${claims(s.refreshToken).jti}`;
    let between: Session | undefined;
    // The keys are read while the old number still holds: whatever appears later belongs to a new sign-in.
    const scan = redis.scan.bind(redis);
    const read: unknown[] = [];
    const scans = vi.spyOn(redis, "scan").mockImplementation((async (...args: Parameters<typeof scan>) => {
      read.push(await version(p));
      return await scan(...args);
    }) as typeof redis.scan);
    // The clean-up starts with a pipeline: the number is raised by then.
    const real = redis.pipeline.bind(redis);
    const spy = vi.spyOn(redis, "pipeline").mockImplementationOnce(((...args: Parameters<typeof real>) => {
      const later = real(...args);
      const run = later.exec.bind(later);
      later.exec = (async () => { between = await session(p); return await run(); }) as typeof later.exec;
      return later;
    }) as typeof redis.pipeline);
    try {
      await runWithTenant(p.tenantId, () => signOutEverywhere({ userId: p.id, tenantId: p.tenantId, role: "OWNER", tokenVersion: 0 }));
    } finally { spy.mockRestore(); scans.mockRestore(); }
    expect(new Set(read)).toEqual(new Set([0]));
    expect(await redis.exists(key(old))).toBe(0);
    expect(await redis.exists(key(between!))).toBe(1);
    expect((await refresh(between!)).status).toBe(200);
  });

  it("ends the notification registrations and writes one line in the activity log", async () => {
    const p = await person();
    const s = await session(p);
    expect(await db.pushSession.count({ where: { userId: p.id } })).toBe(1);
    await everywhere(s);
    expect(await db.pushSession.count({ where: { userId: p.id } })).toBe(0);
    expect(await db.activityLog.count({ where: { tenantId: p.tenantId, actor: p.id, action: "auth.sign_out_everywhere" } })).toBe(1);
  });

  it("an ordinary sign-out ends the access token too, and an ended session can sign nobody out", async () => {
    const p = await person();
    const old = await session(p);
    expect((await call("POST", "/auth/logout", old.token, { refreshToken: old.refreshToken })).status).toBe(200);
    expect(await me(old)).toBe(401);
    const fresh = await session(p);
    for (const [bearer, body] of [[old.token, {}], [undefined, { refreshToken: old.refreshToken }]] as const) {
      expect((await call("POST", "/auth/logout", bearer, body)).status).toBe(200);
    }
    expect((await everywhere(old)).status).toBe(401);
    expect(await me(fresh)).toBe(200);
    expect((await refresh(fresh)).status).toBe(200);
  });

  it("a request that lost the race against another sign-out ends nothing", async () => {
    const p = await person();
    const { signOutEverywhere } = await import("../../modules/auth/sign-out-everywhere");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await everywhere(await session(p));
    const fresh = await session(p);
    await expect(runWithTenant(p.tenantId, () => signOutEverywhere({ userId: p.id, tenantId: p.tenantId, role: "OWNER", tokenVersion: 0 })))
      .rejects.toMatchObject({ statusCode: 401 });
    expect(await me(fresh)).toBe(200);
    expect(await db.pushSession.count({ where: { userId: p.id } })).toBe(1);
  });

  it("a sign-out whose clean-up failed can be asked for again", async () => {
    const p = await person();
    const s = await session(p);
    // The pairing store is switched on but not there, so ending its sessions fails.
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
    try {
      expect((await call("POST", "/auth/logout", s.token, {})).status).toBe(500);
      expect((await refresh(s)).status).toBe(401);
      expect(await version(p)).toBe(0);
    } finally { vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "false"); }
    expect((await call("POST", "/auth/logout", s.token, {})).status).toBe(200);
    expect(await me(s)).toBe(401);
  });

  it("a sign-out known only by its refresh token ends the access token", async () => {
    const p = await person();
    const s = await session(p);
    expect((await call("POST", "/auth/logout", undefined, { refreshToken: s.refreshToken })).status).toBe(200);
    expect(await me(s)).toBe(401);
  });

  it("a password reset ends every session, and a sign-in that raced it is dead on arrival", async () => {
    const p = await person();
    const s = await session(p);
    const link = createHash("sha256").update(randomUUID()).digest("hex");
    await db.user.update({ where: { id: p.id }, data: {
      resetTokenHash: createHash("sha256").update(link).digest("hex"), resetTokenExpiresAt: new Date(Date.now() + 60_000),
    } });
    const before = (await db.user.findUniqueOrThrow({ where: { id: p.id } }));
    const next = `A1${randomUUID()}`;
    expect((await call("POST", "/auth/reset-password", undefined, { token: link, password: next })).status).toBe(200);
    expect(await me(s)).toBe(401);
    const { issueTokenPair } = await import("../../modules/auth/auth.service");
    const { runWithTenant } = await import("../../lib/tenant-context");
    // What a sign-in holds that read the row with the old password.
    const late = await runWithTenant(p.tenantId, () =>
      issueTokenPair({ userId: p.id, tenantId: p.tenantId, role: "OWNER", tokenVersion: before.tokenVersion }));
    expect(await me(late)).toBe(401);
    expect((await refresh(late)).status).toBe(401);
    expect(await me(await session(p, next))).toBe(200);
  });

  it("an open stream ends", async () => {
    const p = await person();
    const [watching, here] = [await session(p), await session(p)];
    const stream = await fetch(`${base}/collaboration/rooms/settings:global/events`, { headers: { Authorization: `Bearer ${watching.token}` } });
    expect(stream.status).toBe(200);
    const ended = (async () => { for await (const _ of stream.body as any); })().catch(() => {}).then(() => "ended");
    expect(await Promise.race([ended, new Promise((done) => setTimeout(() => done("open"), 1_500))])).toBe("open");
    await everywhere(here);
    expect(await Promise.race([ended, new Promise((done) => setTimeout(() => done("still open"), 20_000))])).toBe("ended");
  }, 40_000);

  it("the question of an open stream: current, ended, gone, and no read while the switch is off", async () => {
    const { sessionEnded } = await import("../../lib/session-version");
    const p = await person();
    const auth = { userId: p.id, tenantId: p.tenantId, tokenVersion: 0 };
    expect(await sessionEnded(auth)).toBe(false);
    expect(await sessionEnded({ ...auth, tokenVersion: 1 })).toBe(true);
    expect(await sessionEnded({ ...auth, tenantId: randomUUID() })).toBe(true);
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "false");
    expect(await sessionEnded({ ...auth, tokenVersion: 1 })).toBe(false);
  });

  it("closing an account ends its sessions, and the pass for download and deletion works and ends too", async () => {
    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    try {
      const p = await person();
      const s = await session(p);
      const { closeAccount } = await import("../../modules/user/account-closure");
      const { runWithTenant } = await import("../../lib/tenant-context");
      await runWithTenant(p.tenantId, () =>
        closeAccount({ userId: p.id, tenantId: p.tenantId }, { reference: "SUP-1", adminId: randomUUID() }));
      expect(await me(s)).toBe(403);
      expect((await refresh(s)).status).toBe(401);
      expect((await call("GET", "/users/me/export", s.token)).status).toBe(401);
      const refused = await signIn(p);
      expect(refused.status).toBe(403);
      const pass = refused.body.details.closedAccountToken as string;
      expect((await call("GET", "/users/me/export", pass)).status).toBe(200);
      expect((await call("POST", "/auth/sign-out-everywhere", pass, {})).status).toBe(403);
      expect((await call("POST", "/auth/logout", pass, {})).status).toBe(200);
      expect((await call("GET", "/users/me/export", pass)).status).toBe(401);
    } finally { vi.stubEnv("ACCOUNT_CLOSURE", "false"); }
  });

  it("two sign-outs at once both succeed or are refused, and the session is over", async () => {
    const p = await person();
    const s = await session(p);
    const answers = await Promise.all([everywhere(s), everywhere(s)]);
    expect(answers.map((a) => a.status).every((code) => code === 200 || code === 401)).toBe(true);
    expect(await me(s)).toBe(401);
  });

  it("sessions from before the switch stay valid until the first sign-out", async () => {
    const p = await person();
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "false");
    const old = await session(p);
    expect(claims(old.token)).not.toHaveProperty("tv");
    vi.stubEnv("SIGN_OUT_EVERYWHERE", "true");
    expect(await me(old)).toBe(200);
    await db.user.update({ where: { id: p.id }, data: { tokenVersion: null } });
    expect(await me(old)).toBe(200);
    await db.user.update({ where: { id: p.id }, data: { tokenVersion: 0 } });
    await everywhere(await session(p));
    expect(await me(old)).toBe(401);
  });

  it("a number the server did not write is refused", async () => {
    const p = await person();
    const token = (tv: unknown) => jwt.sign({ userId: p.id, tenantId: p.tenantId, role: "OWNER", tv }, signing, { algorithm: "HS256", expiresIn: 60 });
    for (const tv of ["0", null, -1, 0.5, 1, [0], {}]) expect((await call("GET", "/me", token(tv))).status).toBe(401);
    expect((await call("GET", "/me", token(0))).status).toBe(200);
  });

  it.each(["false", "", undefined, "1", "TRUE"])("switch %s: no route, no claim, no check, and the number does not move", async (value) => {
    vi.stubEnv("SIGN_OUT_EVERYWHERE", value);
    const p = await person();
    await db.user.update({ where: { id: p.id }, data: { tokenVersion: 7 } });
    const s = await session(p);
    expect(claims(s.token)).not.toHaveProperty("tv");
    expect(claims(s.refreshToken)).not.toHaveProperty("tv");
    expect((await everywhere(s)).status).toBe(404);
    expect((await call("GET", "/auth/security", s.token)).status).toBe(404);
    expect((await call("GET", "/me", s.token)).body).not.toHaveProperty("tokenVersion");
    expect((await call("POST", "/auth/logout", s.token, {})).status).toBe(200);
    // As before: the refresh key is gone, the access token lives out its hour.
    expect((await refresh(s)).status).toBe(401);
    expect(await me(s)).toBe(200);
    expect(await version(p)).toBe(7);
  });

  it("says that the feature is on", async () => {
    const s = await session(await person());
    expect((await call("GET", "/auth/security", s.token)).body).toMatchObject({ signOutEverywhere: true });
  });
});
