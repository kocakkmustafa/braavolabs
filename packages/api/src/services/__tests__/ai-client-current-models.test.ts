/**
 * What the current models want on the wire (provider pages read 2026-12-25). Recorded answers are made up, fetch and
 * the Anthropic SDK are mocked: nothing leaves this machine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config/env", () => ({ env: { OFFLINE_MODE: false, NATIVE_TOOLUSE_PROVIDERS: undefined } }));
vi.mock("../../lib/db", () => ({ prisma: { userAIConfig: { findUnique: vi.fn(), upsert: vi.fn() } } }));
vi.mock("../../lib/encryption", () => ({ decryptForTenant: vi.fn(), encryptForTenant: vi.fn(() => "encrypted") }));
vi.mock("../../lib/ssrf", () => ({
  assertSafeExternalUrl: async () => {},
  safeExternalFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  SsrfError: class SsrfError extends Error {},
}));
vi.mock("../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const anthropicCreate = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/sdk", () => ({
  default: class { messages = { create: (...a: unknown[]) => anthropicCreate(...a) }; },
}));

import { chatCompletion, PROVIDER_DEFAULT_MODELS, ToolsUnsupportedError, toGeminiContents, type AIClientConfig, type ChatMessage, type ChatToolDef } from "../ai-client";
import { readManagerCheckpoint } from "../../modules/pipeline/manager-checkpoint";
import { noChargeFailure } from "../../lib/provider-authority";
import { markWire, mintSingleSend } from "../../lib/single-send";
import { classifyProviderError } from "../provider-chain";

const tools: ChatToolDef[] = [{ name: "check_flight", description: "d", parameters: { type: "object", properties: {} } }];
const ask: ChatMessage[] = [{ role: "user", content: "Is AA100 late?" }];
const cfg = (provider: AIClientConfig["provider"], model: string, more: Partial<AIClientConfig> = {}): AIClientConfig =>
  ({ provider, model, apiKey: "k", ...more });

const fetchMock = vi.fn();
const answer = (body: unknown, status = 200) =>
  fetchMock.mockResolvedValueOnce(new Response(typeof body === "string" ? body : JSON.stringify(body), { status }));
const sent = (call = 0) => JSON.parse(fetchMock.mock.calls[call][1].body as string);
const gemini = (parts: unknown[], finishReason = "STOP") =>
  ({ candidates: [{ content: { role: "model", parts }, finishReason }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 7 } });
const chat = (message: unknown, finish_reason = "stop") =>
  ({ choices: [{ message, finish_reason }], usage: { prompt_tokens: 5, completion_tokens: 7 } });

beforeEach(() => { vi.stubGlobal("fetch", fetchMock); fetchMock.mockReset(); anthropicCreate.mockReset(); });
afterEach(() => vi.unstubAllGlobals());

describe("Gemini: a signed tool call goes back as it came", () => {
  const google = cfg("GOOGLE", "gemini-3.5-flash-lite");
  const parallel = gemini([
    { text: "weighing it", thought: true },
    { functionCall: { id: "fc-a", name: "check_flight", args: { flight: "AA100" } }, thoughtSignature: "c2lnLWE=" },
    { functionCall: { id: "fc-b", name: "check_flight", args: { flight: "AA200" } } },
  ]);

  async function firstTurn() {
    answer(parallel);
    const result = await chatCompletion(google, "s", ask, 100, { tools });
    const messages: ChatMessage[] = [...ask, { role: "assistant", content: result.content, toolCalls: result.toolCalls },
      { role: "tool", toolCallId: "fc-a", content: '{"late":true}' }, { role: "tool", toolCallId: "fc-b", content: "on time" }];
    return { result, messages };
  }

  it("returns signature and ids on the same parts, all calls before all answers", async () => {
    const { result, messages } = await firstTurn();
    expect(result.content).toBe("");
    expect(result.stopReason).toBe("tool_calls");
    answer(gemini([{ text: "AA100 is late." }]));
    await chatCompletion(google, "s", messages, 100, { tools });
    expect(sent(1).systemInstruction).toEqual({ parts: [{ text: "s" }] });
    expect(sent(1).contents.slice(1)).toEqual([
      { role: "model", parts: [
        { functionCall: { id: "fc-a", name: "check_flight", args: { flight: "AA100" } }, thoughtSignature: "c2lnLWE=" },
        { functionCall: { id: "fc-b", name: "check_flight", args: { flight: "AA200" } } },
      ] },
      { role: "user", parts: [
        { functionResponse: { id: "fc-a", name: "check_flight", response: { late: true } } },
        { functionResponse: { id: "fc-b", name: "check_flight", response: { result: "on time" } } },
      ] },
    ]);
  });

  it("survives the stored transcript of a step and of a manager", async () => {
    const { messages } = await firstTurn();
    const stored = JSON.parse(JSON.stringify(messages));
    expect(toGeminiContents(stored, google.model)).toEqual(toGeminiContents(messages, google.model));
    expect(toGeminiContents(readManagerCheckpoint({ messages: stored })!, google.model)).toEqual(toGeminiContents(messages, google.model));
  });

  it("does not send it to another model, which gets the fixed text of Google's page instead", async () => {
    const { messages } = await firstTurn();
    const other = JSON.stringify(toGeminiContents(messages, "gemini-helium"));
    expect(other).not.toContain("c2lnLWE=");
    expect(other).not.toContain('"id"');
    expect(other.match(/skip_thought_signature_validator/g)).toHaveLength(1);
    answer(chat({ content: "ok" }));
    await chatCompletion(cfg("OPENAI", "gpt-6-sol"), "s", messages, 100, { tools });
    expect(JSON.stringify(sent(1))).not.toMatch(/c2lnLWE=|carry/);
  });

  it("an older model gets neither text nor id", () => {
    const contents = toGeminiContents([...ask, { role: "assistant", content: "", toolCalls: [{ id: "x", name: "t", argumentsJson: "{}" }] }], "gemini-2.5-pro");
    expect(contents[1]).toEqual({ role: "model", parts: [{ functionCall: { name: "t", args: {} } }] });
  });

  it("a missing signature is not taken for a model without tools", async () => {
    answer({ error: { message: "Function call `check_flight` is missing a `thought_signature`." } }, 400);
    const err = await chatCompletion(google, "s", ask, 100, { tools }).catch((e) => e);
    expect(err).not.toBeInstanceOf(ToolsUnsupportedError);
    expect(err.message).toBe("GOOGLE API error 400");
  });

  it.each([
    ["the prompt", { promptFeedback: { blockReason: "PROHIBITED_CONTENT" }, usageMetadata: { promptTokenCount: 5 } }, "PROHIBITED_CONTENT"],
    ["the answer", { ...gemini([], "SAFETY") }, "SAFETY"],
  ])("tells a refusal of %s", async (_what, body, reason) => {
    answer(body);
    const result = await chatCompletion(google, "s", ask, 100);
    expect(result).toMatchObject({ stopReason: "refused", content: "" });
  });

  it("keeps text that came before a refusal, and an ordinary end stays ordinary", async () => {
    answer(gemini([{ text: "half" }], "RECITATION"));
    expect(await chatCompletion(google, "s", ask, 100)).toMatchObject({ stopReason: "refused", content: "half" });
    answer(gemini([{ text: "done" }]));
    expect(await chatCompletion(google, "s", ask, 100)).toMatchObject({ stopReason: "stop", content: "done" });
  });

  it("the compatible address: the call's own extra field goes back, to the same model only", async () => {
    const own = cfg("CUSTOM", "gemini-3.5-flash-lite", { baseUrl: "https://compatible.example/v1" });
    const extra_content = { google: { thought_signature: "c2lnLWM=" } };
    answer(chat({ content: null, tool_calls: [{ id: "c1", type: "function", extra_content, function: { name: "check_flight", arguments: "{}" } }] }, "tool_calls"));
    const { toolCalls } = await chatCompletion(own, "s", ask, 100, { tools });
    const next: ChatMessage[] = [...ask, { role: "assistant", content: "", toolCalls }, { role: "tool", toolCallId: "c1", content: "x" }];
    answer(chat({ content: "ok" }));
    await chatCompletion(own, "s", next, 100, { tools });
    expect(sent(1).messages[2].tool_calls[0]).toEqual({ id: "c1", type: "function", extra_content, function: { name: "check_flight", arguments: "{}" } });
    answer(chat({ content: "ok" }));
    await chatCompletion({ ...own, model: "other" }, "s", next, 100, { tools });
    expect(sent(2).messages[2].tool_calls[0]).not.toHaveProperty("extra_content");
  });
});

describe("Chat Completions: fields by model", () => {
  it.each([
    ["OPENAI", "gpt-6-sol", { max_completion_tokens: 100, reasoning_effort: "none" }],
    ["OPENAI", "gpt-6-luna", { max_completion_tokens: 100, reasoning_effort: "none" }],
    ["OPENAI", "gpt-6.2-sol", { max_completion_tokens: 100 }], // refuses "none"
    ["OPENAI", "gpt-4o", { max_tokens: 100 }],
    ["DEEPSEEK", "deepseek-flash", { max_tokens: 100, thinking: { type: "disabled" } }],
    ["DEEPSEEK", "deepseek-chat", { max_tokens: 100 }],
    ["QWEN", "qwen4-max", { max_tokens: 100, enable_thinking: false }],
    ["QWEN", "qwen-max", { max_tokens: 100 }],
    ["MISTRAL", "mistral-small-latest", { max_tokens: 100 }],
    ["MISTRAL", "mistral-large-4-0", { max_tokens: 100, reasoning_effort: "low" }],
    ["KIMI", "kimi-k3.1-pro", { max_completion_tokens: 100 }],
    ["GROQ", "openai/gpt-oss-120b", { max_tokens: 100 }],
    ["OPENROUTER", "openai/gpt-6-sol", { max_tokens: 100 }],
    ["CUSTOM", "gpt-6-sol", { max_completion_tokens: 100, reasoning_effort: "none" }],
    ["CUSTOM", "gpt-4o", { max_tokens: 100 }],
    ["CUSTOM", "gpt-oss-120b", { max_tokens: 100 }],
    ["CUSTOM", "qwen4-max", { max_tokens: 100 }],
  ] as const)("%s %s", async (provider, model, fields) => {
    answer(chat({ content: "ok" }));
    await chatCompletion(cfg(provider, model, provider === "CUSTOM" ? { baseUrl: "https://compatible.example/v1" } : {}), "s", ask, 100, { tools });
    const { model: m, messages, tools: t, tool_choice, ...rest } = sent();
    expect(rest).toEqual(fields);
    expect([m, messages.length, t.length, tool_choice]).toEqual([model, 2, 1, "auto"]);
  });

  describe("an own endpoint without a named model", () => {
    const own = cfg("CUSTOM", PROVIDER_DEFAULT_MODELS.CUSTOM, { baseUrl: "https://compatible.example/v1" });
    /** A server that refuses the fields it does not take, as its kind does; `unknown` lists them. */
    const server = (unknown: string[], text: (field: string) => string, status = 400) => fetchMock.mockImplementation(async (_url, init) => {
      const body = JSON.parse(init.body as string);
      const field = unknown.find((f) => f in body);
      return field ? new Response(JSON.stringify({ error: { message: text(field) } }), { status })
        : new Response(JSON.stringify(chat({ content: "OK" })), { status: 200 });
    });
    const forms = () => fetchMock.mock.calls.map((_, i) => { const { model: _m, messages: _s, tools: _t, tool_choice: _c, ...rest } = sent(i); return rest; });
    const newer = { max_completion_tokens: 8, reasoning_effort: "none" };

    it("OpenAI behind it: one request in the form its model takes", async () => {
      server(["max_tokens"], (f) => `Unsupported parameter: '${f}' is not supported with this model. Use 'max_completion_tokens' instead.`);
      expect(await chatCompletion(own, "s", ask, 8)).toMatchObject({ content: "OK", stopReason: "stop" });
      expect(forms()).toEqual([newer]);
    });

    it.each(["max_completion_tokens", "reasoning_effort"])("a compatible server that refuses %s: once more in the older form", async (field) => {
      server([field], (f) => `[{'type': 'literal_error', 'loc': ('body', '${f}')}]`);
      expect(await chatCompletion(own, "s", ask, 8, { tools })).toMatchObject({ content: "OK" });
      expect(forms()).toEqual([newer, { max_tokens: 8 }]);
    });

    it("the refusal may be a 422, as well as a 400", async () => {
      server(["max_completion_tokens"], (f) => `unknown field ${f}`, 422);
      expect(await chatCompletion(own, "s", ask, 8)).toMatchObject({ content: "OK" });
      expect(forms()).toEqual([newer, { max_tokens: 8 }]);
    });

    it.each([401, 402, 403, 404, 409, 413, 429, 500, 503])("the same words with a %i stay one request", async (status) => {
      server(["max_completion_tokens"], (f) => `unknown field ${f}`, status);
      await expect(chatCompletion(own, "s", ask, 8)).rejects.toMatchObject({ status });
      expect(forms()).toEqual([newer]);
    });

    it("the claim lost between the two requests: the second one is not sent", async () => {
      server(["max_completion_tokens"], (f) => `unknown field ${f}`);
      await expect(chatCompletion(own, "s", ask, 8, { assertResumeClaim: async () => { throw new Error("claim lost"); } })).rejects.toThrow("claim lost");
      expect(forms()).toEqual([newer]);
    });

    it("both forms refused: two requests, then the refusal", async () => {
      server(["max_completion_tokens", "max_tokens"], (f) => `unknown field ${f}, not max_completion_tokens`);
      await expect(chatCompletion(own, "s", ask, 8)).rejects.toMatchObject({ status: 400 });
      expect(forms()).toEqual([newer, { max_tokens: 8 }]);
    });

    it("any other refusal, one about tools, and a governed send stay one request", async () => {
      server(["model"], () => "The model `gpt-6-sol` does not exist");
      await expect(chatCompletion(own, "s", ask, 8)).rejects.toMatchObject({ status: 400 });
      server(["model"], () => "Function tools with reasoning_effort are not supported for this model");
      await expect(chatCompletion(own, "s", ask, 8, { tools })).rejects.toBeInstanceOf(ToolsUnsupportedError);
      server(["reasoning_effort"], (f) => `unknown field ${f}`);
      await expect(chatCompletion(own, "s", ask, 8, { singleSend: mintSingleSend() })).rejects.toMatchObject({ status: 400 });
      expect(forms()).toEqual([newer, newer, newer]);
    });

    it("OpenAI itself is not asked again", async () => {
      server(["reasoning_effort"], (f) => `unknown field ${f}`);
      await expect(chatCompletion(cfg("OPENAI", "gpt-6-sol"), "s", ask, 8)).rejects.toMatchObject({ status: 400 });
      expect(forms()).toEqual([newer]);
    });
  });

  it("reads the text of an answer that comes in chunks", async () => {
    answer(chat({ content: [{ type: "thinking", thinking: [{ type: "text", text: "hm" }] }, { type: "text", text: "Yes." }] }));
    expect((await chatCompletion(cfg("MISTRAL", "mistral-large-4-0"), "s", ask, 100)).content).toBe("Yes.");
  });

  it.each([["KIMI", "kimi-k3", "reasoning_content", "because"], ["CEREBRAS", "gpt-oss-120b", "reasoning", "because"],
    ["OPENROUTER", "google/gemini-3.5-flash-lite", "reasoning_details", [{ type: "reasoning.encrypted", data: "x" }]],
  ] as const)("%s gets its %s back with the tool call", async (provider, model, field, value) => {
    answer(chat({ content: null, [field]: value, tool_calls: [{ id: "c1", function: { name: "check_flight", arguments: "{}" } }] }, "tool_calls"));
    const { toolCalls } = await chatCompletion(cfg(provider, model), "s", ask, 100, { tools });
    answer(chat({ content: "ok" }));
    await chatCompletion(cfg(provider, model), "s", [...ask, { role: "assistant", content: "", toolCalls }, { role: "tool", toolCallId: "c1", content: "x" }], 100, { tools });
    expect(sent(1).messages[2]).toMatchObject({ role: "assistant", content: null, [field]: value });
    expect(JSON.stringify(sent(1))).not.toContain("carry");
  });
});

