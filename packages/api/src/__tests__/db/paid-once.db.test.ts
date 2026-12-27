/**
 * One press is paid once (middleware/paid-once.ts), over HTTP on a real Postgres and Redis with made-up providers: an
 * answer that got lost on the way and is asked for again is not made or paid a second time. Media generation and the
 * customer's own evaluations with their real routes, the rules of the id on a small route of its own.
 * Owner and, with TEST_RUNTIME_DATABASE_URL, `aicos_app`. Skips unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

const startEvaluation = vi.hoisted(() => vi.fn());
vi.mock("../../modules/bench/tenant-evaluation", () => ({ startEvaluation }));
// Who may use media is not the subject here (caller-grants.db.test.ts).
vi.mock("../../modules/media/media-access", async original => ({ ...await original<object>(), requireMediaAccess: async () => undefined }));

d("a paid request that arrives again is not paid again", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  let a: Seed;
  let b: Seed;
  let redis: typeof import("../../lib/redis").redis;
  let timing: { waitMs: number; pollMs: number; silentMs: number };
  const people: Record<"one" | "two" | "other", string> = { one: "", two: "", other: "" };
  const paid = vi.fn();
  const work = vi.fn();
  const network = globalThis.fetch;

  const send = async (path: string, body: unknown, { once, who = "one" }: { once?: string; who?: "one" | "two" | "other" } = {}) => {
    const res = await network(`${base}${path}${once === undefined ? "" : `?once=${once}`}`, { method: "POST",
      headers: { authorization: `Bearer ${people[who]}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, any>, headers: res.headers };
  };
  /** The request reaches the server, the answer does not reach the person. */
  const lose = async (path: string, body: unknown, once: string) => {
    const gone = new AbortController();
    const lost = network(`${base}${path}?once=${once}`, { method: "POST", signal: gone.signal,
      headers: { authorization: `Bearer ${people.one}`, "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null);
    await vi.waitFor(() => expect(paid).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    gone.abort();
    await lost;
  };

  beforeAll(async () => {
    vi.stubEnv("BENCH_TENANT_EVAL", "true");
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "paid-a");
    b = await seedTenant(db, "paid-b");
    for (const [name, seed] of [["one", a], ["two", a], ["other", b]] as const) {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId: seed.tenantId, role: "OWNER", email: `${id}@example.invalid`, emailVerifiedAt: new Date() } });
      people[name] = jwt.sign({ userId: id, tenantId: seed.tenantId, role: "OWNER" }, process.env.JWT_SECRET!, { expiresIn: "10m" });
    }
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.mediaProviderKey.create({ data: { tenantId: a.tenantId, provider: "FAL", encryptedApiKey: encryptForTenant(randomUUID(), a.tenantId) } });

    vi.stubGlobal("fetch", async (url: unknown, init?: RequestInit) => {
      if (!String(url).startsWith("https://fal.run/")) return network(url as string, init);
      paid("image");
      const n = paid.mock.calls.length;
      await new Promise(done => setTimeout(done, 300));
      return Response.json({ images: [{ url: `https://cdn.example.invalid/${n}.png`, width: 512, height: 512 }] });
    });
    startEvaluation.mockImplementation(async () => { paid("evaluation"); return { evaluationId: randomUUID() }; });

    ({ redis } = await import("../../lib/redis"));
    const once = await import("../../middleware/paid-once");
    timing = once.paidOnceTiming;
    const { authMiddleware } = await import("../../middleware/auth");
    const { errorHandler, AppError } = await import("../../middleware/error");
    const web = express();
    web.use(express.json({ limit: "1mb" }));
    web.use("/media", (await import("../../modules/media/media.router")).mediaRouter);
    web.use("/bench/evaluations", (await import("../../modules/bench/tenant-evaluation.router")).tenantEvaluationRouter);
    const own = express.Router();
    own.use(authMiddleware);
    const handler: express.RequestHandler = async (req, res, next) => {
      try {
        paid("own");
        await work(req, res);
        if (req.body.fail) throw new AppError(req.body.fail, "Made-up refusal", undefined, "MADE_UP");
        if (!req.body.large) res.status(201).json({ made: randomUUID(), text: req.body.text });
        else res.json({ made: randomUUID(), sound: "a".repeat(req.body.large) });
      } catch (err) { next(err); }
    };
    own.post("/text", once.paidOnce("test.text"), handler);
    own.post("/ids", once.paidOnce("test.ids", { idsOnly: true }), handler);
    web.use("/own", own);
    web.use(errorHandler);
    await new Promise<void>(done => { server = web.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => {
    paid.mockClear();
    work.mockReset();
    Object.assign(timing, { waitMs: 5_000, pollMs: 20, silentMs: 60_000, quietMs: 50 });
  });

  const image = { kind: "image", model: "fal-ai/flux/schnell", prompt: "A boat at sunrise", n: 1, width: 512, height: 512, acknowledgedCostUsd: 1 };
  const evaluation = () => ({ companyId: a.companyId, suite: "spend-approval", maxCostUsd: 1,
    selections: [{ provider: "ANTHROPIC", model: "model-a" }], judge: { provider: "ANTHROPIC", model: "model-b" } });
  // With the spend cap no media is made (no enforceable maximum); without it there are no evaluations.
  const spendCap = (on: boolean) => vi.stubEnv("PROVIDER_SPEND_CAP", String(on));
  const rows = (action: string) => db.activityLog.findMany({ where: { tenantId: a.tenantId, action } });

  it("P1 media: the lost answer is given again, one image is made and one is on record", async () => {
    spendCap(false);
    const once = randomUUID();
    await lose("/media/generate", image, once);
    const again = await send("/media/generate", image, { once });
    expect([again.status, again.body.error]).toEqual([200, undefined]);
    expect(again.body.result.images[0].url).toMatch(/\/1\.png$/);
    expect((await send("/media/generate", image, { once })).body).toEqual(again.body);
    expect(paid).toHaveBeenCalledTimes(1);
    expect(await db.mediaGeneration.count({ where: { tenantId: a.tenantId } })).toBe(1);
  });

  it("P2 evaluation: the second request gets the first evaluation", async () => {
    spendCap(true);
    const once = randomUUID();
    const first = await send("/bench/evaluations", evaluation(), { once });
    const again = await send("/bench/evaluations", evaluation(), { once });
    expect([first.status, again.status]).toEqual([202, 202]);
    expect(again.body).toEqual(first.body);
    expect(paid).toHaveBeenCalledTimes(1);
  });

  it("P3 without an id everything is as before: every request is carried out", async () => {
    for (const [path, body] of [["/media/generate", image], ["/bench/evaluations", evaluation()]] as const) {
      spendCap(path !== "/media/generate");
      paid.mockClear();
      const before = (await rows("paid.request")).length;
      expect((await send(path, body)).status).toBeLessThan(300);
      expect((await send(path, body)).status).toBeLessThan(300);
      expect(paid).toHaveBeenCalledTimes(2);
      expect((await rows("paid.request")).length).toBe(before);
    }
  });

  it("P4 ten arrivals at one moment: one is carried out, all get its answer", async () => {
    const once = randomUUID();
    const all = await Promise.all(Array.from({ length: 10 }, () => send("/own/text", { text: "x" }, { once })));
    expect(paid).toHaveBeenCalledTimes(1);
    expect(all.map(r => r.status)).toEqual(Array(10).fill(201));
    expect(new Set(all.map(r => r.body.made)).size).toBe(1);
    expect(all.filter(r => r.headers.get("idempotency-replayed") === "true")).toHaveLength(9);
  });

  it("P5 the id counts for its person and workspace, and only for the same content and address", async () => {
    const once = randomUUID();
    const first = await send("/own/text", { text: "x", more: 1 }, { once });
    for (const who of ["two", "other"] as const) {
      const theirs = await send("/own/text", { text: "x", more: 1 }, { once, who });
      expect(theirs.status).toBe(201);
      expect(theirs.body.made).not.toBe(first.body.made);
    }
    expect(paid).toHaveBeenCalledTimes(3);
    for (const [path, body] of [["/own/text", { text: "y", more: 1 }], ["/own/ids", { text: "x", more: 1 }]] as const) {
      const refused = await send(path, body, { once });
      expect([refused.status, refused.body.code]).toEqual([409, "REQUEST_ID_REUSED"]);
      expect(JSON.stringify(refused.body)).not.toContain(first.body.made);
    }
    // The order of the fields and the letter case of the id are not the content.
    expect((await send("/own/text", { more: 1, text: "x" }, { once: once.toUpperCase() })).body).toEqual(first.body);
    // Nor is the yes to a cost limit: the same start asked for again would otherwise be a second one.
    expect((await send("/own/text", { text: "x", more: 1, costConsent: { quoteId: "q" } }, { once })).body).toEqual(first.body);
    expect(paid).toHaveBeenCalledTimes(3);
  });

  it("P6 an id that is no single UUID is refused before anything is carried out", async () => {
    for (const once of ["", "abc", `${randomUUID()}&once=${randomUUID()}`, `${randomUUID()}x`]) {
      const refused = await send("/own/text", { text: "x" }, { once });
      expect([refused.status, refused.body.code]).toEqual([400, "REQUEST_ID_INVALID"]);
    }
    expect(paid).not.toHaveBeenCalled();
  });

  it("P7 a refusal comes back as the same refusal; a new press is a new attempt", async () => {
    const once = randomUUID();
    const first = await send("/own/text", { fail: 429 }, { once });
    const again = await send("/own/text", { fail: 429 }, { once });
    expect([first.status, first.body.code]).toEqual([429, "MADE_UP"]);
    expect([again.status, again.body]).toEqual([429, first.body]);
    expect(paid).toHaveBeenCalledTimes(1);
    await send("/own/text", { fail: 429 }, { once: randomUUID() });
    expect(paid).toHaveBeenCalledTimes(2);
  });

  it("P8 still running: said after a while, nothing is started; the answer comes later", async () => {
    timing.waitMs = 100;
    let finish = () => {};
    work.mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
    const once = randomUUID();
    const first = send("/own/text", { text: "x" }, { once });
    await vi.waitFor(() => expect(paid).toHaveBeenCalledTimes(1));
    const early = await send("/own/text", { text: "x" }, { once });
    expect([early.status, early.body.code, early.headers.get("retry-after")]).toEqual([409, "REQUEST_RUNNING", "5"]);
    finish();
    const made = await first;
    expect((await send("/own/text", { text: "x" }, { once })).body).toEqual(made.body);
    expect(paid).toHaveBeenCalledTimes(1);
  });

  it("P9 the server stopped in the middle: the person hears that it may have been paid", async () => {
    timing.silentMs = 50;
    timing.waitMs = 100;
    let finish = () => {};
    work.mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
    const once = randomUUID();
    const first = send("/own/text", { text: "x" }, { once });
    await vi.waitFor(async () => expect(await redis.keys("paid-once:running:*")).toHaveLength(1));
    await redis.del(await redis.keys("paid-once:running:*"));
    await new Promise(done => setTimeout(done, 80));
    const again = await send("/own/text", { text: "x" }, { once });
    expect([again.status, again.body.code]).toEqual([409, "REQUEST_OUTCOME_UNKNOWN"]);
    expect(again.body.error).toMatch(/may have been paid/);
    expect(paid).toHaveBeenCalledTimes(1);
    finish();
    await first;
  });

  it("P10 the answer is no longer held: said as done and paid; ids and refusals outlive Redis", async () => {
    const [text, id, refusal] = [randomUUID(), randomUUID(), randomUUID()];
    await send("/own/text", { text: "x" }, { once: text });
    const kept = await send("/own/ids", { text: "x" }, { once: id });
    await send("/own/text", { fail: 422 }, { once: refusal });
    const held = await redis.keys("paid-once:result:*");
    for (const key of held) expect(await redis.ttl(key)).toBeGreaterThan(0);
    await redis.del(held);
    const gone = await send("/own/text", { text: "x" }, { once: text });
    expect([gone.status, gone.body.code]).toEqual([409, "REQUEST_RESULT_GONE"]);
    expect((await send("/own/ids", { text: "x" }, { once: id })).body).toEqual(kept.body);
    const refused = await send("/own/text", { fail: 422 }, { once: refusal });
    expect([refused.status, refused.body]).toEqual([422, { error: "The first request ended with an error. Its words are no longer held.", code: "MADE_UP" }]);
    expect(paid).toHaveBeenCalledTimes(3);
  });

  it("P11 large answers share a few places and never pile up", async () => {
    const once = Array.from({ length: 12 }, () => randomUUID());
    const first: Record<string, any>[] = [];
    for (const id of once) first.push((await send("/own/text", { large: 400_000 }, { once: id })).body);
    expect((await redis.keys("paid-once:large:*")).length).toBeLessThanOrEqual(4);
    expect((await send("/own/text", { large: 400_000 }, { once: once[11] })).body).toEqual(first[11]);
    for (let i = 0; i < 11; i++) {
      const again = await send("/own/text", { large: 400_000 }, { once: once[i] });
      if (again.status === 200) expect(again.body).toEqual(first[i]);
      else expect(again.body.code).toBe("REQUEST_RESULT_GONE");
    }
    expect(paid).toHaveBeenCalledTimes(12);
  }, 30_000);

  it("P12 no text of the request or the answer and no usable id is on record", async () => {
    const once = randomUUID();
    const text = `words-${randomUUID()}`;
    await send("/own/text", { text }, { once });
    const log = JSON.stringify([...await rows("paid.request"), ...await rows("paid.request.end")]);
    expect(log).not.toContain(text);
    expect(log).not.toContain(once);
    for (const key of await redis.keys("paid-once:result:*")) expect(await redis.get(key)).not.toContain(text);
  });

  it("P14 a full Redis, or one that lost its data, does not make running work look interrupted", async () => {
    timing.silentMs = 50;
    timing.waitMs = 100;
    let finish = () => {};
    work.mockImplementationOnce(() => new Promise<void>(done => { finish = done; }));
    const once = randomUUID();
    const full = vi.spyOn(redis, "set").mockRejectedValue(new Error("OOM command not allowed"));
    const first = send("/own/text", { text: "x" }, { once });
    try {
      await vi.waitFor(() => expect(paid).toHaveBeenCalledTimes(1));
      await new Promise(done => setTimeout(done, 80));
      expect((await send("/own/text", { text: "x" }, { once })).body.code).toBe("REQUEST_RUNNING");
      // Room again shortly before the end of the wait: the next sign of life is not due yet.
      Object.assign(timing, { waitMs: 500, quietMs: 400 });
      setTimeout(() => full.mockRestore(), 250);
      expect((await send("/own/text", { text: "x" }, { once })).body.code).toBe("REQUEST_RUNNING");
    } finally { full.mockRestore(); }
    timing.waitMs = 600;
    setTimeout(() => void redis.keys("paid-once:running:*").then(() => redis.set(`paid-once:running:${rowOf}`, "1", "EX", 60)), 200);
    const { id: rowOf } = await db.activityLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: "paid.request" }, orderBy: { createdAt: "desc" } });
    expect((await send("/own/text", { text: "x" }, { once })).body.code).toBe("REQUEST_RUNNING");
    finish();
    await first;
  });

  it("P15 every answer that belongs to the id says so, a refusal from before it does not", async () => {
    const once = randomUUID();
    const mark = async (body: unknown, id: string) => (await send("/own/text", body, { once: id })).headers.get("idempotency-replayed");
    expect([await mark({ fail: 422 }, once), await mark({ fail: 422 }, once)]).toEqual(["false", "true"]);
    expect(await mark({ text: "y" }, once)).toBeNull(); // another content: not its answer
    expect(await mark({ text: "x" }, "no-id")).toBeNull();
  });

  it("P13 Redis away: the work is done once and the repeat pays nothing", async () => {
    const down = (["set", "get", "exists", "del"] as const).map(name => vi.spyOn(redis, name).mockImplementation((() => new Promise(() => {})) as never));
    try {
      const once = randomUUID();
      expect((await send("/own/text", { text: "x" }, { once })).status).toBe(201);
      expect((await send("/own/text", { text: "x" }, { once })).body.code).toBe("REQUEST_RESULT_GONE");
      expect(paid).toHaveBeenCalledTimes(1);
    } finally { for (const command of down) command.mockRestore(); }
  }, 20_000);
});
