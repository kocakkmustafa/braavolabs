/**
 * Closing the account of a person under 18, over HTTP with real sign-in, Redis and PostgreSQL.
 * Run it as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { randomBytes, randomInt, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import bcrypt from "bcryptjs";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
const PASSWORD = randomUUID();

type Person = { id: string; tenantId: string; email: string };
type Session = { token: string; refreshToken: string };

describe.skipIf(!hasTestDb || !redisUrl)("account closure over HTTP", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  let base = "";
  let stop = async () => {};
  let hash = "";
  let admin: Person;
  let adminToken = "";

  async function person(tenantId: string, role: "OWNER" | "ADMIN" | "MEMBER"): Promise<Person> {
    const id = randomUUID();
    const email = `${id}@example.invalid`;
    await db.user.create({ data: { id, tenantId, role, email, passwordHash: hash, emailVerifiedAt: new Date() } });
    return { id, tenantId, email };
  }
  async function workspace(label: string): Promise<Seed> {
    const seed = await seedTenant(db, label);
    tenants.push(seed.tenantId);
    return seed;
  }
  async function call(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method,
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const login = (p: Person) => call("POST", "/auth/login", undefined, { email: p.email, password: PASSWORD });
  async function session(p: Person): Promise<Session> {
    const r = await login(p);
    expect(r.status).toBe(200);
    return r.body;
  }
  const close = (p: Person, extra: object = {}) =>
    call("POST", "/ops/account-closures", adminToken, { email: p.email, reference: "SUP-2041", confirm: "CLOSE", ...extra });
  const check = (p: Person) => call("POST", "/ops/account-closures/check", adminToken, { email: p.email });
  const ledger = (tenantId: string) =>
    db.activityLog.findMany({ where: { tenantId, action: { startsWith: "account." } }, orderBy: { createdAt: "asc" } });
  const runStatus = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;
  const companyStatus = async (id: string) => (await db.company.findUniqueOrThrow({ where: { id } })).status;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", randomUUID());
    hash = await bcrypt.hash(PASSWORD, 4);
    const { userRouter } = await import("../../modules/user/user.router");
    const { authRouter } = await import("../../modules/auth/auth.router");
    const { accountClosureRouter } = await import("../../modules/ops/account-closure.router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const app = express();
    app.use(express.json());
    const { collaborationRouter } = await import("../../modules/collaboration/router");
    app.use("/collaboration", collaborationRouter);
    app.use("/users", userRouter);
    app.use("/auth", authRouter);
    app.use("/ops/account-closures", accountClosureRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    };
    admin = await person((await workspace("support")).tenantId, "MEMBER");
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", admin.email);
  }, 60_000);

  // Each test signs in several people from one address and asks as one administrator: only these counters start again.
  // Other files count in the same Redis at the same time; phone-installations.db.test.ts lost its count when all went.
  async function clearCounters() {
    const { redis } = await import("../../lib/redis");
    const signIns = [...await redis.keys("rl:auth:login:*"), ...await redis.keys("rl:refresh:*")];
    await redis.del("rl:account-closure:" + admin.id, ...signIns);
  }

  beforeEach(async () => {
    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    await clearCounters();
    adminToken = (await session(admin)).token;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await stop();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("leaves the counters of the files that run beside it alone", async () => {
    const { redis } = await import("../../lib/redis");
    const theirs = "rl:phone-installations:enroll:" + randomUUID();
    await redis.set(theirs, 19, "EX", 60);
    await clearCounters();
    expect(await redis.getdel(theirs)).toBe("19");
  });

  it("someone alone: sign-in and work end, export and deletion stay, a second call changes nothing", async () => {
    const seed = await workspace("solo");
    const kid = await person(seed.tenantId, "OWNER");
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: kid.id, role: "OWNER" } });
    const other = await workspace("other");
    const neighbor = await person(other.tenantId, "OWNER");
    const live = await session(kid);
    const neighborLive = await session(neighbor);
    const run = await seedRun(db, seed, "RUNNING"); // no owner recorded: scheduled work
    const neighborRun = await seedRun(db, other, "RUNNING");

    expect((await check(kid)).body)
      .toEqual({ alreadyClosed: false, otherMembers: 0, handoverRequired: false, billing: { stripe: false, store: false } });
    expect(await close(kid)).toEqual({ status: 200, body: { closed: true, stoppedRuns: 1, unfinishedRuns: 0, sessionsEnded: true } });

    expect(await runStatus(run)).toBe("CANCELLED");
    expect(await companyStatus(seed.companyId)).toBe("PAUSED");
    const rows = await ledger(seed.tenantId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ actor: "system", action: "account.closed", resourceId: kid.id });
    expect(Object.keys(rows[0].details as object).sort()).toEqual(["decidedBy", "reference"]);
    expect(JSON.stringify(rows)).not.toContain(admin.id);

    // The old session is over at once and cannot be renewed.
    const refused = await call("GET", "/users/me", live.token, undefined, { "Accept-Language": "de" });
    expect(refused.status).toBe(403);
    expect(refused.body).toEqual({ error: expect.stringContaining("ab 18 Jahren"), code: "ACCOUNT_CLOSED" });
    expect((await call("POST", "/auth/refresh", undefined, { refreshToken: live.refreshToken })).status).toBe(401);

    // Signing in names the reason and gives a pass for the two rights, nothing else.
    const signIn = await login(kid);
    expect(signIn.status).toBe(403);
    expect(signIn.body).toMatchObject({ code: "ACCOUNT_CLOSED", error: expect.stringContaining("18 and over") });
    expect(signIn.body.token).toBeUndefined();
    const pass = signIn.body.details.closedAccountToken as string;
    expect((await call("GET", "/users/me", pass)).status).toBe(403);
    expect((await call("PATCH", "/users/me", pass, { name: "x" })).status).toBe(403);
    expect((await call("POST", "/users/me/ai-consent", pass, { consent: true })).status).toBe(403);
    expect((await call("POST", "/ops/account-closures/check", pass, { email: kid.email })).status).toBe(403);
    expect((await call("POST", "/auth/refresh", undefined, { refreshToken: pass })).status).toBe(401);
    // Sign-in through a provider ends in a redirect: its single-use code answers the same way, once.
    const { stashOAuthExchange } = await import("../../modules/auth/auth.service");
    const code = await stashOAuthExchange({ closedAccountToken: pass });
    expect(await call("POST", "/auth/oauth/exchange", undefined, { code }))
      .toMatchObject({ status: 403, body: { code: "ACCOUNT_CLOSED", details: { closedAccountToken: pass } } });
    expect((await call("POST", "/auth/oauth/exchange", undefined, { code })).body.code).not.toBe("ACCOUNT_CLOSED");
    vi.stubEnv("ACCOUNT_CLOSURE", "false");
    expect((await call("GET", "/users/me", pass)).status).toBe(403);
    vi.stubEnv("ACCOUNT_CLOSURE", "true");

    expect(await close(kid)).toEqual({ status: 200, body: { closed: false, stoppedRuns: 0, unfinishedRuns: 0, sessionsEnded: true } });
    expect(await ledger(seed.tenantId)).toEqual(rows);

    const paged = await call("GET", "/users/me/export?paged=1", pass);
    expect(paged.status).toBe(200);
    expect(JSON.stringify(paged.body)).toContain(kid.email);
    expect(JSON.stringify(paged.body)).not.toContain(neighbor.email);
    expect((await call("GET", "/users/me/export", live.token)).status).toBe(200);
    expect((await call("DELETE", "/users/me", pass, { confirm: "DELETE" })).body).toMatchObject({ success: true, tenantDeleted: true });
    expect(await db.tenant.count({ where: { id: seed.tenantId } })).toBe(0);

    // The other workspace noticed nothing.
    expect((await call("GET", "/users/me", neighborLive.token)).status).toBe(200);
    expect(await runStatus(neighborRun)).toBe("RUNNING");
    expect(await companyStatus(other.companyId)).toBe("ACTIVE");
  }, 60_000);

  it("the owner of a shared workspace hands over first and nobody else loses work", async () => {
    const seed = await workspace("shared");
    const { tenantId, companyId } = seed;
    const kid = await person(tenantId, "OWNER");
    const colleague = await person(tenantId, "MEMBER");
    const stranger = await person((await workspace("stranger")).tenantId, "OWNER");
    await db.companyMember.create({ data: { tenantId, companyId, userId: kid.id, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: colleague.id, role: "MEMBER" } });
    const kidRun = await seedRun(db, seed, "RUNNING");
    const colleagueRun = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: kidRun }, data: { ownerUserId: kid.id } });
    await db.run.update({ where: { id: colleagueRun }, data: { ownerUserId: colleague.id } });
    const colleagueLive = await session(colleague);

    expect((await check(kid)).body).toMatchObject({ otherMembers: 1, handoverRequired: true });
    expect(await close(kid)).toMatchObject({ status: 409, body: { code: "HANDOVER_REQUIRED" } });
    expect(await close(kid, { newOwnerEmail: stranger.email })).toMatchObject({ status: 409, body: { code: "NEW_OWNER_INVALID" } });
    expect(await close(kid, { newOwnerEmail: kid.email })).toMatchObject({ status: 409, body: { code: "NEW_OWNER_INVALID" } });
    expect(await ledger(tenantId)).toEqual([]);
    expect((await login(kid)).status).toBe(200);
    expect(await runStatus(kidRun)).toBe("RUNNING");

    expect((await close(kid, { newOwnerEmail: colleague.email })).body).toEqual({ closed: true, stoppedRuns: 1, unfinishedRuns: 0, sessionsEnded: true });
    expect(await db.user.findMany({ where: { tenantId, role: "OWNER" }, select: { id: true } })).toEqual([{ id: colleague.id }]);
    expect(await db.companyMember.findMany({ where: { tenantId, role: "OWNER" }, select: { userId: true } })).toEqual([{ userId: colleague.id }]);
    expect(await runStatus(kidRun)).toBe("CANCELLED");
    expect(await runStatus(colleagueRun)).toBe("RUNNING");
    expect(await companyStatus(companyId)).toBe("ACTIVE");
    expect((await call("GET", "/users/me", colleagueLive.token)).status).toBe(200);

    // The run gate: the closed person's work is refused, the colleague's and the workspace's own is not.
    const { closureOfWork } = await import("../../lib/account-closure");
    const { checkScopeLatch } = await import("../../modules/governance/scope-stop");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const gate = (owner: string | null) => runWithTenant(tenantId, () => closureOfWork(tenantId, owner));
    expect(await gate(kid.id)).toBeTruthy();
    expect(await gate(colleague.id)).toBeNull();
    expect(await gate(null)).toBeNull();
    const latch = (ownerUserId: string) => runWithTenant(tenantId, () =>
      checkScopeLatch({ ownerUserId, steps: [], pipeline: { steps: [] } } as never, tenantId, companyId));
    expect(await latch(kid.id)).toMatchObject({ allowed: false, latch: { resource: "tenant" } });
    // What the team can read never says that an account was closed: that has one reason only.
    const seen = await db.activityLog.findMany({ where: { tenantId, NOT: { action: { in: ["account.closed"] } } }, select: { action: true, details: true } });
    expect(seen.map((row) => row.action)).toEqual(expect.arrayContaining(["company.member.owner_transferred", "user.role_update"]));
    expect(JSON.stringify([seen, await latch(kid.id).then(({ reason }) => reason)])).not.toMatch(/clos(ed|ure)/i);
    expect(await latch(colleague.id)).toMatchObject({ allowed: true });

    const signIn = await login(kid);
    expect(signIn.status).toBe(403);
    const pass = signIn.body.details.closedAccountToken as string;
    expect((await call("DELETE", "/users/me", pass, { confirm: "DELETE" })).body).toMatchObject({ success: true, tenantDeleted: false });
    expect(await db.companyMember.count({ where: { tenantId, userId: colleague.id, role: "OWNER" } })).toBe(1);
  }, 60_000);

  it("a company never passes to a closed account when somebody else deletes theirs", async () => {
    const { tenantId, companyId } = await workspace("heir");
    const closedAdmin = await person(tenantId, "ADMIN"); // the longest-standing candidate
    const leaving = await person(tenantId, "OWNER");
    const open = await person(tenantId, "ADMIN");
    await db.companyMember.create({ data: { tenantId, companyId, userId: leaving.id, role: "OWNER" } });
    const { token } = await session(leaving);
    expect((await close(closedAdmin)).status).toBe(200);
    expect((await call("DELETE", "/users/me", token, { confirm: "DELETE" })).status).toBe(200);
    expect(await db.companyMember.findMany({ where: { companyId, role: "OWNER" }, select: { userId: true } })).toEqual([{ userId: open.id }]);
  }, 60_000);

  it("a new owner is named only when one is needed, also for a company of a plain member", async () => {
    const { tenantId, companyId } = await workspace("needed");
    const founder = await person(tenantId, "MEMBER");
    const other = await person(tenantId, "MEMBER");
    await db.companyMember.create({ data: { tenantId, companyId, userId: founder.id, role: "OWNER" } });
    expect(await close(other, { newOwnerEmail: founder.email })).toMatchObject({ status: 409, body: { code: "HANDOVER_NOT_NEEDED" } });
    expect((await check(founder)).body).toMatchObject({ handoverRequired: true });
    expect(await close(founder)).toMatchObject({ status: 409, body: { code: "HANDOVER_REQUIRED" } });
    expect(await ledger(tenantId)).toEqual([]);
    expect((await close(founder, { newOwnerEmail: other.email })).status).toBe(200);
    expect(await db.companyMember.findMany({ where: { companyId, role: "OWNER" }, select: { userId: true } })).toEqual([{ userId: other.id }]);
    expect(await db.activityLog.count({ where: { tenantId, action: "user.role_update", resourceId: other.id } })).toBe(1);
  }, 60_000);

  it("undoing never leaves a workspace that nobody can run", async () => {
    const { tenantId } = await workspace("stranded");
    const first = await person(tenantId, "OWNER");
    const second = await person(tenantId, "MEMBER");
    const reopen = (p: { email: string }) => call("POST", "/ops/account-closures/reopen", adminToken, { email: p.email, reference: "SUP-2043", confirm: "REOPEN" });
    const role = async (p: { id: string }) => (await db.user.findUniqueOrThrow({ where: { id: p.id } })).role;
    expect((await close(first, { newOwnerEmail: second.email })).status).toBe(200);
    expect((await reopen(first)).body).toEqual({ reopened: true });
    expect(await role(first)).toBe("MEMBER"); // the new owner is there and can give the role back
    expect((await close(first)).status).toBe(200);
    expect((await close(second)).status).toBe(200);
    expect((await reopen(first)).body).toEqual({ reopened: true });
    expect(await role(first)).toBe("OWNER");
  }, 60_000);

  it("a live stream that is already open ends when the account is closed", async () => {
    const { tenantId } = await workspace("stream");
    await person(tenantId, "OWNER");
    const p = await person(tenantId, "MEMBER");
    const { token } = await session(p);
    const stream = await fetch(`${base}/collaboration/rooms/settings:global/events`, { headers: { Authorization: `Bearer ${token}` } });
    expect(stream.status).toBe(200);
    const ended = (async () => { for await (const _ of stream.body as any); })().catch(() => {}).then(() => "ended");
    expect((await close(p)).status).toBe(200);
    expect(await Promise.race([ended, new Promise((done) => setTimeout(() => done("still open"), 20_000))])).toBe("ended");
  }, 60_000);

  it("two owners closed at the same time: the second one must hand over", async () => {
    const { tenantId } = await workspace("race");
    const a = await person(tenantId, "OWNER");
    const b = await person(tenantId, "OWNER");
    await person(tenantId, "MEMBER");
    const answers = await Promise.all([close(a), close(b)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await ledger(tenantId)).toHaveLength(1);
  }, 60_000);

  it("only a platform admin gets an answer; the switch hides the route; an age is never accepted", async () => {
    const { tenantId } = await workspace("rights");
    const owner = await person(tenantId, "OWNER");
    const member = await person(tenantId, "MEMBER");
    for (const p of [owner, member]) {
      const { token } = await session(p);
      for (const email of [member.email, "nobody@example.invalid"]) {
        for (const path of ["", "/check", "/reopen"]) {
          expect(await call("POST", `/ops/account-closures${path}`, token, { email, reference: "SUP-1", confirm: "CLOSE" }))
            .toMatchObject({ status: 403, body: { error: "Restricted to platform admins" } });
        }
      }
    }
    expect((await call("POST", "/ops/account-closures/check", undefined, { email: member.email })).status).toBe(401);
    expect((await close(member, { age: 15 })).status).toBe(400);
    expect((await close(member, { reference: "born 2012" })).status).toBe(400);
    expect((await close(member, { confirm: "yes" })).status).toBe(400);
    expect((await close(admin)).status).toBe(409);
    expect((await check({ ...member, email: "nobody@example.invalid" })).status).toBe(404);
    vi.stubEnv("ACCOUNT_CLOSURE", "false");
    expect((await close(member)).status).toBe(404);
    expect(await ledger(tenantId)).toEqual([]);
  }, 60_000);

  it("a mistake can be undone, and the account can be closed again", async () => {
    const { tenantId } = await workspace("undo");
    await person(tenantId, "OWNER");
    const p = await person(tenantId, "MEMBER");
    const reopen = () => call("POST", "/ops/account-closures/reopen", adminToken, { email: p.email, reference: "SUP-2042", confirm: "REOPEN" });
    expect((await reopen()).body).toEqual({ reopened: false });
    expect((await close(p)).body.closed).toBe(true);
    expect((await login(p)).status).toBe(403);
    expect((await reopen()).body).toEqual({ reopened: true });
    expect((await reopen()).body).toEqual({ reopened: false });
    expect((await login(p)).status).toBe(200);
    expect((await close(p)).body.closed).toBe(true);
    expect((await login(p)).status).toBe(403);
    expect((await ledger(tenantId)).map((r) => r.action)).toEqual(["account.closed", "account.reopened", "account.closed"]);
  }, 60_000);

  it("saved devices, computers, links and standing permissions of the person end, those of others stay", async () => {
    const seed = await workspace("devices");
    const { tenantId } = seed;
    const kid = await person(tenantId, "MEMBER");
    const owner = await person(tenantId, "OWNER");
    const hex = (n: number) => randomBytes(n).toString("hex");
    const soon = new Date(Date.now() + 60_000);
    for (const p of [kid, owner]) {
      const mine = { tenantId, userId: p.id };
      await session(p);
      await db.device.create({ data: { userId: p.id, pushToken: `push-${p.id}`, platform: "ios" } });
      await db.executorCredential.create({ data: { ...mine, computerId: randomUUID(), keyId: `k-${p.id}`, publicKey: `04${hex(64)}` } });
      const runId = await seedRun(db, seed, "RUNNING");
      const attempt = new Date();
      const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "write", reasoning: "test", status: "RUNNING", startedAt: attempt } });
      await db.executionAssignment.create({ data: { ...mine, runId, stepId: step.id, attempt, sessionId: randomUUID(), revision: 1n, computerId: randomUUID(), connectionId: randomUUID(), expiresAt: soon } });
      await db.$transaction(async (tx) => {
        // Rows only: how a phone or a chat is paired is proved elsewhere, so the pairing triggers rest here.
        await tx.$executeRaw`SET LOCAL session_replication_role = replica`;
        const phone = randomUUID();
        await tx.deviceCredential.create({ data: { ...mine, publicKey: `04${hex(64)}`, sessionId: randomUUID(), phoneSession: phone, challengeHash: hex(32), deviceId: "d", keyId: `k-${p.id}`, authorizedAt: new Date(), validUntil: soon } });
        await tx.telegramLink.create({ data: { ...mine, botId: "7", chatId: String(randomInt(1, 1e9)), senderId: "9", phoneSessionId: phone, verifiedAt: new Date(), expiresAt: soon } });
        await tx.scopedPermission.create({ data: { ...mine, decisionId: randomUUID(), scopeHash: hex(32), duration: "always", surface: "desktop", expiresAt: soon } });
      });
    }
    expect((await close(kid)).status).toBe(200);
    for (const [p, left] of [[kid, 0], [owner, 1]] as const) {
      const live = { tenantId, userId: p.id, revokedAt: null };
      expect(await db.device.count({ where: { userId: p.id } })).toBe(left);
      expect(await db.pushSession.count({ where: { tenantId, userId: p.id } })).toBe(left);
      expect(await db.executorCredential.count({ where: live })).toBe(left);
      expect(await db.executionAssignment.findFirst({ where: { tenantId, userId: p.id } })).toMatchObject(left ? { ended: false, endedReason: null } : { ended: true, endedReason: "revoked" });
      expect(await db.deviceCredential.count({ where: live })).toBe(left);
      expect(await db.telegramLink.count({ where: live })).toBe(left);
      expect(await db.scopedPermission.count({ where: live })).toBe(left);
    }
  }, 60_000);
});
