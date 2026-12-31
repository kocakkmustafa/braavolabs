import { describe, expect, it, vi } from "vitest";

vi.mock("../../config/env", () => ({ env: { OFFLINE_MODE: false } }));
vi.mock("../db", () => ({ prisma: {} }));
vi.mock("../logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import * as web from "../../../../ui/lib/model-lists";
import { isModelCompatibleWithProvider, LOCAL_PROVIDERS, PROVIDER_DEFAULT_MODELS, PROVIDER_MODELS, resolveModelForProvider, supportsNativeToolUse, type AIProviderType } from "../../services/ai-client";
import { REAL_RUN_DEFAULT_MODELS, REAL_RUN_PRICES } from "../../modules/bench/real-run/pricing";
import { listPrice, settledMicros, worstCaseMicros } from "../../modules/spend-cap/route-policy";
import { priceForModel } from "../modelPricing";
import { listPrice } from "../../modules/spend-cap/route-policy";
import { ENDED_MODELS, isRetiredModel, NEW_AGENT_MODEL, refusesTheModel, RETIRED_MODELS } from "../retired-models";

const cloud = (Object.keys(PROVIDER_MODELS) as AIProviderType[]).filter((p) => !LOCAL_PROVIDERS.has(p));
const bound = { inputBytes: 1000, messageCount: 1, maxOutputTokens: 100 };

describe("offered and retired models", () => {
  it("the web holds the same three lists", () => {
    expect(web.ENDED_MODELS).toEqual(ENDED_MODELS);
    expect(web.OFFERED_MODELS).toEqual(PROVIDER_MODELS);
    expect(web.RETIRED_MODELS).toEqual(RETIRED_MODELS);
  });

  it("no name is both, and every default is offered and can use tools", () => {
    for (const p of cloud) {
      for (const m of PROVIDER_MODELS[p]) expect([p, m, isRetiredModel(p, m)]).toEqual([p, m, false]);
      expect(PROVIDER_MODELS[p]).toContain(PROVIDER_DEFAULT_MODELS[p]);
      expect(supportsNativeToolUse(p, PROVIDER_DEFAULT_MODELS[p])).toBe(true);
    }
    expect(PROVIDER_MODELS.ANTHROPIC).toContain(NEW_AGENT_MODEL);
  });

  it("no default is a name that any provider has ended, a local or own endpoint included; a stored old name still stays", () => {
    const ended = Object.entries(PROVIDER_DEFAULT_MODELS).filter(([, m]) => cloud.some((p) => isRetiredModel(p, m)));
    expect(ended).toEqual([]);
    expect(resolveModelForProvider("KIMI", null, null)).toBe("kimi-k3.1-pro");
    expect(resolveModelForProvider("KIMI", null, "moonshot-v1-128k")).toBe("moonshot-v1-128k");
    expect(resolveModelForProvider("CUSTOM", null, "gpt-4o")).toBe("gpt-4o");
  });

  it("every offered cloud model has a price of its own; the free ones and one with a changing price stay unknown to the limit", () => {
    const unknown = cloud.flatMap((p) => PROVIDER_MODELS[p]).filter((m) => worstCaseMicros(m, bound) === null);
    expect(unknown).toEqual(["meta-llama/llama-3.3-70b-instruct", "glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"]);
  });

  it("a name without a known price is refused by the limit, also next to a known one", () => {
    for (const m of ["gpt-6-sol-preview", "gpt-6.2-sol", "gemini-9", "qwen4-max-2027-01-01", ""]) expect(listPrice(m)).toBeNull();
  });

  it("the settled cost of GPT-6 knows the higher rate of a long prompt, and the hold covers it", () => {
    expect(settledMicros("gpt-6-sol", 272_000, 0)).toBe(544_000n);
    expect(settledMicros("gpt-6-sol", 300_000, 1000)).toBe(1_215_000n);
    expect(worstCaseMicros("gpt-6-sol", { inputBytes: 300_000, messageCount: 1, maxOutputTokens: 1000 })!).toBeGreaterThanOrEqual(1_215_000n);
  });

  it("old names stay with their provider and keep a price", () => {
    for (const [p, names] of Object.entries(RETIRED_MODELS) as Array<[AIProviderType, string[]]>) {
      for (const m of names) {
        expect(resolveModelForProvider(p, m, "tenant-model")).toBe(m);
        expect(isModelCompatibleWithProvider("OLLAMA", m)).toBe(false);
      }
    }
    for (const m of ["gpt-4o", "gemini-1.5-pro", "deepseek-chat", "moonshot-v1-128k", "qwen-max", "mistral-large-latest", "llama-3.3-70b-versatile"]) {
      expect(priceForModel(m)).not.toBeNull();
    }
  });

  it("a snapshot counts as the model it is a snapshot of, a longer name does not", () => {
    for (const [p, m] of [["OPENAI", "gpt-4o-2024-08-06"], ["OPENAI", "gpt-4-turbo-2024-04-09"], ["OPENAI", "gpt-4.1-2025-04-14"],
      ["ANTHROPIC", "claude-sonnet-4-5-20250929"], ["GOOGLE", "gemini-1.5-pro-002"], ["KIMI", " Kimi-K2.6 "]]) {
      expect([m, isRetiredModel(p, m), web.isRetiredModel(m, p)]).toEqual([m, true, true]);
    }
    for (const [p, m] of [["OPENAI", "gpt-4o-mine"], ["OPENAI", "gpt-5.2"], ["ANTHROPIC", "claude-haiku-4-5-20251001"], ["GOOGLE", "gemini-pro-latest"],
      ["GOOGLE", "gemini-2.5-flash-lite"], ["GROQ", "gpt-4o"], ["constructor", "name"]]) {
      expect([m, isRetiredModel(p, m), web.isRetiredModel(m, p)]).toEqual([m, false, false]);
    }
  });

  it("a name that was never offered here has no price, because the listed one is another provider's", () => {
    for (const m of Object.values(ENDED_MODELS).flat()) expect([m, listPrice(m)]).toEqual([m, null]);
  });

  it("an ended name stays with its provider and is not swapped", () => {
    for (const [p, names] of Object.entries(ENDED_MODELS) as Array<[AIProviderType, string[]]>) {
      for (const m of names) expect(resolveModelForProvider(p, m, "tenant-model")).toBe(m);
    }
    expect(resolveModelForProvider("OPENAI", "gpt-9", "tenant-model")).toBe("tenant-model");
  });

  it("a local server or an own endpoint is asked for the names it may have", () => {
    for (const p of ["OLLAMA", "LMSTUDIO", "CUSTOM"] as const) {
      for (const m of ["gpt-6-sol", "gpt-4.1", "openai/gpt-oss-120b", "deepseek-v4-pro:cloud", "kimi-k3", "gpt-oss:20b"]) {
        expect(resolveModelForProvider(p, m, "tenant-model")).toBe(m);
      }
      for (const m of ["gpt-4o", "gpt-oss-120b", "glm-4.7-flash", "claude-sonnet-5-5"]) expect(resolveModelForProvider(p, m, "tenant-model")).toBe("tenant-model");
    }
  });

  it("the live comparison names offered models with a price", () => {
    for (const [p, m] of Object.entries(REAL_RUN_DEFAULT_MODELS)) {
      expect(PROVIDER_DEFAULT_MODELS[p as AIProviderType]).toBe(m);
      expect(REAL_RUN_PRICES[`${p}/${m}`]).toMatchObject(priceForModel(m)!);
    }
  });

  it("only a refusal about the model counts", () => {
    expect(refusesTheModel(410, "")).toBe(true);
    expect(refusesTheModel(404, "The model `gpt-4o` does not exist or you do not have access to it.")).toBe(true);
    expect(refusesTheModel(404, "Invalid URL (POST /chat/completions)")).toBe(false);
    expect(refusesTheModel(404, "No endpoints found matching your data policy")).toBe(false);
    expect(refusesTheModel(400, "tool calling is not supported with this model")).toBe(false);
    expect(refusesTheModel(400, "The model gpt-4 is not supported")).toBe(true);
    expect(refusesTheModel(400, "Model Not Exist")).toBe(true);
    expect(refusesTheModel(400, '{"error":{"message":"google/gemini-pro-1.5 is not a valid model ID"}}')).toBe(true);
    expect(refusesTheModel(404, '{"error":{"message":"No endpoints found for openai/gpt-4o.","code":404}}')).toBe(true);
    expect(refusesTheModel(404, "No endpoints found for openai/gpt-4o that support tool use")).toBe(false);
    expect(refusesTheModel(404, '{"type":"error","error":{"type":"not_found_error","message":"model: claude-opus-4"}}')).toBe(true);
    expect(refusesTheModel(400, "this model's maximum context length is 8192 tokens")).toBe(false);
    expect(refusesTheModel(401, "model not found")).toBe(false);
  });

  it("the web does not call a name retired that one provider still offers", () => {
    expect(web.isRetiredModel("glm-4.7")).toBe(false);
    expect(web.isRetiredModel("glm-4.7", "CEREBRAS")).toBe(true);
    expect(web.isRetiredModel(" GPT-4o ")).toBe(true);
    expect(web.isRetiredModel(null)).toBe(false);
  });
});
