/**
 * BRA-P0-06a-2 dilim 3 — runStepWithModelMode: DIRECT/CASCADE/COMPARE (sahte runLoop; ağ/LLM yok).
 */
import { describe, it, expect, vi } from "vitest";
import { runStepWithModelMode, deriveCheapModel, STEP_LIMIT_USED, STEP_LIMIT_USED_AFTER_ACTION, STEP_LIMIT_USED_AFTER_WORK, type RunLoopFn } from "../model-mode-runner";
import { keptAnswer, stoppedAnswerField } from "../stopped-answer";
import { readEarlierModels, readSpentBy, unpricedEarlier, withSpent, type EarlierModels, type Spent } from "../earlier-models";

const GOOD = "Bu yanıt yeterince uzun, tamamlanmış ve güvenli görünen bir cevaptır; ayrıntılı açıklama içerir ve reddetme belirtisi taşımaz.";
const BAD = "I cannot answer that, insufficient information.";

function res(over: Record<string, unknown> = {}) {
  return {
    finalContent: GOOD,
    turns: [{ content: GOOD, toolCalls: [], inputTokens: 10, outputTokens: 5, costUsd: 0.01, stopReason: "end_turn" }],
    totalInputTokens: 10, totalOutputTokens: 5, totalCostUsd: 0.01, totalToolCalls: 0,
    provider: "ANTHROPIC", ...over,
  } as any;
}
const params = { systemPrompt: "s", userMessage: "u", toolNames: ["t1"], budgetUsd: 1 } as any;
const mk = (fn: (p: any) => any): RunLoopFn & ReturnType<typeof vi.fn> => vi.fn(async (p: any) => fn(p)) as any;
const STRONG = "claude-sonnet-5-5";

describe("DIRECT", () => {
  it("tek runLoop, agent.model ile", async () => {
    const run = mk((p) => res({ model: p.model }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: ["t1"] }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].model).toBe(STRONG);
    expect(r.modelMode).toBe("DIRECT");
    expect(r.modeDetail).toMatchObject({ requested: "DIRECT", effective: "DIRECT", source: "default" });
  });
  it("takeover DIRECT'e zorlar", async () => {
    const run = mk(() => res());
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1, forceDirectReason: "takeover" });
    expect(r.modelMode).toBe("DIRECT");
    expect(r.modeDetail).toMatchObject({ requested: "COMPARE", fallback: "takeover" });
  });
});

describe("MAL-01: no customer task budget (runBudgetUsd = +Infinity)", () => {
  it("CASCADE still escalates (no fraction floor) and hands the strong leg an unlimited allowance", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: ["t1"], modelMode: "CASCADE" }, companyConfig: {},
      loopParams: { ...params, budgetUsd: Infinity }, runLoop: run, runBudgetUsd: Infinity });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].budgetUsd).toBe(Infinity);
    expect(r.modeDetail).toMatchObject({ escalated: true, escalation: "low_confidence" });
  });
  it("the agent's budgetUsdCap bounds the first leg too when there is no task budget", async () => {
    const run = mk(() => res({ model: "claude-haiku-5-5" }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: ["t1"], modelMode: "CASCADE", modelModeConfig: { budgetUsdCap: 0.5 } },
      companyConfig: {}, loopParams: { ...params, budgetUsd: Infinity }, runLoop: run, runBudgetUsd: Infinity, priorSpentUsd: 0.2 });
    expect(run.mock.calls[0][0].budgetUsd).toBeCloseTo(0.3);
    const cmp = mk((p) => res({ model: p.model }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"], budgetUsdCap: 0.9 } },
      companyConfig: {}, loopParams: { ...params, toolNames: [], budgetUsd: Infinity }, runLoop: cmp, runBudgetUsd: Infinity });
    expect(cmp.mock.calls[0][0].budgetUsd).toBe(0.9);
  });
  it("a customer cap (budgetUsdCap) still stops escalation", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.6 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: ["t1"], modelMode: "CASCADE", modelModeConfig: { budgetUsdCap: 0.5 } },
      companyConfig: {}, loopParams: { ...params, budgetUsd: Infinity }, runLoop: run, runBudgetUsd: Infinity });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalated: false });
  });
});

describe("a model the provider does not list", () => {
  const cascade = async (modelModeConfig?: unknown, model = STRONG, ran: any = { provider: "GROQ", model: "m-worked" }) => (await runStepWithModelMode({
    agent: { model, tools: ["t1"], modelMode: "CASCADE", ...(modelModeConfig ? { modelModeConfig } : {}) } as any,
    companyConfig: {}, loopParams: params, runLoop: mk((p) => res({ ...ran, unknownModel: p.model })), runBudgetUsd: 1 })).result.unknownModel;
  it("CASCADE names what a person set: the agent's model for a derived cheap one, else the set cheap one", async () => {
    expect(await cascade()).toBe(STRONG);
    expect(await cascade({ cheapModel: "claude-haiku-4-5" })).toBe("claude-haiku-4-5");
    // The agent's own model did the work, or is listed: nothing to name.
    expect(await cascade(undefined, STRONG, { provider: "CUSTOM", model: STRONG })).toBeUndefined();
    expect(await cascade(undefined, "glm-4.7", { provider: "ZHIPU", model: "glm-5" })).toBeUndefined();
  });
});