describe("a stored model that is no longer offered", () => {
  const sentence = (provider: string, model: string) => `The model "${model}" is no longer offered by ${provider}. Choose another model in Settings → AI Provider or on the agent.`;

  it.each([
    ["GOOGLE", "gemini-1.5-pro", 404, "models/gemini-1.5-pro is not found, or is not supported for generateContent. See the list of models and their supported functions."],
    ["GROQ", "mixtral-8x7b-32768", 400, "The model has been decommissioned and is no longer supported; it had tool use."],
    ["DEEPSEEK", "deepseek-chat", 400, "Model Not Exist"],
  ] as const)("%s %s: is sent as stored, and the refusal is told in words", async (provider, model, status, body) => {
    answer(body, status);
    const err = await chatCompletion(cfg(provider, model), "s", ask, 100, { tools }).catch((e) => e);
    expect(err.message).toBe(sentence(provider, model));
    expect(classifyProviderError(err)).toBe("FATAL");
    const token = mintSingleSend();
    markWire(token);
    expect(noChargeFailure(err, token)).toBe(true);
    expect(JSON.stringify(fetchMock.mock.calls[0])).toContain(model);
  });

  it("Anthropic too", async () => {
    anthropicCreate.mockRejectedValueOnce(Object.assign(new Error("404 not_found_error: model: gone"), { status: 404 }));
    await expect(chatCompletion(cfg("ANTHROPIC", "claude-sonnet-4-20250514"), "s", ask, 100)).rejects.toThrow(sentence("ANTHROPIC", "claude-sonnet-4-20250514"));
  });

  it("another refusal, and another model, stay what they are", async () => {
    answer("this model's maximum context length is 128000 tokens", 400);
    await expect(chatCompletion(cfg("OPENAI", "gpt-4o"), "s", ask, 100)).rejects.toThrow("OPENAI API error 400");
    answer("model not found", 404);
    await expect(chatCompletion(cfg("OPENAI", "gpt-6-sol"), "s", ask, 100)).rejects.toThrow("OPENAI API error 404");
  });
});
