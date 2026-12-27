import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@prisma/client";
import { PERMIT_TTL_MS, customerBudgetSet, tenantKeyProviderAuthority, type Permit } from "../provider-authority";
import type { Attempt } from "../provider-reservation";
import { worstCaseMicros } from "../../modules/spend-cap/route-policy";
import { markWire } from "../single-send";

const bound = { inputBytes: 2_000, messageCount: 1, maxOutputTokens: 500 };
const attempt = (over: Partial<Attempt> = {}): Attempt => Object.freeze({
  tenantId: "t1", runId: "r1", stepId: "s1", companyId: "c1", provider: "DEEPSEEK", model: "deepseek-chat",
  source: "byok-default", callId: "call-1", binding: "bind-1", bound, ...over,
}) as Attempt;
const period = new Date(Date.UTC(2026, 11, 1));
const startedAt = new Date("2026-12-20T10:00:00Z");

function fakeTx(over: { step?: unknown; credential?: unknown; runCost?: number; stepCost?: number; posted?: bigint;
    tools?: unknown[]; pipelineConfig?: unknown; sessionOpen?: bigint } = {}) {
  const calls: string[] = [];
  const tx = {
    runStep: {
      findFirst: vi.fn(async () => over.step === undefined
        ? { agentId: "a1", startedAt, run: { status: "RUNNING", completedAt: null, pipelineId: "p1", pipeline: { config: over.pipelineConfig ?? {} } } } : over.step),
      aggregate: vi.fn(async () => ({ _sum: { costUsd: over.stepCost ?? null } })),
    },
    userAIConfig: { findFirst: vi.fn(async (args: { select: Record<string, boolean> }) => {
      calls.push(JSON.stringify(args.select));
      return over.credential === undefined ? { id: "k1" } : over.credential;
    }) },
    activityLog: { findMany: vi.fn(async () => over.tools ?? []) },
    spendHold: { aggregate: vi.fn(async () => ({ _sum: { actual: over.posted ?? null } })) },
    run: { aggregate: vi.fn(async () => ({ _sum: { costUsd: over.runCost ?? null } })), findMany: vi.fn(async () => [{ id: "r1" }]) },
    // MAL-01 b: no client usage reports in these cases (covered by usage-reports.db.test.ts).
    usageReport: { aggregate: vi.fn(async () => ({ _sum: { costMicros: null } })), count: vi.fn(async () => 0) },
    // KOD-10: reservations of client sessions (storage: session-holds.db.test.ts).
    spendSessionHold: { aggregate: vi.fn(async (q: { where: { state: string } }) =>
      ({ _sum: { maximum: q.where.state === "open" ? over.sessionOpen ?? null : null, actual: null } })) },
  };
  return { tx: tx as unknown as Prisma.TransactionClient, calls, raw: tx };
}

const reply = (over: Record<string, unknown> = {}) => ({ content: "ok", inputTokens: 1_000, outputTokens: 100,
  model: "deepseek-chat", provider: "DEEPSEEK" as const, ...over });

