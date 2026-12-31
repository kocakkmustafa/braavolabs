// MAL-01: research, compare and chat calls outside a run are held against the
// budgets (spend_session_holds) with PROVIDER_SPEND_CAP on, over the real
// routes, agent loop, transport gate and PostgreSQL. Synthetic provider only:
// the network fetch is mocked, nothing leaves the process.
import { randomUUID } from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import { settledMicros, worstCaseMicros } from "../../modules/spend-cap/route-policy";

bindEnvToTestDb();
const dispatch = vi.hoisted(() => vi.fn());
const who = vi.hoisted(() => ({ auth: { tenantId: "", userId: "", role: "MEMBER" } }));
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: dispatch }));
vi.mock("../../middleware/auth", async original => ({ ...await original<typeof import("../../middleware/auth")>(),
  authMiddleware: (req: { auth?: unknown }, _res: unknown, next: () => void) => {
    req.auth = { ...who.auth }; void runWithTenant(who.auth.tenantId, async () => next());
  } }));
vi.mock("../../middleware/rateLimit", async original => ({ ...await original<typeof import("../../middleware/rateLimit")>(),
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));

const MODEL = "deepseek-chat";
const ANSWER = JSON.stringify({ answer: "This is a complete and careful answer to the question.", confidence: 0.95 });
const reply = (over: { model?: string; status?: number; usage?: unknown; content?: string } = {}) => async () => (over.status ?? 200) === 200
  ? new Response(JSON.stringify({ model: over.model ?? MODEL, choices: [{ message: { content: over.content ?? ANSWER }, finish_reason: "stop" }],
    usage: "usage" in over ? over.usage : { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } })
  : new Response("no", { status: over.status });
const PRICE = settledMicros(MODEL, 30, 10)!;

describe.skipIf(!hasTestDb)("MAL-01 calls without a run under the cap", () => {
  let db: ReturnType<typeof makeClient>;
  let server: import("node:http").Server;
  const tenants: string[] = [];
  beforeAll(async () => {
    db = makeClient();
    const { researchRouter } = await import("../../modules/research/research.router");
    const { usageReportRouter } = await import("../../modules/spend-cap/usage-report-router");
    const { errorHandler } = await import("../../middleware/error");
    server = express().use(express.json()).use("/research", researchRouter).use("/spend", usageReportRouter).use(errorHandler).listen(0);
  });
  afterAll(async () => { server.close(); await dropTenants(db, tenants); await db.$disconnect(); });
  beforeEach(() => {
    for (const flag of ["PROVIDER_SPEND_CAP", "WORK_SESSIONS", "RUN_RECEIPT_USAGE"]) vi.stubEnv(flag, "true");
    dispatch.mockReset().mockImplementation(reply());
  });
  afterEach(() => vi.unstubAllEnvs());

  async function world(budgetUsd: { tenant?: number; company?: number } = {}, provider: { name: "DEEPSEEK" | "GOOGLE" | "OPENAI"; model: string } = { name: "DEEPSEEK", model: MODEL }) {
    const seed = await seedTenant(db, "mal01s");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    if (budgetUsd.tenant !== undefined) await db.tenant.update({ where: { id: tenantId }, data: { monthlyBudgetUsd: budgetUsd.tenant } });
    if (budgetUsd.company !== undefined) await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: budgetUsd.company } } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: provider.name, model: provider.model, isDefault: true,
      encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
    const person = async (role: string) => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role: role as never } });
      await db.companyMember.create({ data: { tenantId, companyId, userId: id } });
      return id;
    };
    const memberId = await person("MEMBER"), adminId = await person("ADMIN");
    const call = async (method: string, path: string, body?: unknown, admin = false) => {
      who.auth = { tenantId, userId: admin ? adminId : memberId, role: admin ? "ADMIN" : "MEMBER" };
      const res = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
        method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: res.status, body: await res.json().catch(() => null) as Record<string, never> };
    };
    return { ...seed, memberId, adminId, call,
      chat: (over: Record<string, unknown> = {}) => call("POST", "/research/cascade", { prompt: "hello", companyId, ...over }),
      holds: () => db.spendSessionHold.findMany({ where: { tenantId }, orderBy: { createdAt: "asc" } }),
      events: (action: string) => db.activityLog.findMany({ where: { tenantId, action } }) };
  }
  type World = Awaited<ReturnType<typeof world>>;
  const session = (w: World, over: Record<string, unknown> = {}) => ({ kind: "research" as const, id: randomUUID(), companyId: w.companyId, ...over });
  const loop = async (w: World, callSession?: ReturnType<typeof session>, model = MODEL, provider: "DEEPSEEK" | "GOOGLE" = "DEEPSEEK") => {
    const { runAgentLoop } = await import("../../modules/agent/claude");
    return runAgentLoop({ systemPrompt: "test", userMessage: "hello", toolNames: [], maxTurns: 1, maxTokens: 1_000, tenantId: w.tenantId,
      aiConfigOverride: { provider, model, apiKey: randomUUID() }, overrideSource: "byok-default", ...(callSession ? { callSession } : {}) });
  };
  const usage = async (w: World) => {
    const { tenantTx } = await import("../../lib/db");
    const { clientUsage } = await import("../../lib/usage-report-store");
    const n = new Date();
    return runWithTenant(w.tenantId, () => tenantTx(tx => clientUsage(tx, w.tenantId, { companyId: w.companyId, projectId: "", agentId: "", runId: "" },
      new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)))));
  };

  it("sends a chat call under a company budget, holds it, settles it, and matches it with the chat ledger", async () => {
    const w = await world({ company: 5 });
    const { body: { id } } = await w.call("POST", "/research/conversations", {});
    const answer = await w.chat({ conversationId: id });
    expect(answer.status).toBe(200);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const [hold, ...none] = await w.holds();
    expect(none).toEqual([]);
    expect(hold).toMatchObject({ sessionKind: "cascade", state: "settled", actual: PRICE, companyId: w.companyId, userId: w.memberId, payer: "tenant" });
    expect(hold.callId).toMatch(/^cv_/);
    expect(await usage(w)).toMatchObject({ tenant: PRICE, company: PRICE, unknownCostCalls: 0 });
    await w.call("POST", `/research/conversations/${id}/close`, {});
    const read = () => w.call("GET", `/research/conversations/${id}/usage`);
    expect((await read()).body).toMatchObject({ status: "matched", totalMicroUsd: PRICE.toString(), calls: 1 });
    // The two records of one call disagree: no amount is shown.
    const { matchConversationCalls } = await import("../../modules/research/conversation-usage");
    const row = { state: "settled", actualMicros: PRICE, inputTokens: 30n, outputTokens: 10n };
    for (const wrong of [{ state: "settled", actual: PRICE + 1n }, { state: "open", actual: null }, { state: "cancelled", actual: null }]) {
      expect(matchConversationCalls("c", true, [{ ...row, hold: wrong }])).toMatchObject({ status: "unknown", reason: "unreadable" });
    }
    expect((await w.events("session.hold.reserve")).map(e => e.actor)).toEqual([w.memberId]);
  }, 60_000);

  it("counts the written and the read part of the prompt once: hold, chat ledger and answer name one amount", async () => {
    const w = await world({ company: 5 }, { name: "OPENAI", model: "gpt-6-sol" });
    const ask = async (usage: unknown) => {
      dispatch.mockReset().mockImplementation(reply({ model: "gpt-6-sol", usage }));
      const { body: { id } } = await w.call("POST", "/research/conversations", {});
      const answer = await w.chat({ conversationId: id });
      await w.call("POST", `/research/conversations/${id}/close`, {});
      return { cost: answer.body.totalCostUsd, hold: (await w.holds()).at(-1)!, ledger: (await w.call("GET", `/research/conversations/${id}/usage`)).body };
    };
    const details = (cache_write_tokens: number, cached_tokens: number) => ({ prompt_tokens: 1_200, completion_tokens: 10,
      prompt_tokens_details: { cache_write_tokens, cached_tokens } });
    // $2.50 written, $0.20 read, $2 the rest, $10 out.
    const one = await ask(details(1_000, 100));
    expect(one.hold).toMatchObject({ state: "settled", actual: 2_500n + 20n + 200n + 100n });
    expect(one.ledger).toMatchObject({ status: "matched", totalMicroUsd: "2820", calls: 1, tokens: { inputTokens: "1200", outputTokens: "10" } });
    expect(one.cost).toBe(0.00282);
    // The close keeps what the amount was made of.
    expect((await w.events("session.hold.settle")).map(e => e.details)).toMatchObject([
      { actualMicros: "2820", inputTokens: 1_200, outputTokens: 10, cacheWriteTokens: 1_000, cacheReadTokens: 100 }]);
    // Counts that contradict each other: the whole prompt as written, the same amount in all three.
    const odd = await ask(details(1_000, 900));
    expect(odd.hold).toMatchObject({ state: "settled", actual: 3_000n + 100n });
    expect(odd.ledger).toMatchObject({ status: "matched", totalMicroUsd: "3100" });
    expect(odd.cost).toBe(0.0031);
  }, 60_000);

  it("asks once under a turn limit of one, and returns that one turn or none: chat and evaluation read its parts", async () => {
    const w = await world({ company: 5 }, { name: "OPENAI", model: "gpt-6-sol" });
    const answer = (message: unknown, finish_reason: string) => async () => new Response(JSON.stringify({ model: "gpt-6-sol", choices: [{ message, finish_reason }],
      usage: { prompt_tokens: 1_200, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 1_000 } } }), { status: 200, headers: { "content-type": "application/json" } });
    const { runAgentLoop } = await import("../../modules/agent/claude");
    const once = () => runAgentLoop({ systemPrompt: "test", userMessage: "hello", toolNames: [], maxTurns: 1, maxTokens: 1_000, tenantId: w.tenantId,
      aiConfigOverride: { provider: "OPENAI", model: "gpt-6-sol", apiKey: randomUUID() }, overrideSource: "byok-default", callSession: session(w) });
    dispatch.mockReset().mockImplementation(answer({ content: "done" }, "stop"));
    const result = await once();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(result.turns).toHaveLength(1);
    expect(result).toMatchObject({ totalInputTokens: 1_200, turns: [{ inputTokens: 1_200, cacheReadTokens: 1_000 }] });
    // A tool nobody offered: refused after the answer, not asked again, and the paid call is settled at its parts.
    dispatch.mockReset().mockImplementation(answer({ content: "", tool_calls: [{ id: "t1", type: "function", function: { name: "none", arguments: "{}" } }] }, "tool_calls"));
    await expect(once()).rejects.toThrow(/not allowed/);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await w.holds()).toMatchObject([1, 2].map(() => ({ state: "settled", actual: 400n + 200n + 100n })));
  }, 60_000);

  it("names what the client must do: a budget that is reached is 402, a missing company 409, a foreign company 404", async () => {
    const w = await world({ company: 0 });
    const other = await world();
    expect(await w.chat()).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED", details: { scope: "company" } } });
    expect(await w.chat({ companyId: undefined })).toMatchObject({ status: 409, body: { code: "SPEND_COMPANY_NEEDED" } });
    expect(await w.chat({ companyId: other.companyId })).toMatchObject({ status: 404, body: { code: "SPEND_COMPANY_UNKNOWN" } });
    expect(dispatch).not.toHaveBeenCalled();
    expect(await w.holds()).toEqual([]);
    // With a tenant budget only, a chat without a company is held against the tenant.
    const t = await world({ tenant: 5 });
    expect((await t.chat({ companyId: undefined })).status).toBe(200);
    expect(await t.holds()).toMatchObject([{ companyId: null, state: "settled" }]);
  }, 60_000);

  it("keeps the paid first answer when the budget has no room for the second model", async () => {
    const w = await world({ company: 0.05 });
    const { encryptForTenant } = await import("../../lib/encryption");
    // The dearer second model does not fit in what is left.
    await db.userAIConfig.create({ data: { tenantId: w.tenantId, provider: "OPENAI", model: "gpt-4-turbo", isDefault: false, fallbackOrder: 1,
      encryptedApiKey: encryptForTenant(randomUUID(), w.tenantId) } });
    const answer = await w.chat({ secondOpinion: true });
    expect(answer).toMatchObject({ status: 200, body: { answer: "This is a complete and careful answer to the question.", stoppedReason: "budget-cap" } });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(await w.holds()).toMatchObject([{ state: "settled", actual: PRICE }]);
    expect((await w.events("session.call.refused")).map(e => (e.details as { reason: string }).reason)).toEqual(["company"]);
  }, 60_000);

  it("changes nothing while the cap is off, not even for a company that does not exist", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    const w = await world({ company: 0 });
    expect((await w.chat()).status).toBe(200);
    expect((await w.chat({ companyId: undefined })).status).toBe(200);
    expect(await w.holds()).toEqual([]);
    expect(await db.spendFence.count({ where: { tenantId: w.tenantId } })).toBe(0);
  }, 60_000);

  it("holds every model call of a compare under its session, also with no budget, so a budget set later sees them", async () => {
    const w = await world();
    dispatch.mockReset().mockImplementation(reply({ content: "Both are fine; the first one is cheaper." }));
    const { status, body } = await w.call("POST", "/research/compare", { companyId: w.companyId, query: "which one is better" });
    expect(status).toBe(201);
    await vi.waitFor(async () => expect((await db.webResearchSession.findUnique({ where: { id: body.id } }))?.status).toBe("COMPLETED"), { timeout: 20_000 });
    // One candidate and the synthesis.
    expect(await w.holds()).toMatchObject([1, 2].map(() => ({ sessionKind: "compare", sessionId: body.id, userId: w.memberId, state: "settled", actual: PRICE })));
    await db.company.update({ where: { id: w.companyId }, data: { config: { monthlyBudgetUsd: 0.01 } } });
    expect((await usage(w)).company).toBe(PRICE * 2n);
  }, 60_000);

  it("lets parallel calls take exactly the free room", async () => {
    const w = await world();
    const { measureCall } = await import("../../modules/spend-cap/route-policy");
    const bound = measureCall({ system: "s", messages: [{ role: "user", content: "x" }], maxOutputTokens: 100_000 });
    const max = worstCaseMicros(MODEL, bound)!;
    await db.tenant.update({ where: { id: w.tenantId }, data: { monthlyBudgetUsd: Math.ceil(Number(max * 2n) / 1e4) / 100 } });
    const { holdSessionCall } = await import("../../lib/session-call-hold");
    const taken = await Promise.allSettled(Array.from({ length: 6 }, () => holdSessionCall(w.tenantId, session(w), { provider: "DEEPSEEK", model: MODEL, bound })));
    expect(taken.filter(t => t.status === "fulfilled")).toHaveLength(2);
    expect(taken.filter(t => t.status === "rejected").map(t => (t as PromiseRejectedResult).reason.reason)).toEqual(Array(4).fill("tenant"));
  }, 60_000);

  it("closes at the maximum whenever the charge is not certain, and cancels only a proven no-charge", async () => {
    const w = await world({ tenant: 50 });
    const run = async (mock: () => Promise<Response>, model?: string, provider?: "GOOGLE") => {
      dispatch.mockReset().mockImplementation(mock);
      await loop(w, session(w), model, provider).catch(() => undefined);
      return (await w.holds()).at(-1)!;
    };
    const lost = await run(reply({ status: 503 }));
    expect(lost).toMatchObject({ state: "settled", actual: lost.maximum });
    const gone = await run(async () => { throw new Error("socket hang up"); });
    expect(gone).toMatchObject({ state: "settled", actual: gone.maximum });
    const silent = await run(reply({ usage: undefined }));
    expect(silent).toMatchObject({ state: "settled", actual: silent.maximum });
    expect(await run(reply({ status: 401 }))).toMatchObject({ state: "cancelled", actual: null });
    // The provider names the model that answered only while its answer is recorded (RUN_COST_ATTRIBUTION).
    vi.stubEnv("RUN_COST_ATTRIBUTION", "true");
    for (const over of [{ model: "deepseek-chat-2027-01-01" }, { usage: { prompt_tokens: 30, completion_tokens: 0 } }]) {
      const doubt = await run(reply(over));
      expect(doubt).toMatchObject({ state: "settled", actual: doubt.maximum });
    }
    // Another model answered. A dearer one counts at its own price, a cheaper one at the maximum.
    const cheap = await run(reply({ model: "gpt-4o-mini" }));
    expect(cheap).toMatchObject({ state: "settled", actual: cheap.maximum });
    const dear = await run(reply({ model: "claude-opus-5-5", usage: { prompt_tokens: 100_000, completion_tokens: 1_000 } }));
    expect(dear.actual).toBe(settledMicros("claude-opus-5-5", 100_000, 1_000));
    // The row names the model whose price the amount is.
    expect((await w.events("budget.session.overrun")).map(e => e.details)).toMatchObject([
      { answeredModel: "claude-opus-5-5", inputTokens: 100_000, outputTokens: 1_000, actualMicros: dear.actual!.toString() }]);
    expect((await db.spendFence.findUnique({ where: { tenantId: w.tenantId } }))?.halted).toBe(false);
    expect(await w.events("session.hold.settled-worst-case")).toHaveLength(7);
  }, 60_000);

  it("counts a Gemini answer at its maximum: its thinking tokens are not reported", async () => {
    const w = await world({ tenant: 50 }, { name: "GOOGLE", model: "gemini-1.5-pro" });
    const { settleSessionCall, holdSessionCall } = await import("../../lib/session-call-hold");
    const hold = await holdSessionCall(w.tenantId, session(w), { provider: "GOOGLE", model: "gemini-1.5-pro",
      bound: { inputBytes: 100, messageCount: 1, maxOutputTokens: 100 } });
    await settleSessionCall(hold, { provider: "GOOGLE", model: "gemini-1.5-pro", inputTokens: 5, outputTokens: 5 } as never);
    expect(await w.holds()).toMatchObject([{ state: "settled", actual: hold.maximum }]);
  }, 60_000);

  it("refuses a model without a price under a budget; without one it sends and writes the unknown cost down", async () => {
    const strict = await world({ tenant: 50 });
    await expect(loop(strict, session(strict), "deepseek-v9-preview")).rejects.toThrow(/price-unknown/);
    expect(dispatch).not.toHaveBeenCalled();
    const free = await world();
    dispatch.mockReset().mockImplementation(reply({ model: "deepseek-v9-preview" }));
    await loop(free, session(free), "deepseek-v9-preview");
    expect(await free.holds()).toEqual([]);
    expect((await free.events("session.call.cost-unknown")).map(e => e.details)).toMatchObject([{ inputTokens: 30, outputTokens: 10, model: "deepseek-v9-preview" }]);
  }, 60_000);

  it("still refuses a call that names no session under a budget, and one a run with its own budget started", async () => {
    const w = await world({ tenant: 50 });
    await expect(loop(w)).rejects.toThrow(/budget requires a governed run/);
    const free = await world();
    const runId = await seedRun(db, free, "RUNNING");
    const step = await db.runStep.create({ data: { runId, name: "s", stepIndex: 0, reasoning: "", status: "RUNNING" } });
    await loop(free, session(free, { runStepId: step.id }));
    await db.run.update({ where: { id: runId }, data: { budgetUsd: 1 } });
    await expect(loop(free, session(free, { runStepId: step.id }))).rejects.toThrow(/run-budget/);
    await expect(loop(free, session(free, { runStepId: randomUUID() }))).rejects.toThrow(/run-budget/);
    // A paused company spends nothing, a stopped tenant neither.
    await db.company.update({ where: { id: free.companyId }, data: { status: "PAUSED" } });
    await expect(loop(free, session(free))).rejects.toThrow(/company-inactive/);
    await db.spendFence.update({ where: { tenantId: free.tenantId }, data: { halted: true } });
    await expect(loop(free, session(free, { companyId: undefined }))).rejects.toThrow(/halted/);
    expect(dispatch).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("a Stop is said as a Stop, also when a budget would refuse the call", async () => {
    vi.stubEnv("GOVERNANCE_SCOPE_STOP", "true");
    const w = await world({ company: 0 });
    expect(await w.chat()).toMatchObject({ status: 402, body: { code: "SPEND_STOPPED" } });
    const stop = await db.activityLog.create({ data: { tenantId: w.tenantId, actor: w.adminId, action: "governance.global_stop",
      resource: "company", resourceId: w.companyId, details: { reason: "drill" } } });
    expect(await w.chat()).toMatchObject({ status: 409, body: { error: "Global stop is engaged (company)" } });
    // The refusal is the Stop's: nothing is written down as refused by a budget.
    expect(await w.events("session.call.refused")).toHaveLength(1);
    await db.activityLog.update({ where: { id: stop.id }, data: { resource: "tenant", resourceId: w.tenantId } });
    await expect(runWithTenant(w.tenantId, () => loop(w))).rejects.toThrow("Global stop is engaged (tenant)");
    expect(dispatch).not.toHaveBeenCalled();
  }, 60_000);

  it("the sweep closes what a crash left open, and a client's report never takes a server call's place", async () => {
    const w = await world({ tenant: 50 });
    const { holdSessionCall } = await import("../../lib/session-call-hold");
    const { sweepSessionHolds } = await import("../../lib/session-hold-store");
    const hold = await holdSessionCall(w.tenantId, session(w, { userId: w.memberId }), { provider: "DEEPSEEK", model: MODEL,
      bound: { inputBytes: 100, messageCount: 1, maxOutputTokens: 100 } });
    const report = { version: "client-usage-report.v1", callId: hold.callId, route: "tenant-key", provider: "DEEPSEEK", model: MODEL,
      inputTokens: 1, outputTokens: 1, reportedAt: new Date().toISOString(), scope: { companyId: w.companyId } };
    expect((await w.call("POST", "/spend/usage-reports", report)).status).toBe(409);
    // It decides whether the hourly tick sweeps while the cap is off (hold-settlement.ts).
    const { anyOpenHold } = await import("../../lib/hold-settlement");
    expect(await anyOpenHold()).toBe(true);
    const day = 86_400_000;
    expect(await sweepSessionHolds(w.tenantId, { now: Date.now() + day + 60_000, graceMs: day })).toBe(1);
    expect(await w.holds()).toMatchObject([{ state: "settled", actual: hold.maximum }]);
  }, 60_000);

  it("walks the whole path: a keyless report stops chat, the refused one is listed, many are settled, one is corrected", async () => {
    const w = await world({ company: 5 });
    const send = (callId: string, over: Record<string, unknown> = {}) => w.call("POST", "/spend/usage-reports", { version: "client-usage-report.v1", callId,
      route: "tenant-key", provider: "OPENAI", model: "no-price-yet", inputTokens: 10, outputTokens: 10, reportedAt: "2026-12-21T09:00:00.000Z",
      scope: { companyId: w.companyId }, ...over });
    for (let i = 0; i < 20; i++) expect((await send(`u${i}`)).status).toBe(201);
    expect(await send("late")).toEqual({ status: 429, body: { status: "quota", reason: "open-unknown", traced: true } });
    expect(await send("late")).toEqual({ status: 429, body: { status: "quota", reason: "open-unknown", traced: true } });
    expect(await send("huge", { inputTokens: 2_000_001 })).toEqual({ status: 400, body: { status: "invalid", reason: "token-cap", traced: true } });
    const refused = () => w.call("GET", "/spend/usage-reports/refused", undefined, true);
    expect((await refused()).body).toMatchObject({ next: null, reports: [{ callId: "huge", reason: "token-cap", storedSince: false },
      { callId: "late", reason: "open-unknown", reportedBy: w.memberId, storedSince: false, model: "no-price-yet" }] });
    expect((await w.call("GET", "/spend/usage-reports/refused")).status).toBe(403);
    // Chat waits for the unknown costs.
    expect(await w.chat()).toMatchObject({ status: 409, body: { code: "SPEND_COST_WAITING" } });
    expect(dispatch).not.toHaveBeenCalled();
    expect((await w.events("session.call.refused")).map(e => [e.actor, (e.details as { reason: string }).reason])).toEqual([[w.memberId, "unknown-cost"]]);

    const entry = (callId: string, costMicros = "1000") => ({ callId, costMicros, reason: "read from the provider bill" });
    const many = (settlements: unknown[]) => w.call("POST", "/spend/usage-reports/settlements", { version: "usage-report-settlements.v1", settlements }, true);
    const first = await many([...Array.from({ length: 19 }, (_, i) => entry(`u${i}`)), entry("nothing")]);
    expect(first).toMatchObject({ status: 200, body: { remaining: 1 } });
    expect((first.body.results as { status: string }[]).map(r => r.status)).toEqual([...Array(19).fill("settled"), "unknown-report"]);
    expect((await many([entry("u0"), entry("u1", "5"), entry("u19")])).body).toMatchObject({ remaining: 0,
      results: [{ status: "duplicate" }, { status: "conflict" }, { status: "settled" }] });
    expect((await many([entry("u0"), entry("u0")])).status).toBe(400);
    expect((await many([])).status).toBe(400);
    expect((await w.events("usage.report.settle")).map(e => e.actor)).toEqual(Array(20).fill(w.adminId));
    expect((await usage(w)).company).toBe(20_000n);
    expect((await send("late")).status).toBe(201);
    expect((await refused()).body.reports).toMatchObject([{ callId: "huge", storedSince: false }, { callId: "late", storedSince: true }]);
    // Other content under a refused call id: the refused report is still missing.
    await send("huge", { inputTokens: 1 });
    expect((await refused()).body.reports).toMatchObject([{ callId: "huge", storedSince: false }, { callId: "late", storedSince: true }]);
    await many([entry("huge", "0")]);
    await many([entry("late")]);
    expect((await w.chat()).status).toBe(200);

    // A priced report with a wrong token count fills the budget; a correction frees it again.
    const before = (await usage(w)).company;
    const wrong = await send("wrong", { model: "gpt-4o", outputTokens: 1_900_000 });
    expect(wrong.status).toBe(201);
    const cost = wrong.body.costMicros as string;
    expect((await w.chat()).status).toBe(402);
    const fix = (callId: string, expectedCostMicros: string, costMicros: string, admin = true) => w.call("POST", `/spend/usage-reports/${callId}/correction`,
      { version: "usage-report-correction.v1", expectedCostMicros, costMicros, reason: "the client sent a wrong count" }, admin);
    expect((await fix("wrong", cost, "500", false)).status).toBe(403);
    expect(await fix("wrong", cost, "500")).toEqual({ status: 201, body: { status: "corrected", costMicros: "500" } });
    expect(await fix("wrong", cost, "500")).toEqual({ status: 200, body: { status: "duplicate", costMicros: "500" } });
    expect(await fix("wrong", cost, "700")).toEqual({ status: 409, body: { status: "conflict", costMicros: "500" } });
    expect((await usage(w)).company).toBe(before + 500n);
    expect((await fix("wrong", "500", "700")).status).toBe(201);
    // A settled amount is corrected the same way; an unknown or foreign one is not.
    expect((await fix("u0", "1000", "0")).status).toBe(201);
    expect(await usage(w)).toMatchObject({ company: before + 700n - 1000n, tenant: before + 700n - 1000n, unknownCostCalls: 0 });
    await send("open");
    expect((await fix("open", "0", "1")).body).toEqual({ status: "cost-unknown" });
    expect((await fix("nothing", "0", "1")).status).toBe(404);
    const known = (await w.call("GET", "/spend/usage-reports/known-cost", undefined, true)).body.reports;
    expect(known).toMatchObject([{ callId: "wrong", costMicros: cost, correctedCostMicros: "700", settledCostMicros: null }]);
    const one = async (callId: string) => ((await w.call("GET", `/spend/usage-reports?companyId=${w.companyId}&callId=${callId}`)).body.reports as unknown[])[0];
    expect(await one("wrong")).toMatchObject({ costMicros: "700", costSource: "corrected" });
    expect(await one("u0")).toMatchObject({ costMicros: "0", costSource: "corrected" });
    expect((await db.usageReport.findUnique({ where: { tenantId_callId: { tenantId: w.tenantId, callId: "wrong" } } }))?.costMicros?.toString()).toBe(cost);
  }, 120_000);

  it("two administrators cannot overwrite each other, and one tenant's corrections never touch another", async () => {
    const [w, other] = [await world({ tenant: 5 }), await world({ tenant: 5 })];
    const { tenantTx } = await import("../../lib/db");
    const store = await import("../../lib/usage-report-store");
    for (const x of [w, other]) {
      expect((await x.call("POST", "/spend/usage-reports", { version: "client-usage-report.v1", callId: "same", route: "tenant-key", provider: "DEEPSEEK",
        model: MODEL, inputTokens: 1_000, outputTokens: 200, reportedAt: "2026-12-21T09:00:00.000Z", scope: { companyId: x.companyId } })).status).toBe(201);
    }
    const price = settledMicros(MODEL, 1_000, 200)!;
    const fix = (costMicros: string) => runWithTenant(w.tenantId, () => tenantTx(tx => store.correctUsageReport(tx, w.tenantId, w.adminId, "same",
      { version: "usage-report-correction.v1", expectedCostMicros: price.toString(), costMicros, reason: "checked the bill" })));
    const both = await Promise.all([fix("1"), fix("2")]);
    expect(both.map(r => r.status).sort()).toEqual(["conflict", "corrected"]);
    expect((await usage(other)).tenant).toBe(price);
    expect((await usage(w)).tenant).toBeLessThan(3n);
    // An unreadable correction refuses instead of being skipped.
    await db.activityLog.create({ data: { tenantId: w.tenantId, actor: "x", action: "usage.report.correct", resource: "usage-report",
      resourceId: `usage-report-corrections:${w.tenantId}`, details: { callId: "same" } } });
    await expect(usage(w)).rejects.toThrow(/Invalid usage correction/);
    await expect(loop(w, session(w))).rejects.toThrow(/unavailable/);
  }, 60_000);
});