describe("deriveCheapModel", () => {
  it("aynı sağlayıcıdan kesin daha ucuz model", () => {
    expect(deriveCheapModel(STRONG)).toBe("claude-haiku-5-5");
  });
  it("bilinmeyen model / boş -> null", () => {
    expect(deriveCheapModel("bilinmeyen-x")).toBeNull();
    expect(deriveCheapModel(null)).toBeNull();
  });
});

describe("CASCADE", () => {
  const agent = (extra: Record<string, unknown> = {}) => ({ model: STRONG, tools: ["t1"], modelMode: "CASCADE", ...extra });
  it("güven yüksek -> yükseltme yok", async () => {
    const run = mk(() => res({ model: "claude-haiku-5-5" }));
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].model).toBe("claude-haiku-5-5");
    expect(r.modeDetail).toMatchObject({ escalated: false, escalation: "not_needed", effective: "CASCADE" });
  });
  it("güven düşük -> yükseltir, maliyetler toplanır", async () => {
    const run = mk((p) => p.model === STRONG
      ? res({ model: STRONG, totalCostUsd: 0.05, totalInputTokens: 100, totalOutputTokens: 50 })
      : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.01 }));
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(r.result.model).toBe(STRONG);
    expect(r.result.finalContent).toBe(GOOD);
    expect(r.result.totalCostUsd).toBeCloseTo(0.06);
    expect(r.result.totalInputTokens).toBe(110);
    expect(r.result.totalOutputTokens).toBe(55);
    expect(r.modeDetail).toMatchObject({ escalated: true, escalation: "low_confidence" });
  });
  it("araç kullanıldı -> yükseltme yok", async () => {
    const withTool = res({ finalContent: BAD, totalToolCalls: 1, turns: [{ content: "", toolCalls: [{ id: "1", name: "t1", input: {}, output: {}, durationMs: 1 }], inputTokens: 1, outputTokens: 1, costUsd: 0, stopReason: "end_turn" }] });
    const run = mk(() => withTool);
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalated: false, escalation: "skipped_tools_used" });
  });
  it("ucuz model bulunamadı -> DIRECT + fallback", async () => {
    const run = mk(() => res());
    const r = await runStepWithModelMode({ agent: agent({ model: "bilinmeyen-x" }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(r.modelMode).toBe("DIRECT");
    expect(r.modeDetail).toMatchObject({ requested: "CASCADE", fallback: "no_cheap_model" });
    expect(run).toHaveBeenCalledTimes(1);
  });
  it("config.cheapModel ve eşik kullanılır", async () => {
    const run = mk(() => res());
    await runStepWithModelMode({ agent: agent({ modelModeConfig: { cheapModel: "my-cheap", confidenceThreshold: 0.1 } }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run.mock.calls[0][0].model).toBe("my-cheap");
  });
  it("budgetUsdCap aşıldı -> yükseltme yok", async () => {
    const run = mk(() => res({ finalContent: BAD, totalCostUsd: 0.5 }));
    const r = await runStepWithModelMode({ agent: agent({ modelModeConfig: { budgetUsdCap: 0.5 } }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 10 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalation: "skipped_budget_cap" });
  });
  it("kalan bütçe yetersiz -> yükseltme yok", async () => {
    const run = mk(() => res({ finalContent: BAD, totalCostUsd: 0.6 }));
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 0.5 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalation: "skipped_budget" });
  });
  it("şirket kipi ve autoSelection CASCADE'i seçer", async () => {
    const run = mk(() => res());
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [] }, companyConfig: { autoSelection: { enabled: true } }, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(r.modelMode).toBe("CASCADE");
    expect(r.modeDetail).toMatchObject({ source: "auto" });
  });
  it("throw yayılır, yükseltme yok", async () => {
    const run = mk(() => { throw new Error("boom"); });
    await expect(runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 })).rejects.toThrow("boom");
    expect(run).toHaveBeenCalledTimes(1);
  });
});