describe("tenant-key ProviderAuthority", () => {
  it("approves a priced tenant-key call at its worst case, paid by the tenant", async () => {
    const now = 1_000_000;
    const authority = tenantKeyProviderAuthority({ now: () => now });
    const { tx, calls } = fakeTx();
    const a = await authority.approved(tx, attempt(), period);
    expect(a).toMatchObject({ approved: true, callId: "call-1", binding: "bind-1", tenantId: "t1", runId: "r1", stepId: "s1",
      claimAt: startedAt, agentId: "a1", companyId: "c1", projectId: "p1", model: "deepseek-chat",
      keySource: "tenant", payer: "tenant", expiresAt: now + PERMIT_TTL_MS });
    expect(a!.maximum).toBe(worstCaseMicros("deepseek-chat", bound));
    expect(a!.outside).toMatchObject({ company: { scope: "company", scopeId: "c1", tenantId: "t1", periodStartMs: period.getTime(), spent: 0n },
      project: { scopeId: "p1", limit: null }, agent: { scopeId: "a1" }, run: { spent: 0n, open: 0n } });
    // The credential is checked for presence only; the key material is never selected.
    expect(calls).toEqual(['{"id":true}']);
  });

  it.each([
    ["platform (system)", attempt({ source: "system" })],
    ["platform (trial)", attempt({ source: "trial" })],
    ["no source", attempt({ source: undefined })],
    ["local endpoint", attempt({ provider: "OLLAMA" })],
    ["unknown price", attempt({ model: "mystery-model" })],
    ["missing bound", attempt({ bound: undefined })],
    ["bad bound", attempt({ bound: { inputBytes: -1, messageCount: 0, maxOutputTokens: 1 } })],
  ])("refuses %s", async (_, a) => {
    const { tx, raw } = fakeTx();
    expect(await tenantKeyProviderAuthority().approved(tx, a, period)).toBeNull();
    expect(raw.runStep.findFirst).not.toHaveBeenCalled();
  });

  it("on a run that is over approves only the rerun of exactly that run", async () => {
    const completedAt = new Date("2026-12-20T11:00:00Z");
    const ask = (run: object, rerun?: Attempt["rerun"]) => tenantKeyProviderAuthority().approved(fakeTx({ step: { agentId: "a1", startedAt,
      run: { pipelineId: "p1", pipeline: { config: {} }, ...run } } }).tx, attempt(rerun ? { rerun } : {}), period);
    const over = { status: "FAILED", completedAt }, stand = { status: "FAILED", completedAt } as const;
    expect(await ask(over, stand)).toMatchObject({ approved: true });
    for (const status of ["FAILED", "COMPLETED", "CANCELLED", "PAUSED", "WAITING_APPROVAL", "PENDING"]) expect(await ask({ status, completedAt }), status).toBeNull();
    for (const run of [{ status: "CANCELLED", completedAt }, { status: "RUNNING", completedAt: null }, { status: "FAILED", completedAt: new Date() }]) {
      expect(await ask(run, stand), run.status).toBeNull();
    }
  });

  it("refuses a stopped step, a missing tenant credential or an incomplete tool ledger", async () => {
    expect(await tenantKeyProviderAuthority().approved(fakeTx({ step: null }).tx, attempt(), period)).toBeNull();
    expect(await tenantKeyProviderAuthority().approved(fakeTx({ credential: null }).tx, attempt(), period)).toBeNull();
    const full = Array.from({ length: 200 }, (_, i) => ({ id: String(i), action: "x", details: {} }));
    expect(await tenantKeyProviderAuthority().approved(fakeTx({ tools: full }).tx, attempt(), period)).toBeNull();
    expect(await tenantKeyProviderAuthority().approved(fakeTx({ pipelineConfig: { monthlyBudgetUsd: "abc" } }).tx, attempt(), period)).toBeNull();
  });

  it("counts legacy spend outside holds and reads the optional project budget", async () => {
    const { tx } = fakeTx({ runCost: 0.5, stepCost: 0.2, posted: 100_000n, pipelineConfig: { monthlyBudgetUsd: 25 } });
    const a = await tenantKeyProviderAuthority().approved(tx, attempt(), period);
    expect(a!.outside!.tenant.spent).toBe(400_000n);
    expect(a!.outside!.agent.spent).toBe(100_000n);
    expect(a!.outside!.project.limit).toBe(25_000_000n);
  });

  it("counts what client sessions have reserved against the tenant and the company, not the project or run", async () => {
    const a = await tenantKeyProviderAuthority().approved(fakeTx({ sessionOpen: 7_000n }).tx, attempt(), period);
    const spent = Object.fromEntries(Object.entries(a!.outside!).map(([scope, v]) => [scope, v.spent]));
    expect(spent).toMatchObject({ tenant: 7_000n, company: 7_000n, project: 0n, agent: 0n, run: 0n });
  });

  it("sends once through the turn's dialer, then settles from reported usage", async () => {
    let now = 0;
    const authority = tenantKeyProviderAuthority({ now: () => now });
    const a = (await authority.approved(fakeTx().tx, attempt(), period))!;
    const permit = Object.freeze({ ...attempt(), maximum: a.maximum!, expiresAt: a.expiresAt }) as Permit;
    await expect(authority.sendBounded(permit, [])).rejects.toThrow(/No dialer/);
    const dial = vi.fn(async () => reply());
    const turn = authority.withDialer(dial);
    await expect(turn.sendBounded(permit, ["payload"])).resolves.toMatchObject({ content: "ok" });
    expect(dial).toHaveBeenCalledWith(permit, ["payload"], expect.objectContaining({ kind: "single-send.v1" }));
    // Single use at acceptance: a second send of the same callId never reaches the provider.
    await expect(turn.sendBounded(permit, ["payload"])).rejects.toThrow(/refused by gateway/);
    await expect(authority.withDialer(dial).sendBounded(permit, ["payload"])).rejects.toThrow(/refused by gateway/);
    expect(dial).toHaveBeenCalledTimes(1);
    // deepseek-chat: 1000 in → 270 µ$, 100 out → 110 µ$.
    expect(await authority.receipt(attempt())).toMatchObject({ kind: "final", actual: 380n, inputTokens: 1000, outputTokens: 100 });
    expect(await authority.receipt({ ...attempt(), binding: "other" })).toBeNull();
    now += 1;
  });

  it("settles the written and the read part of the prompt at their own price, never above the hold", async () => {
    for (const [callId, cached, actual] of [["c-plain", {}, 2_000n + 1_000n], ["c-write", { cacheWriteTokens: 1_000 }, 2_500n + 1_000n],
      ["c-read", { cacheWriteTokens: 100, cacheReadTokens: 900 }, 250n + 180n + 1_000n]] as const) {
      const authority = tenantKeyProviderAuthority();
      const sol = attempt({ callId, provider: "OPENAI", model: "gpt-6-sol" });
      const a = (await authority.approved(fakeTx().tx, sol, period))!;
      const permit = { ...sol, maximum: a.maximum!, expiresAt: a.expiresAt } as Permit;
      await authority.withDialer(async () => reply({ ...cached, model: "gpt-6-sol", provider: "OPENAI" })).sendBounded(permit, []);
      expect(await authority.receipt(sol)).toMatchObject({ kind: "final", actual, inputTokens: 1000, outputTokens: 100 });
      expect(actual <= a.maximum!).toBe(true);
    }
  });

  it("refuses an expired, unapproved or altered permit before sending", async () => {
    let now = 0;
    const authority = tenantKeyProviderAuthority({ now: () => now });
    const dial = vi.fn(async () => reply());
    const turn = authority.withDialer(dial);
    const stray = Object.freeze({ ...attempt({ callId: "never-approved" }), maximum: 1n, expiresAt: 10 }) as Permit;
    await expect(turn.sendBounded(stray, [])).rejects.toThrow(/refused/);
    const a = (await authority.approved(fakeTx().tx, attempt(), period))!;
    const permit = { ...attempt(), maximum: a.maximum!, expiresAt: a.expiresAt } as Permit;
    await expect(turn.sendBounded({ ...permit, binding: "changed" }, [])).rejects.toThrow(/refused/);
    await expect(turn.sendBounded({ ...permit, model: "deepseek-reasoner" }, [])).rejects.toThrow(/refused/);
    await expect(turn.sendBounded({ ...permit, source: "system" }, [])).rejects.toThrow(/refused/);
    now = a.expiresAt;
    await expect(turn.sendBounded(permit, [])).rejects.toThrow(/refused/);
    expect(dial).not.toHaveBeenCalled();
  });

  it("keeps the hold pending when usage is missing or the response is lost", async () => {
    const authority = tenantKeyProviderAuthority();
    for (const [callId, outcome] of [["c-incomplete", reply({ usageIncomplete: true })], ["c-nan", reply({ inputTokens: Number.NaN })]] as const) {
      const a = (await authority.approved(fakeTx().tx, attempt({ callId }), period))!;
      await authority.withDialer(async () => outcome).sendBounded({ ...attempt({ callId }), maximum: a.maximum!, expiresAt: a.expiresAt } as Permit, []);
      expect(await authority.receipt(attempt({ callId }))).toBeNull();
    }
    const lost = (await authority.approved(fakeTx().tx, attempt({ callId: "c-lost" }), period))!;
    await expect(authority.withDialer(async (_p, _pl, token) => { markWire(token); throw new Error("socket closed"); })
      .sendBounded({ ...attempt({ callId: "c-lost" }), maximum: lost.maximum!, expiresAt: lost.expiresAt } as Permit, [])).rejects.toThrow();
    expect(await authority.receipt(attempt({ callId: "c-lost" }))).toBeNull();
    expect(await authority.noCharge!(attempt({ callId: "c-lost" }))).toBe(false);
  });

  it("treats a definite 4xx refusal as no charge, but never a 5xx or 408", async () => {
    const authority = tenantKeyProviderAuthority();
    const http = (status: number) => Object.assign(new Error(`DEEPSEEK API error ${status}`), { name: "ProviderHttpError", status });
    for (const [callId, status, expected] of [["c-429", 429, true], ["c-400", 400, true], ["c-408", 408, false], ["c-503", 503, false]] as const) {
      const a = (await authority.approved(fakeTx().tx, attempt({ callId }), period))!;
      await expect(authority.withDialer(async (_p, _pl, token) => { markWire(token); throw http(status); })
        .sendBounded({ ...attempt({ callId }), maximum: a.maximum!, expiresAt: a.expiresAt } as Permit, [])).rejects.toThrow();
      expect(await authority.noCharge!(attempt({ callId }))).toBe(expected);
    }
  });

  it("treats a sent request refused with 'no tools with this model' as no charge", async () => {
    const authority = tenantKeyProviderAuthority();
    const a = (await authority.approved(fakeTx().tx, attempt({ callId: "c-tools" }), period))!;
    await expect(authority.withDialer(async (_p, _pl, token) => { markWire(token); throw Object.assign(new Error("no tools"), { name: "ToolsUnsupportedError" }); })
      .sendBounded({ ...attempt({ callId: "c-tools" }), maximum: a.maximum!, expiresAt: a.expiresAt } as Permit, [])).rejects.toThrow();
    expect(await authority.noCharge!(attempt({ callId: "c-tools" }))).toBe(true);
  });

  it("proves no charge only when nothing reached the provider, and then closes the key", async () => {
    const authority = tenantKeyProviderAuthority();
    const dial = vi.fn(async () => reply());
    // Approved, never sent (stopped before the wire).
    const a = (await authority.approved(fakeTx().tx, attempt({ callId: "c-unsent" }), period))!;
    const permit = { ...attempt({ callId: "c-unsent" }), maximum: a.maximum!, expiresAt: a.expiresAt } as Permit;
    expect(await authority.receipt(attempt({ callId: "c-unsent" }))).toBeNull();
    expect(await authority.noCharge!(attempt({ callId: "c-unsent" }))).toBe(true);
    expect(await authority.noCharge!(attempt({ callId: "c-unsent" }))).toBe(true);
    expect(await authority.receipt(attempt({ callId: "c-unsent" }))).toMatchObject({ kind: "proven-no-charge" });
    await expect(authority.withDialer(dial).sendBounded(permit, [])).rejects.toThrow(/refused by gateway/);
    expect(dial).not.toHaveBeenCalled();
    // Refused pre-flight by the transport: no request left the process.
    const b = (await authority.approved(fakeTx().tx, attempt({ callId: "c-pre" }), period))!;
    const preflight = Object.assign(new Error("blocked pre-flight (kill-switch)"), { name: "ToolsUnsupportedError" });
    await expect(authority.withDialer(async () => { throw preflight; })
      .sendBounded({ ...attempt({ callId: "c-pre" }), maximum: b.maximum!, expiresAt: b.expiresAt } as Permit, [])).rejects.toThrow();
    expect(await authority.noCharge!({ ...attempt({ callId: "c-pre" }), binding: "x" })).toBe(false);
    expect(await authority.noCharge!(attempt({ callId: "c-pre" }))).toBe(true);
    expect(await authority.receipt(attempt({ callId: "c-pre" }))).toMatchObject({ kind: "proven-no-charge" });
    // A binding mismatch never proves anything.
    expect(await authority.receipt({ ...attempt({ callId: "c-pre" }), binding: "x" })).toBeNull();
    // Sent and answered (or lost mid-flight): never a no-charge.
    const c = (await authority.approved(fakeTx().tx, attempt({ callId: "c-sent" }), period))!;
    await authority.withDialer(dial).sendBounded({ ...attempt({ callId: "c-sent" }), maximum: c.maximum!, expiresAt: c.expiresAt } as Permit, []);
    expect(await authority.noCharge!(attempt({ callId: "c-sent" }))).toBe(false);
  });
});

