/**
 * What is going on while support closes an account: open streams, running research, and who may look after work
 * afterwards. Real HTTP, Redis and PostgreSQL; only the way out of the process is stood in. Run it as the schema
 * owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

const wire = vi.hoisted(() => ({ calls: 0, during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../../lib/ssrf", async (original) => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (url: string, init?: { method?: string; body?: unknown }) => {
    if (init?.method !== "POST") {
      return String(url).endsWith("/robots.txt") ? new Response("", { status: 404 })
        : new Response("<title>Page</title><p>A synthetic source.</p>", { status: 200, headers: { "content-type": "text/html" } });
    }
    wire.calls += 1;
    if (wire.calls === 1) await wire.during?.();
    // The first answer asks for more sources, so without a stop there is a second call.
    const content = JSON.stringify(wire.calls === 1 ? { done: false, followUps: ["more"] }
      : { done: true, findings: { summary: "found", claims: [] }, answer: "A complete synthetic answer that is long enough.", confidence: 0.9 });
    return new Response(JSON.stringify({ model: JSON.parse(String(init.body)).model, choices: [{ message: { content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));

type Person = { id: string; tenantId: string; token: string };

describe.skipIf(!hasTestDb || !redisUrl)("work that is going on when an account is closed", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  let server: Server;
  let base = "";
  let setSearch: typeof import("../../modules/research/research.service").setSearchProviderForTests;
  let closeAccount: typeof import("../../modules/user/account-closure").closeAccount;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("JWT_SECRET", randomUUID());
    ({ setSearchProviderForTests: setSearch } = await import("../../modules/research/research.service"));
    ({ closeAccount } = await import("../../modules/user/account-closure"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { researchRouter } = await import("../../modules/research/research.router");
    const { runRouter } = await import("../../modules/run/router");
    const { relayRouter } = await import("../../modules/relay/router");
    const { companyMembersRouter } = await import("../../modules/company/members");
    const { errorHandler } = await import("../../middleware/error");
    setSearch({ search: async () => [{ url: "https://source.example/page", title: "Page", snippet: "" }] });
    const app = express();
    app.use(express.json());
    app.use("/research", researchRouter);
    app.use("/runs", runRouter);
    app.use("/relay", relayRouter);
    app.use("/companies/:id/members", companyMembersRouter);
    app.use(errorHandler);
    await new Promise<void>((done) => { server = app.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  beforeEach(() => {
    vi.stubEnv("ACCOUNT_CLOSURE", "true");
    wire.calls = 0;
    wire.during = undefined;
  });
  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    vi.unstubAllEnvs();
    setSearch?.(null);
    server?.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    (await import("../../lib/redis")).redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function workspace(): Promise<Seed> {
    const seed = await seedTenant(db, "live");
    tenants.push(seed.tenantId);
    return seed;
  }
  async function person(seed: Seed, role: "OWNER" | "MEMBER", inCompany?: "OWNER" | "MEMBER"): Promise<Person> {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, role, email: `${id}@example.invalid`, emailVerifiedAt: new Date() } });
    if (inCompany) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: inCompany } });
    const token = jwt.sign({ userId: id, tenantId: seed.tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    return { id, tenantId: seed.tenantId, token };
  }
  const call = async (p: Person, method: string, path: string, body?: object) => {
    const res = await fetch(base + path, { method, headers: { authorization: `Bearer ${p.token}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const close = (p: Person) => runWithTenant(p.tenantId, () => closeAccount({ userId: p.id, tenantId: p.tenantId }, { reference: "SUP-7", adminId: "admin" }));

  /** An open stream; `ended` turns true when the server ends it. */
  async function stream(p: Person, path: string) {
    const res = await fetch(base + path, { headers: { authorization: `Bearer ${p.token}` } });
    expect(res.status, path).toBe(200);
    const state = { ended: false, beats: 0 };
    void (async () => {
      for await (const chunk of res.body as any) if (Buffer.from(chunk).toString().includes("keepalive")) state.beats += 1;
    })().catch(() => {}).then(() => { state.ended = true; });
    return state;
  }

  it("run and relay streams end at the next heartbeat, those of others go on", async () => {
    const seed = await workspace();
    const owner = await person(seed, "OWNER", "OWNER");
    const kid = await person(seed, "MEMBER", "MEMBER");
    const run = await seedRun(db, seed, "RUNNING");
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const open = async (p: Person) => {
      const { status, body } = await call(p, "POST", "/relay/sessions", { surface: "cli" });
      expect(status).toBe(201);
      return [await stream(p, `/runs/${run}/stream`), await stream(p, `/relay/sessions/${body.sessionId}/events`),
        await stream(p, `/relay/sessions/${body.sessionId}/commands`)];
    };
    const his = await open(kid);
    const others = await open(owner);
    // Each stream is subscribed when its heartbeat is answered.
    await vi.waitFor(async () => {
      await vi.advanceTimersByTimeAsync(25_000);
      for (const s of [...his, ...others]) expect(s.beats).toBeGreaterThan(0);
    }, { timeout: 15_000, interval: 200 });
    expect([...his, ...others].map((s) => s.ended)).toEqual(Array(6).fill(false));

    await close(kid);
    await vi.advanceTimersByTimeAsync(25_000);
    await vi.waitFor(() => expect(his.map((s) => s.ended)).toEqual([true, true, true]), { timeout: 10_000 });
    const beats = others.map((s) => s.beats);
    await vi.advanceTimersByTimeAsync(25_000);
    await vi.waitFor(() => others.forEach((s, i) => expect(s.beats).toBeGreaterThan(beats[i])), { timeout: 10_000 });
    expect(others.map((s) => s.ended)).toEqual([false, false, false]);
  }, 60_000);

  it("research the person started stops before its next model call; the reason stays with support", async () => {
    const seed = await workspace();
    await person(seed, "OWNER", "OWNER");
    const kid = await person(seed, "MEMBER", "MEMBER");
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true,
      encryptedApiKey: encryptForTenant("synthetic-not-a-key", seed.tenantId) } });
    const start = () => call(kid, "POST", "/research", { companyId: seed.companyId, query: "a synthetic question" });
    const ended = (id: string) => vi.waitFor(async () => {
      const row = await db.webResearchSession.findUniqueOrThrow({ where: { id } });
      expect(row.status).toMatch(/^(COMPLETED|FAILED|CANCELLED)$/);
      return row;
    }, { timeout: 15_000, interval: 50 });

    // Without a closing the same question goes on past the first call.
    const whole = await start();
    expect(whole.status, JSON.stringify(whole.body)).toBe(201);
    await ended(whole.body.id);
    expect(wire.calls).toBeGreaterThan(1);

    wire.calls = 0;
    wire.during = () => close(kid);
    const cut = await start();
    expect(cut.status).toBe(201);
    expect(await ended(cut.body.id)).toMatchObject({ status: "CANCELLED", error: "Research stopped by support." });
    expect(wire.calls).toBe(1);
  }, 60_000);

  it("the short pairing sessions of the person end too", async () => {
    const seed = await workspace();
    const owner = await person(seed, "OWNER", "OWNER");
    const kid = await person(seed, "MEMBER", "MEMBER");
    const { configurePairingSessions } = await import("../../modules/auth/pairing-sessions");
    let away = false;
    configurePairingSessions(async (action) => { if (away) throw new Error("pairing database away"); return db.$transaction(action); });
    for (const p of [owner, kid]) for (const side of ["phone", "owner"]) {
      await db.pairingSession.create({ data: { id: randomUUID().replace(/-/g, "").repeat(2), tenantId: p.tenantId, userId: p.id, side,
        authenticatedAt: new Date(), expiresAt: new Date(Date.now() + 300_000) } });
    }
    // Even when they cannot be ended, the rest of the closing goes on and is not an error for support.
    const run = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: run }, data: { ownerUserId: kid.id } });
    away = true;
    expect(await close(kid)).toMatchObject({ closed: true, stoppedRuns: 1, sessionsEnded: false });
    expect((await db.run.findUniqueOrThrow({ where: { id: run } })).status).toBe("CANCELLED");
    away = false;
    // Redis away is told too, although the pairing sessions could be ended.
    const { redis } = await import("../../lib/redis");
    const scan = vi.spyOn(redis, "scan").mockRejectedValueOnce(new Error("redis away"));
    expect(await close(kid)).toMatchObject({ closed: false, sessionsEnded: false });
    scan.mockRestore();
    await redis.set(`refresh:${kid.id}:left-over`, "1", "EX", 60);
    // A command that fails inside the pipeline is not thrown by the client.
    const pipeline = vi.spyOn(redis, "pipeline").mockReturnValueOnce({ del: () => {}, exec: async () => [[new Error("read only"), null]] } as never);
    expect(await close(kid)).toMatchObject({ closed: false, sessionsEnded: false });
    pipeline.mockRestore();
    expect(await close(kid)).toMatchObject({ closed: false, sessionsEnded: true });
    expect(await redis.exists(`refresh:${kid.id}:left-over`)).toBe(0);
    const live = (p: Person) => db.pairingSession.count({ where: { tenantId: p.tenantId, userId: p.id, revokedAt: null } });
    expect([await live(kid), await live(owner)]).toEqual([0, 2]);
  }, 60_000);

  it("an outreach sequence of a closed workspace is paused, that of another one is not", async () => {
    for (const name of ["OUTREACH_SEQUENCES_ENABLED", "OUTBOUND_EMAIL_ENABLED"]) vi.stubEnv(name, "true");
    vi.stubEnv("OUTBOUND_LEGAL_SENDER_ADDRESS", "Synthetic address");
    vi.stubEnv("OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "Stop: {url}");
    const { processSequenceStep } = await import("../../modules/outreach/sequence-runner");
    const enrollment = async () => {
      const seed = await workspace();
      const owner = await person(seed, "OWNER", "OWNER");
      const sequence = await db.outreachSequence.create({ data: { companyId: seed.companyId, name: "s", channel: "EMAIL", steps: [] } });
      const contact = await db.contact.create({ data: { companyId: seed.companyId, email: "c@example.invalid" } });
      return { owner, row: await db.outreachEnrollment.create({ data: { sequenceId: sequence.id, contactId: contact.id } }) };
    };
    const [closed, other] = [await enrollment(), await enrollment()];
    await close(closed.owner);
    await runWithTenant(closed.owner.tenantId, () => processSequenceStep({ data: { enrollmentId: closed.row.id } } as never));
    const status = async (id: string) => (await db.outreachEnrollment.findUniqueOrThrow({ where: { id } })).status;
    expect([await status(closed.row.id), await status(other.row.id)]).toEqual(["PAUSED", "ACTIVE"]);
  }, 60_000);

  /** Holds one row in a transaction of its own, so that whoever needs it next stands still inside theirs. */
  async function holding(lock: (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0]) => Promise<unknown>) {
    let release!: () => void;
    const until = new Promise<void>((done) => { release = done; });
    let ended!: Promise<void>;
    const holder = await new Promise<number>((held, failed) => {
      ended = db.$transaction(async (tx) => {
        await lock(tx);
        held((await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`)[0].pid);
        await until;
      }, { timeout: 30_000 });
      ended.catch(failed);
    });
    return {
      release: async () => { release(); await ended; },
      /** Until at least this many transactions stand still behind the held row, directly or one behind the other. */
      behind: (n: number) => vi.waitFor(async () => {
        const [row] = await db.$queryRaw<{ n: number }[]>`
          WITH RECURSIVE queue(pid) AS (
            SELECT pid FROM pg_stat_activity WHERE ${holder}::int = ANY(pg_blocking_pids(pid))
            UNION SELECT a.pid FROM pg_stat_activity a JOIN queue q ON q.pid = ANY(pg_blocking_pids(a.pid)))
          SELECT count(*)::int AS n FROM queue`;
        expect(row.n).toBeGreaterThanOrEqual(n);
      }, { timeout: 15_000, interval: 50 }),
    };
  }

  async function assignment() {
    const seed = await workspace();
    const owner = await person(seed, "OWNER", "OWNER");
    const kid = await person(seed, "MEMBER", "MEMBER");
    const run = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: run }, data: { ownerUserId: owner.id } });
    return { kid, owner, run, assign: () => call(owner, "PATCH", `/runs/${run}/owner`, { ownerUserId: kid.id }) };
  }

  it("a run given to a person while the account is being closed is refused", async () => {
    const { kid, owner, run, assign } = await assignment();
    const device = await db.device.create({ data: { userId: kid.id, pushToken: randomUUID(), platform: "ios" } });
    // The closing stands still inside its transaction, before its row is written.
    const row = await holding((tx) => tx.$queryRaw`SELECT id FROM devices WHERE id = ${device.id} FOR UPDATE`);
    const closing = close(kid);
    let assigning!: ReturnType<typeof assign>;
    try {
      await row.behind(1);
      assigning = assign(); // its first check still finds an open account
      await row.behind(2);
    } finally { await row.release(); }
    expect(await closing).toMatchObject({ closed: true, stoppedRuns: 0 });
    expect(await assigning).toMatchObject({ status: 404, body: { error: "User not found" } });
    expect(await db.run.findUniqueOrThrow({ where: { id: run } })).toMatchObject({ ownerUserId: owner.id, status: "RUNNING" });
    expect(await db.activityLog.count({ where: { tenantId: kid.tenantId, action: "run.owner.assign" } })).toBe(0);
  }, 60_000);

  it("a closing waits for a run that is being given to the person, and then stops it", async () => {
    const { kid, run, assign } = await assignment();
    const row = await holding((tx) => tx.$queryRaw`SELECT id FROM runs WHERE id = ${run} FOR UPDATE`);
    const assigning = assign();
    let closing!: ReturnType<typeof close>;
    try {
      await row.behind(1);
      closing = close(kid);
      await row.behind(2);
    } finally { await row.release(); }
    expect((await assigning).status).toBe(200);
    expect(await closing).toMatchObject({ closed: true, stoppedRuns: 1 });
    expect(await db.run.findUniqueOrThrow({ where: { id: run } })).toMatchObject({ ownerUserId: kid.id, status: "CANCELLED" });
  }, 60_000);

  it("a closed account looks after no run and no company, and does not count as an owner", async () => {
    const seed = await workspace();
    const owner = await person(seed, "OWNER", "OWNER");
    const kid = await person(seed, "MEMBER", "MEMBER");
    const outside = await person(seed, "MEMBER");
    const run = await seedRun(db, seed, "RUNNING");
    const members = `/companies/${seed.companyId}/members`;
    const name = (p: Person) => call(owner, "PATCH", `/runs/${run}/owner`, { ownerUserId: p.id });
    expect((await name(kid)).status).toBe(200);
    expect((await name(owner)).status).toBe(200);
    await close(kid);
    await close(outside);

    expect(await name(kid)).toMatchObject({ status: 404, body: { error: "User not found" } });
    expect((await db.run.findUniqueOrThrow({ where: { id: run } })).ownerUserId).toBe(owner.id);
    expect(await call(owner, "POST", members, { userId: outside.id, role: "OWNER" })).toMatchObject({ status: 404, body: { error: "User not found" } });
    expect((await call(owner, "POST", members, { userId: kid.id, role: "MEMBER" })).status).toBe(409); // a member already, as before
    const promoted = await call(owner, "PATCH", `${members}/${kid.id}`, { role: "OWNER" });
    expect(promoted.status).toBe(409);
    expect(JSON.stringify(promoted.body)).not.toMatch(/clos(ed|ure)/i);

    // A row from before (or written by hand): the only open owner still cannot leave.
    await db.companyMember.updateMany({ where: { companyId: seed.companyId, userId: kid.id }, data: { role: "OWNER" } });
    expect((await call(owner, "PATCH", `${members}/${owner.id}`, { role: "MEMBER" })).status).toBe(409);
    expect((await call(owner, "DELETE", `${members}/${owner.id}`)).status).toBe(409);
    // The closed owner can be taken down, because an open one stays.
    expect((await call(owner, "PATCH", `${members}/${kid.id}`, { role: "MEMBER" })).status).toBe(200);
    await db.companyMember.updateMany({ where: { companyId: seed.companyId, userId: kid.id }, data: { role: "OWNER" } });
    // Switch off: as before this change.
    vi.stubEnv("ACCOUNT_CLOSURE", "false");
    expect((await name(kid)).status).toBe(200);
    expect((await call(owner, "PATCH", `${members}/${owner.id}`, { role: "MEMBER" })).status).toBe(200);
  }, 60_000);
});