describe("COMPARE", () => {
  const cfg = { compareModels: ["m-a", "m-b", "m-c"] };
  const agent = (extra: Record<string, unknown> = {}) => ({ model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: cfg, ...extra });
  it("3 aday ardışık, toolNames [] ve extraTools yok; en yüksek güven seçilir", async () => {
    const order: string[] = [];
    const run = mk((p) => {
      order.push(p.model);
      return res({ model: p.model, finalContent: p.model === "m-b" ? GOOD : BAD, totalCostUsd: 0.1 });
    });
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: { ...params, extraTools: new Map() }, runLoop: run, runBudgetUsd: 5 });
    expect(order).toEqual(["m-a", "m-b", "m-c"]);
    for (const c of run.mock.calls) {
      expect(c[0].toolNames).toEqual([]);
      expect("extraTools" in c[0]).toBe(false);
    }
    expect(r.modelMode).toBe("COMPARE");
    expect(r.result.model).toBe("m-b");
    expect(r.result.totalCostUsd).toBeCloseTo(0.3);
    const cands = r.modeDetail.candidates as any[];
    expect(cands.map((c) => c.selected)).toEqual([false, true, false]);
    expect(cands[0]).toMatchObject({ model: "m-a", costUsd: 0.1 });
  });
  it("eşitlikte listedeki ilk", async () => {
    const run = mk((p) => res({ model: p.model }));
    const r = await runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect(r.result.model).toBe("m-a");
  });
  it("araçlı ajan -> DIRECT fallback", async () => {
    const run = mk(() => res());
    const r = await runStepWithModelMode({ agent: agent({ tools: ["t1"] }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect(r.modelMode).toBe("DIRECT");
    expect(r.modeDetail).toMatchObject({ fallback: "compare_requires_toolless_agent" });
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0].toolNames).toEqual(["t1"]);
  });
  it("<2 aday -> fallback", async () => {
    const run = mk(() => res());
    const r = await runStepWithModelMode({ agent: agent({ modelModeConfig: { compareModels: ["m-a"] } }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect(r.modeDetail).toMatchObject({ fallback: "compare_needs_2_3_models" });
    expect(r.modelMode).toBe("DIRECT");
  });
  it("bütçe aşımı -> kalan adaylar atlanır", async () => {
    const run = mk((p) => res({ model: p.model, totalCostUsd: 0.6 }));
    const r = await runStepWithModelMode({ agent: agent({ modelModeConfig: { ...cfg, budgetUsdCap: 0.5 } }), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect(run).toHaveBeenCalledTimes(1);
    const cands = r.modeDetail.candidates as any[];
    expect(cands.map((c) => c.skipped)).toEqual([undefined, "budget_cap", "budget_cap"]);
    expect(r.result.model).toBe("m-a");
    expect(cands[0].selected).toBe(true);
  });
  it("throw yayılır", async () => {
    const run = mk(() => { throw new Error("boom"); });
    await expect(runStepWithModelMode({ agent: agent(), companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 })).rejects.toThrow("boom");
  });
});

describe("bütçe sınırı: budgetUsd = min(kalan, cap - harcanan)", () => {
  it("CASCADE güçlü koşu min() bütçesiyle çağrılır", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.2 }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE", modelModeConfig: { budgetUsdCap: 0.5 } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    // min(1 - 0.2, 0.5 - 0.2) = 0.3
    expect(run.mock.calls[1][0].budgetUsd).toBeCloseTo(0.3);
  });
  it.each(["CASCADE", "COMPARE"])("BRA-358: %s keeps later attempts within the assigned share", async (modelMode) => {
    const run = mk((p) => res({ model: p.model, finalContent: BAD, totalCostUsd: 0.1 }));
    await runStepWithModelMode({
      agent: { model: STRONG, tools: [], modelMode, modelModeConfig: { compareModels: ["a", "b"] } },
      companyConfig: {}, loopParams: { ...params, budgetUsd: 0.25 }, runLoop: run, runBudgetUsd: 1, priorSpentUsd: 0.2,
    });
    expect(run.mock.calls[1][0].budgetUsd).toBeCloseTo(0.15, 6);
  });

  it("CASCADE cap yok: kalan koşu bütçesi", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.2 }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run.mock.calls[1][0].budgetUsd).toBeCloseTo(0.8);
  });
  // BRA-227 (#374 Codex executor.ts:439): a RESUMED step has already spent its paused leg(s); the strong attempt gets what is
  // left of the run budget AFTER them ($1 run, $0.80 spent: ~$0.19, not ~$0.99), and the cap counts them too.
  it("priorSpentUsd: CASCADE güçlü koşu kalan bütçeyle sınırlı (önceki ayak düşülür)", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.01 }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1, priorSpentUsd: 0.8 });
    expect(run.mock.calls[1][0].budgetUsd).toBeCloseTo(0.19);
  });
  it("priorSpentUsd: önceki ayak cap'e de sayılır", async () => {
    const run = mk(() => res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.01 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE", modelModeConfig: { budgetUsdCap: 0.5 } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1, priorSpentUsd: 0.47 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalated: false, escalation: "skipped_budget_cap" });
  });
  it("priorSpentUsd: kalan yetersizse yükseltme yok (skipped_budget)", async () => {
    const run = mk(() => res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.01 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1, priorSpentUsd: 0.97 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalated: false, escalation: "skipped_budget" });
  });
  it("tek tur bütçeyi aştı (maliyet > bütçe) -> CASCADE yükseltmez, skipped_budget", async () => {
    const run = mk(() => res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 2 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalation: "skipped_budget" });
  });
  it("kalan bütçe koşu bütçesinin %5'inin altındaysa (0.03/1) CASCADE yükseltmez, COMPARE sonraki adayı atlar", async () => {
    const cheap = mk(() => res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.97 }));
    const r1 = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: cheap, runBudgetUsd: 1 });
    expect(cheap).toHaveBeenCalledTimes(1);
    expect(r1.modeDetail).toMatchObject({ escalation: "skipped_budget" });
    const cmp = mk((p) => res({ model: p.model, totalCostUsd: 0.97 }));
    const r2 = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } }, companyConfig: {}, loopParams: params, runLoop: cmp, runBudgetUsd: 1 });
    expect(cmp).toHaveBeenCalledTimes(1);
    expect((r2.modeDetail.candidates as any[])[1].skipped).toBe("budget");
    // tam eşikte (0.05 kaldı) ek deneme hâlâ başlar
    const edge = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD, totalCostUsd: 0.95 }));
    await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: edge, runBudgetUsd: 1 });
    expect(edge).toHaveBeenCalledTimes(2);
  });
  it("COMPARE: sonraki aday min() ile çağrılır; <=0 ise atlanır (budget)", async () => {
    const run = mk((p) => res({ model: p.model, totalCostUsd: 0.6 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b", "m-c"], budgetUsdCap: 0.9 } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[1][0].budgetUsd).toBeCloseTo(0.3); // min(0.4, 0.3)
    expect((r.modeDetail.candidates as any[]).map((c) => c.skipped)).toEqual([undefined, undefined, "budget_cap"]);
  });
  it("COMPARE: koşu bütçesi tükendi -> skipped budget", async () => {
    const run = mk((p) => res({ model: p.model, totalCostUsd: 2 }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect((r.modeDetail.candidates as any[])[1].skipped).toBe("budget");
  });
});

describe("sağlayıcı uyumsuzluğu", () => {
  it("CASCADE: ucuz deneme farklı modelde koştu -> yükseltme yok", async () => {
    const run = mk(() => res({ model: "baska-model", provider: "OLLAMA", finalContent: BAD }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(1);
    expect(r.modeDetail).toMatchObject({ escalation: "skipped_provider_mismatch" });
    expect((r.modeDetail.attempts as any[])[0]).toMatchObject({ model: "claude-haiku-5-5", actualModel: "baska-model", actualProvider: "OLLAMA" });
  });
  it("CASCADE yükseltmede attempts[] gerçek model/sağlayıcıyı taşır", async () => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: "claude-haiku-5-5", finalContent: BAD }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 1 });
    const att = r.modeDetail.attempts as any[];
    expect(att.map((a) => a.actualModel)).toEqual(["claude-haiku-5-5", STRONG]);
    expect(att[1].actualProvider).toBe("ANTHROPIC");
  });
  it("COMPARE: hepsi aynı actualModel -> uyarı, seçim yine yapılır", async () => {
    const run = mk(() => res({ model: "ayni" }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect(r.modeDetail.warning).toBe("candidates_resolved_to_same_model");
    expect((r.modeDetail.candidates as any[]).filter((c) => c.selected)).toHaveLength(1);
    expect((r.modeDetail.candidates as any[])[0]).toMatchObject({ actualModel: "ayni", actualProvider: "ANTHROPIC" });
  });
  it("COMPARE: farklı modeller -> uyarı yok; uzun ad 200'e kırpılır", async () => {
    const long = "x".repeat(300);
    const run = mk((p) => res({ model: p.model === "m-a" ? long : "b" }));
    const r = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } }, companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 });
    expect("warning" in r.modeDetail).toBe(false);
    expect((r.modeDetail.candidates as any[])[0].actualModel).toHaveLength(200);
  });
});

