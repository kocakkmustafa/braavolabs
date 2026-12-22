/**
 * GOZ-10 (BRA-395), whole path with the switch ON: HTTP route -> auth -> agent
 * loop -> transport gate -> real PostgreSQL, as the schema owner and as the
 * restricted runtime role `aicos_app` (TEST_RUNTIME_DATABASE_URL). Only the
 * network fetch, Redis and the key material are synthetic: no request leaves
 * the process, nothing is spent.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import jwt from "jsonwebtoken";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { BUILTIN_SUITES } from "../suites";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/ssrf", async original => ({
  ...await original<typeof import("../../../lib/ssrf")>(), safeExternalFetch: dispatch,
}));
vi.mock("../../../lib/redis", () => ({ redis: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), get: vi.fn(async () => null), set: vi.fn(), on: vi.fn() } }));
vi.mock("../../../lib/encryption", async original => ({
  ...await original<typeof import("../../../lib/encryption")>(), decryptForTenant: () => "synthetic-key",
}));

const SUITE = BUILTIN_SUITES[0];
const JUDGE_MODEL = "gpt-oss-120b";
type Sent = { model: string; messages: { role: string; content: string }[]; reasoning_effort?: string };
/** Requests in order, as they would have reached the provider. */
let sent: Sent[] = [];
let respond: (body: Sent) => Response | Promise<Response>;
const isJudge = (b: Sent) => b.messages.some(m => m.content.includes("impartial grader"));
const reply = (b: Sent, content: string, extra: Record<string, unknown> = {}) => new Response(JSON.stringify({
  model: b.model, choices: [{ message: { content }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 50 }, ...extra,
}), { status: 200, headers: { "content-type": "application/json" } });
/** The "analyst" role answers better than no role. */
const honest = (b: Sent) => isJudge(b)
  ? reply(b, // The note is cut in the middle of the emoji and carries a NUL: both must still be stored.
      JSON.stringify({ score: b.messages.at(-1)!.content.includes("GOOD") ? 9 : 4, notes: "\u0000" + "x".repeat(398) + "\u{1F600}" }))
  : reply(b, b.messages[0].content.includes('"analyst"') ? "GOOD answer" : "plain answer");

describe.skipIf(!hasTestDb)("customer evaluations on their own key", () => {
  // Without a database the block is only collected, then skipped.
  const db = hasTestDb ? makeClient() : (undefined as never);
  const tenants: string[] = [];
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    const { benchRouter } = await import("../bench.router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/api/v1/bench", benchRouter);
    const { governanceRouter } = await import("../../governance/router");
    app.use("/api/v1/governance", governanceRouter);
    app.use(errorHandler);
    server = http.createServer(app);
    await new Promise<void>(r => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/bench`;
  });
  afterAll(async () => {
    await new Promise<void>(r => (server?.listening ? server.close(() => r()) : r()));
    await dropTenants(db, tenants);
    await db.$disconnect();
    await (await import("../../../lib/db")).prisma.$disconnect();
  });
  beforeEach(() => {
    vi.stubEnv("BENCH_TENANT_EVAL", "true");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    sent = [];
    respond = honest;
    dispatch.mockReset();
    dispatch.mockImplementation(async (_url: string, init: { body: string }) => {
      const body = JSON.parse(init.body) as Sent;
      sent.push(body);
      return respond(body);
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function tenant(opts: { role?: "ADMIN" | "MEMBER"; member?: boolean; key?: boolean } = {}) {
    const { tenantId, companyId } = await seedTenant(db, "goz10");
    tenants.push(tenantId);
    await db.company.update({ where: { id: companyId }, data: { status: "ACTIVE" } });
    const role = opts.role ?? "ADMIN";
    const user = await db.user.create({ data: { tenantId, email: `${randomUUID()}@example.test`, name: "Synthetic", passwordHash: "x", role } });
    if (opts.member !== false) await db.companyMember.create({ data: { tenantId, companyId, userId: user.id } });
    if (opts.key !== false) {
      await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: JUDGE_MODEL, encryptedApiKey: "synthetic", isDefault: true } });
    }
    const token = jwt.sign({ userId: user.id, tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const body = { companyId, suite: SUITE.slug, maxCostUsd: 1, judge: { provider: "CEREBRAS", model: JUDGE_MODEL },
      selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }, { provider: "CEREBRAS", model: JUDGE_MODEL, role: "analyst", reasoningEffort: "low" }] };
    const post = (over: Record<string, unknown> = {}) =>
      fetch(`${base}/evaluations`, { method: "POST", headers, body: JSON.stringify({ ...body, ...over }) });
    const get = (path: string) => fetch(`${base}/evaluations${path}`, { headers });
    const start = async (over: Record<string, unknown> = {}) => {
      const res = await post(over);
      expect(res.status).toBe(202);
      return (await res.json() as { evaluationId: string }).evaluationId;
    };
    const finished = async (id: string) => vi.waitFor(async () => {
      const row = await db.activityLog.findFirst({ where: { tenantId, action: "bench.evaluation.finish", resourceId: id } });
      if (!row) throw new Error("still running");
      return await (await get(`/${id}`)).json() as any;
    }, { timeout: 30_000, interval: 50 });
    return { tenantId, companyId, userId: user.id, headers, post, get, start, finished, rows: () => db.evalResult.findMany({ where: { companyId } }) };
  }

  it("runs every profile on the customer's key, scores, stores and ranks them", async () => {
    const t = await tenant();
    const id = await t.start();
    const out = await t.finished(id);
    expect(out.candidates.map((c: any) => [c.role, c.reasoningEffort, c.status, c.score])).toEqual([
      [null, null, "COMPLETED", 0.4], ["analyst", "low", "COMPLETED", 0.9]]);
    expect(out.candidates[0]).toMatchObject({ tasksDone: SUITE.tasks.length, costEstimated: false, selfJudged: true });
    expect(out.costUsd).toBeGreaterThan(0);
    expect(out.costUsd).toBeLessThan(1);
    // One wire request per answer and per verdict; the effort reaches only the profile that asked for it.
    expect(sent).toHaveLength(SUITE.tasks.length * 4);
    expect(sent.filter(b => b.reasoning_effort === "low")).toHaveLength(SUITE.tasks.length);

    const list = await (await t.get(`?companyId=${t.companyId}&suite=${SUITE.slug}`)).json() as any;
    expect(list.ranking).toHaveLength(1);
    expect(list.ranking[0].profiles.map((p: any) => [p.role, p.runs, p.lastChange])).toEqual([["analyst", 1, null], [null, 1, null]]);
    expect(list.recent.map((e: any) => e.evaluationId)).toEqual([id]);

    // Costs and judge notes are not on the list every member can read.
    const open = await fetch(`${base.replace("/bench", "/governance")}/eval-results`, { headers: t.headers });
    expect(open.status).toBe(200);
    expect(await open.json()).toEqual([]);
    // Nothing entered the public leaderboard; both decisions are on the activity log.
    expect(await db.benchRun.count({ where: { model: JUDGE_MODEL } })).toBe(0);
    expect(await db.activityLog.count({ where: { tenantId: t.tenantId, resource: "bench-evaluation", resourceId: id } })).toBe(2);
    expect((await t.rows()).every(r => r.passed && r.suite === `bench:${SUITE.slug}`)).toBe(true);
  });

  it("ranks a second run with the first and leaves out runs with another rubric", async () => {
    const t = await tenant();
    const one = { selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] };
    await t.finished(await t.start(one));
    const [first] = await t.rows();
    await db.evalResult.create({ data: { companyId: t.companyId, suite: first.suite, testName: "older", passed: true, score: 1,
      details: { ...(first.details as object), evaluationId: randomUUID(), rubricHash: "0".repeat(64) } } });
    // Unreadable rows of the same table never break the reading.
    await db.evalResult.create({ data: { companyId: t.companyId, suite: first.suite, testName: "odd", passed: true, details: "odd" } });
    respond = b => (isJudge(b) ? reply(b, '{"score": 6, "notes": "cut of') : reply(b, "answer"));
    await t.finished(await t.start(one));
    const list = await (await t.get(`?companyId=${t.companyId}&suite=${SUITE.slug}`)).json() as any;
    expect(list.olderRuns).toBe(1);
    expect(list.ranking[0].profiles).toHaveLength(1);
    expect(list.ranking[0].profiles[0].runs).toBe(2);
    expect(list.ranking[0].profiles[0].scoreMean).toBeCloseTo(0.5, 9);
    expect(list.ranking[0].profiles[0].lastChange).toBeCloseTo(0.2, 9);
  });

  it("stops before the request that could pass the cap", async () => {
    const t = await tenant();
    // Every reply uses its whole output allowance, so each request costs close to its worst case.
    respond = b => reply(b, isJudge(b) ? '{"score": 5, "notes": ""}' : "answer", { usage: { prompt_tokens: 1_000, completion_tokens: 2_048 } });
    const cap = 0.02;
    const out = await t.finished(await t.start({ maxCostUsd: cap }));
    expect(out.candidates.map((c: any) => [c.status, c.errorCode, c.score])).toEqual([["FAILED", "COST_CAP", null], ["FAILED", "COST_CAP", null]]);
    // What the synthetic provider would have billed: something ran, and it stayed inside the cap.
    const billed = sent.length * (1_000 * 0.35 + 2_048 * 0.75) / 1e6;
    expect(billed).toBeGreaterThan(0);
    expect(billed).toBeLessThanOrEqual(cap);
    expect(out.costUsd).toBeGreaterThanOrEqual(billed);
    expect(out.costUsd).toBeLessThanOrEqual(cap);
  });

  it("keeps the worst case of a failed call and never scores a missing verdict as zero", async () => {
    const t = await tenant();
    const one = { selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] };
    respond = () => new Response("busy", { status: 503 });
    const failed = await t.finished(await t.start(one));
    expect(failed.candidates[0]).toMatchObject({ status: "FAILED", errorCode: "RUN_ERROR", costEstimated: true, score: null });
    expect(failed.costUsd).toBeGreaterThan(0);
    expect(sent).toHaveLength(1); // no transport retry on the customer's money
    respond = b => reply(b, isJudge(b) ? "I cannot grade this" : "answer");
    const noVerdict = await t.finished(await t.start(one));
    expect(noVerdict.candidates[0]).toMatchObject({ status: "FAILED", errorCode: "JUDGE_ERROR", costEstimated: false, score: null });
  });

  const only = { selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] };

  it("never scores a cut or empty answer", async () => {
    const t = await tenant();
    for (const [content, finish_reason] of [["half an ans", "length"], ["", "stop"]]) {
      sent = [];
      respond = b => (isJudge(b) ? honest(b) : reply(b, content, { choices: [{ message: { content }, finish_reason }] }));
      expect((await t.finished(await t.start(only))).candidates[0]).toMatchObject({ status: "FAILED", errorCode: "OUTPUT_LIMIT", score: null });
      expect(sent).toHaveLength(1);
    }
  });

  it("does not guess an off-scale or cut verdict, and reads a score given as text", async () => {
    const t = await tenant();
    for (const [verdict, code] of [['{"score": 85}', "JUDGE_ERROR"], ['{"score": 1', "JUDGE_ERROR"], ['{"score": -2}', "JUDGE_ERROR"], ['{"criteria": [{"score": 3}, {"score": 4}]}', "JUDGE_ERROR"], ['{"score": "8"}', null]] as const) {
      respond = b => reply(b, isJudge(b) ? verdict : "answer");
      const c = (await t.finished(await t.start(only))).candidates[0];
      expect([verdict, c.errorCode, c.score]).toEqual([verdict, code, code ? null : 0.8]);
    }
  });

  it("keeps the worst case when usage is missing or another model answers", async () => {
    vi.stubEnv("RUN_COST_ATTRIBUTION", "true");
    const t = await tenant();
    respond = b => (isJudge(b) ? honest(b) : reply(b, "answer", { usage: { completion_tokens: 50 } }));
    expect((await t.finished(await t.start(only))).candidates[0]).toMatchObject({ status: "COMPLETED", costEstimated: true });
    respond = b => reply(b, "answer", { model: "gpt-4o" });
    const other = await t.finished(await t.start(only));
    expect(other.candidates[0]).toMatchObject({ status: "FAILED", errorCode: "RUN_ERROR", costEstimated: true });
  });

  it("ranks over all runs, not only the newest page", async () => {
    const t = await tenant();
    await t.finished(await t.start(only));
    const [{ id: _id, createdAt: _at, runId: _run, details, ...row }] = await t.rows();
    await db.evalResult.createMany({ data: Array.from({ length: 449 }, () => ({ ...row, details: { ...(details as object), evaluationId: randomUUID() } })) });
    const list = await (await t.get(`?companyId=${t.companyId}&suite=${SUITE.slug}`)).json() as any;
    expect(list.ranking[0].profiles[0].runs).toBe(450);
  });

  it("does not run for a company that is not active, and stops when it is paused or the person is demoted", async () => {
    const t = await tenant();
    const { tenantId, companyId, userId } = t;
    await db.company.update({ where: { id: companyId }, data: { status: "PAUSED" } });
    expect((await t.post()).status).toBe(409);
    for (const change of [
      () => db.company.update({ where: { id: companyId }, data: { status: "PAUSED" } }),
      () => db.user.update({ where: { id: userId }, data: { role: "MEMBER" } }),
    ]) {
      await db.company.update({ where: { id: companyId }, data: { status: "ACTIVE" } });
      sent = [];
      respond = async b => { if (sent.length === 1) await change(); return honest(b); };
      const id = await t.start(only);
      await vi.waitFor(async () => expect(await db.activityLog.count({ where: { tenantId, action: "bench.evaluation.finish", resourceId: id } })).toBe(1), { timeout: 30_000 });
      expect(sent).toHaveLength(1);
      const row = (await t.rows()).find(r => (r.details as { evaluationId: string }).evaluationId === id)!;
      expect(row.details).toMatchObject({ status: "FAILED", errorCode: "STOPPED" });
    }
  });

  it("stops spending when the key or the membership goes away", async () => {
    const one = { selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] };
    const a = await tenant();
    respond = async b => { if (sent.length === 1) await db.userAIConfig.deleteMany({ where: { tenantId: a.tenantId } }); return honest(b); };
    expect((await a.finished(await a.start(one))).candidates[0]).toMatchObject({ status: "FAILED", errorCode: "NO_KEY" });
    expect(sent).toHaveLength(1);

    const b = await tenant();
    sent = [];
    respond = async x => { if (sent.length === 1) await db.companyMember.deleteMany({ where: { tenantId: b.tenantId } }); return honest(x); };
    const id = await b.start(one);
    await vi.waitFor(async () => expect(await db.activityLog.count({ where: { action: "bench.evaluation.finish", resourceId: id } })).toBe(1), { timeout: 30_000 });
    expect(sent).toHaveLength(1);
    expect((await b.rows())[0].details).toMatchObject({ status: "FAILED", errorCode: "STOPPED" });
    expect((await b.get(`/${id}`)).status).toBe(404);
  });

  it("refuses before any request: no own key, unpriced or unbounded model, effort, budget", async () => {
    // A platform key in the environment must never help out.
    vi.stubEnv("CEREBRAS_API_KEY", "platform-synthetic");
    const none = await tenant({ key: false });
    expect((await none.post()).status).toBe(409);
    const t = await tenant();
    const sel = (s: Record<string, unknown>) => ({ selections: [s] });
    await db.userAIConfig.create({ data: { tenantId: t.tenantId, provider: "GOOGLE", model: "gemini", encryptedApiKey: "synthetic" } });
    await db.userAIConfig.create({ data: { tenantId: t.tenantId, provider: "ANTHROPIC", model: "claude-haiku-5-5", encryptedApiKey: "synthetic" } });
    const refusal = async (s: Record<string, unknown>) => {
      const res = await t.post(sel(s));
      return [res.status, /cannot be limited|does not support a reasoning/.exec(await res.text())?.[0]];
    };
    const unbounded = [409, "cannot be limited"];
    expect(await refusal({ provider: "CEREBRAS", model: "no-listed-price" })).toEqual(unbounded);
    // The only listed price of these names is another provider's.
    expect(await refusal({ provider: "CEREBRAS", model: "glm-4.7" })).toEqual(unbounded);
    expect(await refusal({ provider: "CEREBRAS", model: "llama-3.3-70b" })).toEqual(unbounded);
    expect(await refusal({ provider: "GOOGLE", model: "gemini-1.5-pro" })).toEqual(unbounded);
    expect(await refusal({ provider: "ANTHROPIC", model: "claude-haiku-5-5", reasoningEffort: "low" })).toEqual([409, "does not support a reasoning"]);
    // The SDK would add this server's token or use its gateway.
    for (const name of ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL"]) {
      vi.stubEnv(name, "https://gateway.example.invalid");
      expect(await refusal({ provider: "ANTHROPIC", model: "claude-haiku-5-5" })).toEqual(unbounded);
      vi.stubEnv(name, "");
    }
    await db.company.update({ where: { id: t.companyId }, data: { config: { monthlyBudgetUsd: 5 } } });
    expect((await t.post()).status).toBe(409);
    expect(dispatch).not.toHaveBeenCalled();
    expect(await t.rows()).toHaveLength(0);
  });

  it("follows the company's team model policy", async () => {
    const t = await tenant();
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: t.tenantId, companyId: t.companyId, allowed: [{ provider: "CEREBRAS", model: "other" }] }]));
    const out = await t.finished(await t.start());
    expect(out.candidates.map((c: any) => c.errorCode)).toEqual(["MODEL_NOT_ALLOWED", "MODEL_NOT_ALLOWED"]);
    expect(out.costUsd).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
    // An effort set by the policy is not the measured profile: no score under the wrong name.
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: t.tenantId, companyId: t.companyId, maxEffort: "low",
      allowed: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] }]));
    const set = await t.finished(await t.start(only));
    expect(set.candidates[0]).toMatchObject({ errorCode: "MODEL_NOT_ALLOWED", score: null });
    expect(sent).toHaveLength(1);
  });

  it("keeps companies and tenants apart", async () => {
    const [a, b] = [await tenant(), await tenant()];
    const id = await a.start({ selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] });
    await a.finished(id);
    sent = [];
    expect((await b.get(`/${id}`)).status).toBe(404);
    expect((await b.get(`?companyId=${a.companyId}&suite=${SUITE.slug}`)).status).toBe(404);
    expect((await b.post({ companyId: a.companyId })).status).toBe(404);
    const outsider = await tenant({ member: false });
    expect((await outsider.post()).status).toBe(404);
    expect((await (await tenant({ role: "MEMBER" })).post()).status).toBe(403);
    expect((await fetch(`${base}/evaluations`, { method: "POST" })).status).toBe(401);
    expect(sent).toHaveLength(0);
  });

  it("shows an evaluation whose process died as interrupted, with its possible cost", async () => {
    const t = await tenant();
    const id = await t.start({ selections: [{ provider: "CEREBRAS", model: JUDGE_MODEL }] });
    await t.finished(id);
    const [row] = await t.rows();
    await db.evalResult.update({ where: { id: row.id }, data: { passed: false, score: null,
      details: { ...(row.details as object), status: "RUNNING", heartbeatAt: "2026-01-01T00:00:00.000Z" } } });
    const out = await (await t.get(`/${id}`)).json() as any;
    expect(out.candidates[0]).toMatchObject({ status: "INTERRUPTED", costEstimated: true, score: null });
  });

  it.each([["BENCH_TENANT_EVAL"], ["PROVIDER_SPEND_CAP"]])("answers 404 while %s is off", async flag => {
    const t = await tenant();
    vi.stubEnv(flag, "false");
    for (const res of [await t.post(), await t.get(`?companyId=${t.companyId}&suite=${SUITE.slug}`), await fetch(`${base}/evaluations`)]) {
      expect(res.status).toBe(404);
    }
    expect(dispatch).not.toHaveBeenCalled();
    expect(await t.rows()).toHaveLength(0);
  });

  it("rejects a malformed request", async () => {
    const t = await tenant();
    const same = { provider: "CEREBRAS", model: JUDGE_MODEL };
    for (const bad of [{ maxCostUsd: undefined }, { maxCostUsd: 0 }, { maxCostUsd: 2 }, { suite: "nope" }, { selections: [] },
      { selections: [same, same] }, { judge: { ...same, apiKey: "x" } }, { extra: 1 }]) {
      expect((await t.post(bad)).status).toBe(400);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });
});