describe("customerBudgetSet", () => {
  it("counts the named step's agent budget, and a step it cannot find as set", async () => {
    const with_ = (step: unknown) => ({ run: { findFirst: async () => ({ budgetUsd: null, jobBudget: null,
      pipeline: { config: {}, company: { config: {} } } }) }, tenant: { findUnique: async () => ({ monthlyBudgetUsd: null }) },
      runStep: { findFirst: async () => step } }) as unknown as Prisma.TransactionClient;
    const at = { tenantId: "t1", runId: "r1", companyId: "c1", runStepId: "s1" };
    expect(await customerBudgetSet(with_({ agent: { monthlyBudgetUsd: null } }), at)).toBe(false);
    expect(await customerBudgetSet(with_({ agent: null }), at)).toBe(false);
    expect(await customerBudgetSet(with_({ agent: { monthlyBudgetUsd: 0 } }), at)).toBe(true);
    expect(await customerBudgetSet(with_(null), at)).toBe(true);
  });

  const tx = (run: unknown, tenant: unknown = { monthlyBudgetUsd: null }) => ({
    run: { findFirst: vi.fn(async () => run) }, tenant: { findUnique: vi.fn(async () => tenant) },
  }) as unknown as Prisma.TransactionClient;
  const run = (over: Record<string, unknown> = {}) => ({ budgetUsd: null, jobBudget: null,
    pipeline: { config: {}, company: { config: {} } }, ...over });
  const scope = { tenantId: "t1", runId: "r1", companyId: "c1" };

  it("looks the step up through run > pipeline > company of the tenant", async () => {
    const findFirst = vi.fn(async (_args: unknown) => ({ agent: null }));
    const client = { ...tx(run()), runStep: { findFirst } } as unknown as Prisma.TransactionClient;
    expect(await customerBudgetSet(client, { ...scope, runStepId: "s1" })).toBe(false);
    expect(findFirst.mock.calls[0][0]).toMatchObject({
      where: { id: "s1", runId: "r1", run: { pipeline: { companyId: "c1", company: { tenantId: "t1" } } } } });
  });

  it("is false only when no tenant, company, project or task budget is set", async () => {
    expect(await customerBudgetSet(tx(run()), scope)).toBe(false);
    expect(await customerBudgetSet(tx(run(), { monthlyBudgetUsd: 10 }), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run({ budgetUsd: 1 })), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run({ jobBudget: { maxUsd: 2 } })), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run({ pipeline: { config: { monthlyBudgetUsd: 5 }, company: { config: {} } } })), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run({ pipeline: { config: {}, company: { config: { monthlyBudgetUsd: 5 } } } })), scope)).toBe(true);
  });

  it("fails closed on a missing run or tenant or malformed job budget", async () => {
    expect(await customerBudgetSet(tx(null), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run(), null), scope)).toBe(true);
    expect(await customerBudgetSet(tx(run({ jobBudget: { maxUsd: "lots" } })), scope)).toBe(true);
  });
});