describe("a further model of the same step", () => {
  const runLimit = { micros: 1_000_000, sharing: 1, stepUsd: 1 };
  const agents = {
    CASCADE: (cap?: number) => ({ model: STRONG, tools: [], modelMode: "CASCADE", modelModeConfig: { cheapModel: "claude-haiku-5-5", ...(cap ? { budgetUsdCap: cap } : {}) } }),
    COMPARE: (cap?: number) => ({ model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["claude-haiku-5-5", STRONG], ...(cap ? { budgetUsdCap: cap } : {}) } }),
  };
  const ask = async (mode: keyof typeof agents, first: object, cap?: number) => {
    const run = mk((p) => p.model === STRONG ? res({ model: STRONG }) : res({ model: p.model, finalContent: BAD, ...first }));
    await runStepWithModelMode({ agent: agents[mode](cap), companyConfig: {}, loopParams: { ...params, toolNames: [], govContext: { runId: "r", runLimit } }, runLoop: run, runBudgetUsd: 1 });
    expect(run).toHaveBeenCalledTimes(2);
    return run.mock.calls.map(([p]: any[]) => p);
  };
  it.each(["CASCADE", "COMPARE"] as const)("%s: begins with the turn the earlier one left, and with none where nothing counts turns", async (mode) => {
    for (const turn of [0, 1, 4]) {
      const [first, second] = await ask(mode, { nextStepTurn: turn });
      expect(first).not.toHaveProperty("stepTurn");
      expect(second.stepTurn).toBe(turn);
    }
    expect((await ask(mode, {}))[1]).not.toHaveProperty("stepTurn");
  });
  it.each(["CASCADE", "COMPARE"] as const)("%s: what is left of the run stays named as the run's limit, the agent's own cap does not", async (mode) => {
    const [first, second] = await ask(mode, {});
    expect(first.govContext.runLimit).toEqual(runLimit);
    expect(second.budgetUsd).toBeCloseTo(0.99);
    expect(second.govContext).toEqual({ runId: "r", runLimit: { ...runLimit, stepUsd: second.budgetUsd }, onCheckpoint: expect.any(Function) });
    const [, narrower] = await ask(mode, {}, 0.5);
    expect(narrower.budgetUsd).toBeCloseTo(0.49);
    expect(narrower.govContext.runLimit).toEqual(runLimit);
  });
  it("COMPARE: a later one fails after two answers: the better one goes along, and a failing first one leaves nothing", async () => {
    const fails = async (at: number) => {
      const err = new Error("ECONNRESET");
      let n = 0;
      const run = mk((p) => { if (n++ === at) throw err; return res({ model: p.model, finalContent: p.model === "m-a" ? GOOD : BAD }); });
      const thrown = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b", "m-c"] } },
        companyConfig: {}, loopParams: params, runLoop: run, runBudgetUsd: 5 }).catch((e: unknown) => e);
      expect(thrown).toBe(err);
      return stoppedAnswerField(thrown);
    };
    for (const at of [1, 2]) expect(await fails(at)).toEqual({ stoppedAnswer: { text: GOOD, provider: "ANTHROPIC", model: "m-a", failed: true } });
    expect(await fails(0)).toEqual({});
  });
});

describe("a step that goes on after a pause", () => {
  const HAIKU = "claude-haiku-5-5";
  const first = (over: object = {}) => ({ asked: HAIKU, model: HAIKU, provider: "ANTHROPIC" as const, text: BAD, stopReason: "end_turn", costUsd: 0.2, inputTokens: 10, outputTokens: 5, ...over });
  const begun = true as const, both = expect.closeTo(0.21, 9);
  /** What the step has spent with the first model, and with a further one. */
  const by = (further?: number): Spent[] => [{ model: HAIKU, costUsd: 0.2 }, ...(further === undefined ? [] : [{ model: STRONG, costUsd: further }])];
  type Given = { earlier: EarlierModels | null; spentBy?: Spent[] | null; actionSent?: boolean; messages?: object[]; config?: object; prior?: number; budget?: number; mode?: string; run?: ReturnType<typeof mk> };
  const goOn = async ({ earlier, spentBy = by(), actionSent, messages = [{ role: "user", content: "go" }], config = { cheapModel: HAIKU }, prior = 0.2, budget = 1, mode = "CASCADE", run = mk((p) => res({ model: p.model, finalContent: "second" })) }: Given) => ({
    run, asked: () => run.mock.calls.map(([p]: any[]) => p.model),
    ...await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: mode, modelModeConfig: config }, companyConfig: {}, runLoop: run, runBudgetUsd: budget, priorSpentUsd: prior,
      loopParams: { ...params, toolNames: [], budgetUsd: budget - prior, resumeMessages: messages as any, govContext: { runId: "r" } }, earlier, spentBy, actionSent }) });

  it("CASCADE: the kept answer stands for the first model, whichever cheap model is set by now", async () => {
    for (const config of [{ cheapModel: HAIKU }, { cheapModel: "claude-haiku-4-5" }, {}]) {
      const { asked, run, result, modeDetail } = await goOn({ earlier: { mode: "CASCADE", answers: [first()] }, config });
      expect(asked()).toEqual([STRONG]);
      // What the first one cost is in the part of the step that is spent already: it is not counted again.
      expect(run.mock.calls[0]![0].budgetUsd).toBeCloseTo(0.8);
      expect(run.mock.calls[0]![0]).not.toHaveProperty("stepTurn");
      expect(result).toMatchObject({ finalContent: "second", totalCostUsd: 0.01, totalInputTokens: 20, totalOutputTokens: 10 });
      expect(modeDetail).toMatchObject({ cheapModel: HAIKU, cheapCostUsd: 0.2, strongCostUsd: 0.01, attempts: [{ model: HAIKU, costUsd: 0.2 }, { model: STRONG, costUsd: 0.01 }] });
    }
  });
  it("CASCADE: too little is left by now, so the kept answer is the result and nothing is asked", async () => {
    const { asked, result, modeDetail } = await goOn({ earlier: { mode: "CASCADE", answers: [first()] }, prior: 0.98 });
    expect(asked()).toEqual([]);
    expect(result).toMatchObject({ finalContent: BAD, model: HAIKU, totalCostUsd: 0, totalInputTokens: 10, turns: [{ content: BAD, toolCalls: [] }] });
    expect(modeDetail).toMatchObject({ escalated: false, escalation: "skipped_budget" });
  });
  it("CASCADE: a further model that had begun goes on with what is left, and its own legs are added up", async () => {
    const earlier: EarlierModels = { mode: "CASCADE", answers: [first()], begun };
    const { asked, run, modeDetail } = await goOn({ earlier, prior: 0.98, spentBy: by(0.3), config: { confidenceThreshold: 0 } });
    expect(asked()).toEqual([STRONG]);
    expect(run.mock.calls[0]![0].budgetUsd).toBeCloseTo(0.02);
    expect(modeDetail).toMatchObject({ escalated: true, cheapCostUsd: 0.2 });
    // Everything since then is the further model's, also a paid action of its own that ran when the step went on.
    expect(modeDetail.strongCostUsd).toBeCloseTo(0.79);
  });
  it("CASCADE: a further model that had begun, and nothing is left: the first answer stands, and the record names both models", async () => {
    const earlier: EarlierModels = { mode: "CASCADE", answers: [first()], begun };
    for (const [given, escalation] of [[{ prior: 0.5, config: { budgetUsdCap: 0.5 } }, "skipped_budget_cap"], [{ prior: 1 }, "skipped_budget"]] as const) {
      const none = await goOn({ earlier, spentBy: by(0.1), ...given });
      expect(none.asked()).toEqual([]);
      expect(none.result).toMatchObject({ finalContent: BAD, model: HAIKU, totalCostUsd: 0 });
      const cost = expect.closeTo(given.prior - 0.2, 9);
      expect(none.modeDetail).toMatchObject({ escalated: true, escalation, cheapCostUsd: 0.2, strongCostUsd: cost,
        attempts: [{ role: "cheap", model: HAIKU, costUsd: 0.2 }, { role: "strong", model: STRONG, actualModel: null, costUsd: cost, confidence: null }] });
      expect(none.note).toContain("stays done");
      expect(none.modeDetail).not.toHaveProperty("otherModels");
    }
    const unasked = await goOn({ earlier: { mode: "CASCADE", answers: [first()] }, prior: 0.5, config: { budgetUsdCap: 0.5 } });
    expect([unasked.modeDetail.escalated, unasked.note]).toEqual([false, undefined]);
  });
  it("CASCADE: what the first model spent before the pause is part of its cost, here and in what is kept", async () => {
    const run = mk((p) => res({ model: p.model, finalContent: p.model === STRONG ? "second" : BAD }));
    const { asked, result, modeDetail } = await goOn({ earlier: null, run });
    expect(asked()).toEqual([HAIKU, STRONG]);
    // The step adds the earlier legs itself.
    expect(result.totalCostUsd).toBeCloseTo(0.02);
    expect(modeDetail).toMatchObject({ cheapCostUsd: both, strongCostUsd: 0.01, attempts: [{ costUsd: both }, { costUsd: 0.01 }] });
    const checkpoint = { messages: [{ role: "assistant", content: "x" }], turn: 1, costSoFarUsd: 0.01 };
    expect(readEarlierModels((run.mock.calls[1]![0] as any).govContext.onCheckpoint(checkpoint))).toMatchObject({ answers: [{ costUsd: both }], begun: true });
    expect(readSpentBy((run.mock.calls[1]![0] as any).govContext.onCheckpoint(checkpoint))).toEqual([{ model: HAIKU, costUsd: both }, { model: STRONG, costUsd: 0.01 }]);
  });
  it("nothing is left and there is no answer to choose: no model is asked with an empty budget, the step says so", async () => {
    const run = mk((p) => res({ model: p.model }));
    const compared = { mode: "COMPARE", config: { compareModels: ["m-new", "m-other"], budgetUsdCap: 0.2 }, run };
    const answers = [first({ text: BAD }), first({ asked: "m-b", model: "m-b", text: GOOD }), first({ asked: "m-c", model: "m-c", text: BAD })];
    const refused = async (given: Given) => goOn(given).then(() => { throw new Error("went on"); }, (e: Error) => e);
    const changed = await refused({ ...compared, earlier: { mode: "COMPARE", answers } });
    expect(changed.message).toBe(STEP_LIMIT_USED);
    // The best answer so far stays with the step, and nobody reads it as the answer of a model that failed.
    expect(keptAnswer(changed)).toEqual({ text: GOOD, provider: "ANTHROPIC", model: "m-b" });
    for (const mode of ["COMPARE", "CASCADE"]) {
      const begins = await refused({ ...compared, mode, earlier: null, budget: Infinity });
      expect([begins.message, keptAnswer(begins)]).toEqual([STEP_LIMIT_USED, undefined]);
    }
    const messages = [{ role: "user", content: "go" }, { role: "tool", content: "{}" }];
    const said = async (given: object) => (await refused({ ...compared, mode: "CASCADE", earlier: null, budget: Infinity, messages, ...given })).message;
    expect([await said({}), await said({ actionSent: true })]).toEqual([STEP_LIMIT_USED_AFTER_WORK, STEP_LIMIT_USED_AFTER_ACTION]);
    expect(run).not.toHaveBeenCalled();
  });
  it("CASCADE: the answer is no longer weak for a lower threshold: nothing more is asked", async () => {
    const { asked, modeDetail } = await goOn({ earlier: { mode: "CASCADE", answers: [first()] }, config: { confidenceThreshold: 0 } });
    expect([asked(), modeDetail.escalation]).toEqual([[], "not_needed"]);
  });
  it("COMPARE: only the models without an answer are asked; one that is no longer compared counts for nothing", async () => {
    const compareModels = ["m-a", "m-b", "m-c"];
    const earlier: EarlierModels = { mode: "COMPARE", answers: [first({ asked: "m-gone", text: GOOD }), first({ asked: "m-b", model: "m-b", text: GOOD })] };
    const { asked, result, modeDetail } = await goOn({ mode: "COMPARE", config: { compareModels }, earlier, run: mk((p) => res({ model: p.model, finalContent: BAD })) });
    expect(asked()).toEqual(["m-a", "m-c"]);
    expect(result).toMatchObject({ finalContent: GOOD, model: "m-b", totalCostUsd: 0.02, totalInputTokens: 30 });
    expect((modeDetail.candidates as any[]).map((c) => [c.model, c.costUsd, c.selected])).toEqual([["m-a", 0.01, false], ["m-b", 0.2, true], ["m-c", 0.01, false]]);
  });
  it("CASCADE: both models go by one name: the further one's cost is what the first answer did not take", async () => {
    const earlier: EarlierModels = { mode: "CASCADE", answers: [first({ asked: STRONG, model: STRONG })], begun };
    const { modeDetail } = await goOn({ earlier, prior: 0.5, spentBy: [{ model: STRONG, costUsd: 0.5 }] });
    expect(modeDetail).toMatchObject({ cheapCostUsd: 0.2, strongCostUsd: expect.closeTo(0.31, 9) });
    expect(modeDetail).not.toHaveProperty("otherModels");
  });
  it("CASCADE: the further model was exchanged during the pause: each one has its own cost", async () => {
    const earlier: EarlierModels = { mode: "CASCADE", answers: [first()], begun }, spentBy = [...by(), { model: "m-old", costUsd: 0.3 }];
    const on = await goOn({ earlier, prior: 0.5, spentBy });
    expect(on.modeDetail).toMatchObject({ strongCostUsd: 0.01, attempts: [{ model: HAIKU }, { model: STRONG }], otherModels: [{ model: "m-old", costUsd: expect.closeTo(0.3, 9) }] });
    const none = await goOn({ earlier, prior: 1, spentBy });
    expect(none.modeDetail).toMatchObject({ attempts: [{ model: HAIKU, costUsd: 0.2 }, { model: "m-old", costUsd: expect.closeTo(0.8, 9) }] });
  });
  it("a cost that no model is on record for is named as such, and the rounding of the step's row is not", async () => {
    const config = { cheapModel: HAIKU, confidenceThreshold: 0 };
    expect((await goOn({ earlier: null, spentBy: null, config })).modeDetail).toMatchObject({ cheapCostUsd: 0.01, otherModels: [{ model: null, costUsd: 0.2 }] });
    const kept = await goOn({ earlier: { mode: "CASCADE", answers: [first()] }, prior: 0.2000004, config });
    expect(kept.modeDetail).not.toHaveProperty("otherModels");
  });
  it("one model only: the record is as it was, and names the ones before a change of the mode", async () => {
    const same = await goOn({ mode: "DIRECT", earlier: null, spentBy: [{ model: STRONG, costUsd: 0.2 }] });
    expect(same.modeDetail).toEqual({ requested: "DIRECT", source: "agent", effective: "DIRECT" });
    const changed = await goOn({ mode: "DIRECT", earlier: null, spentBy: [{ model: HAIKU, costUsd: 0 }, { model: STRONG, costUsd: 0.2 }] });
    expect(changed.modeDetail).toMatchObject({ attempts: [{ role: "direct", model: STRONG, costUsd: both }], otherModels: [{ model: HAIKU, costUsd: 0 }] });
  });
  it("COMPARE: a model that is skipped by now keeps the line of what it was paid before", async () => {
    const { modeDetail } = await goOn({ mode: "COMPARE", config: { compareModels: [HAIKU, "m-b"] }, prior: 0.98,
      earlier: { mode: "COMPARE", answers: [first()] }, spentBy: [...by(), { model: "m-b", costUsd: 0.78 }] });
    expect(modeDetail).toMatchObject({ candidates: [{ model: HAIKU, costUsd: 0.2 }, { model: "m-b", skipped: "budget" }], otherModels: [{ model: "m-b", costUsd: expect.closeTo(0.78, 9) }] });
  });
  it("answers of another mode are not taken for its own", async () => {
    const other = await goOn({ earlier: { mode: "COMPARE", answers: [first()] }, run: mk((p) => res({ model: p.model, finalContent: BAD })) });
    expect(other.asked()).toEqual([HAIKU, STRONG]);
    // The model is asked anew, and both of its calls are its cost.
    expect(other.modeDetail).toMatchObject({ cheapCostUsd: both, strongCostUsd: 0.01 });
    expect(other.modeDetail).not.toHaveProperty("otherModels");
    const direct = await goOn({ mode: "DIRECT", earlier: { mode: "CASCADE", answers: [first()] } });
    expect(direct.asked()).toEqual([STRONG]);
  });

  describe("what a checkpoint of a further model carries", () => {
    const saved = async (given: Given | null, checkpoints: object[], mode = "CASCADE", config: object = { cheapModel: HAIKU }) => {
      const run = mk((p) => p.model === STRONG ? res({ model: p.model }) : res({ model: p.model, finalContent: BAD, unpricedTurns: 1 }));
      if (given) await goOn({ ...given, run });
      else await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: mode, modelModeConfig: config }, companyConfig: {}, runLoop: run, runBudgetUsd: 1,
        loopParams: { ...params, toolNames: [], govContext: { runId: "r" } } });
      const calls = run.mock.calls.map(([p]: any[]) => p);
      return { calls, kept: checkpoints.map((c) => readEarlierModels(calls.at(-1)!.govContext.onCheckpoint(c))) };
    };
    const go = { role: "user", content: "go" }, answer = { role: "assistant", content: "x" };
    const cp = (messages: object[], costSoFarUsd = 0) => ({ messages, turn: 0, costSoFarUsd });

    it("CASCADE: the first answer, and from its first turn on that the further model has begun", async () => {
      const { calls, kept } = await saved(null, [cp([go]), cp([go, answer], 0.1), cp([go], 0.1)]);
      const expected = { mode: "CASCADE", answers: [{ ...first({ costUsd: 0.01 }) }] };
      expect(kept).toEqual([expected, { ...expected, begun }, expected]);
      const spent = calls.map((c) => [cp([go]), cp([go, answer], 0.1)].map((c2) => readSpentBy(c.govContext.onCheckpoint(c2))));
      const one = { model: HAIKU, costUsd: 0.01, unpriced: 1 };
      expect(spent).toEqual([[null, [{ model: HAIKU, costUsd: 0.1 }]], [[one], [one, { model: STRONG, costUsd: 0.1 }]]]);
      expect(calls[0]!.govContext.onCheckpoint(cp([go, answer]))).not.toHaveProperty("earlierModels");
    });
    it("CASCADE after a pause: the same answer again, and when the further model began", async () => {
      const earlier: EarlierModels = { mode: "CASCADE", answers: [first()], begun };
      expect((await saved({ earlier, prior: 0.5 }, [cp([go], 0.1)])).kept).toEqual([earlier]);
    });
    it("CASCADE: turns of the first model that stand in the messages do not count as the further model's", async () => {
      const messages = [go, answer, { role: "tool", content: "{}" }, go];
      const { kept } = await saved({ earlier: null, messages }, [cp(messages), cp([...messages, { ...answer }])]);
      expect(kept.map((k) => k!.begun)).toEqual([undefined, true]);
    });
    it("COMPARE after a pause: the answers from before it and the ones since", async () => {
      const earlier: EarlierModels = { mode: "COMPARE", answers: [first()] };
      const { calls, kept } = await saved({ earlier, mode: "COMPARE", config: { compareModels: [HAIKU, "m-b", STRONG] } }, [cp([go])]);
      expect(calls.map((c) => c.model)).toEqual(["m-b", STRONG]);
      expect(kept[0]!.answers.map((a) => [a.asked, a.costUsd])).toEqual([[HAIKU, 0.2], ["m-b", 0.01]]);
    });
    it("COMPARE with other models by now: what was answered goes along, and the first new one is asked with a small rest too", async () => {
      const earlier: EarlierModels = { mode: "COMPARE", answers: [first(), first({ asked: "m-b" })] };
      const given = { earlier, mode: "COMPARE", config: { compareModels: ["m-new", "m-b"] } };
      const { calls, kept } = await saved(given, [cp([go])]);
      expect(calls.map((c) => c.model)).toEqual(["m-new"]);
      expect(kept).toEqual([earlier]);
      const little = { ...given, prior: 0.98 };
      expect((await goOn(little)).asked()).toEqual([]);
      const other = await goOn({ ...little, config: { compareModels: ["m-new", "m-other"] } });
      expect(other.asked()).toEqual(["m-new"]);
      expect(other.run.mock.calls[0]![0].budgetUsd).toBeCloseTo(0.02);
    });
    it("COMPARE: every answer so far", async () => {
      const { kept } = await saved(null, [cp([go])], "COMPARE", { compareModels: [HAIKU, "m-b", STRONG] });
      expect(kept[0]!.answers.map((a) => a.asked)).toEqual([HAIKU, "m-b"]);
      expect(kept[0]).not.toHaveProperty("begun");
    });
    it("anything that is not exactly such a record counts as none", () => {
      const good = { mode: "CASCADE", answers: [first()] };
      expect(readEarlierModels({ earlierModels: good })).toEqual(good);
      for (const bad of [null, undefined, "x", {}, { ...good, mode: "DIRECT" }, { ...good, answers: [] }, { ...good, answers: [null] }, { ...good, answers: [first({ text: 1 })] },
        { ...good, answers: [first(), first({ costUsd: -1 })] }, { ...good, begun: null }, { ...good, begun: 1 }]) {
        expect(readEarlierModels({ earlierModels: bad })).toBeNull();
      }
      const one = { model: HAIKU, costUsd: 0.1 };
      expect(readSpentBy({ spentBy: [one, { model: null, costUsd: 0 }] })).toHaveLength(2);
      for (const bad of [null, undefined, "x", [], [null], [{ costUsd: 1 }], [one, { ...one, costUsd: -1 }], [{ ...one, unpriced: 0.5 }]]) {
        expect(readSpentBy({ spentBy: bad })).toBeNull();
        expect(unpricedEarlier({ spentBy: bad })).toBe(0);
      }
      expect([null, undefined, "x", []].map(readEarlierModels)).toEqual([null, null, null, null]);
      expect(unpricedEarlier({ spentBy: [{ ...one, unpriced: 2 }, one, { ...one, unpriced: 1 }] })).toBe(3);
      expect(withSpent([{ ...one, unpriced: 2 }, { model: "m-b", costUsd: 1 }], { ...one, unpriced: 1 })).toEqual([{ model: "m-b", costUsd: 1 }, { model: HAIKU, costUsd: 0.2, unpriced: 3 }]);
    });
  });
});
