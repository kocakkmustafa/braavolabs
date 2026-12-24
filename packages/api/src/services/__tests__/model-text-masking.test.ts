/** EK1-06: personal data in the text for a model, from chatCompletion to the bytes on the wire and back; and /media/generate with the same detector. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../config/env", () => ({ env: { ANTHROPIC_API_KEY: undefined, CLAUDE_MODEL: "claude-sonnet-4-20250514", OFFLINE_MODE: false } }));
vi.mock("../../lib/db", () => ({ prisma: {} }));
vi.mock("../../lib/encryption", () => ({ decryptForTenant: vi.fn(), encryptForTenant: vi.fn() }));
vi.mock("../../lib/ssrf", () => ({
  assertSafeExternalUrl: async () => {},
  safeExternalFetch: (...args: Parameters<typeof fetch>) => globalThis.fetch(...args),
  SsrfError: class SsrfError extends Error {},
}));
const log = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../lib/logger", () => ({ logger: log }));
const anthropicCreate = vi.hoisted(() => vi.fn());
vi.mock("@anthropic-ai/sdk", () => ({ default: class { messages = { create: (...a: unknown[]) => anthropicCreate(...a) }; } }));

import { randomUUID } from "node:crypto";
import { bindMediaAuthority, requireMediaAccess } from "../../modules/media/media-access";
import { personalDataMask } from "../../lib/personal-data";
import { measureCall } from "../../modules/spend-cap/route-policy";
import { chatCompletion, type ChatMessage } from "../ai-client";

const MAIL = "ada@example.com";
const TEL = "+90 532 123 45 67";
/** As this process gives them out: the part in the middle is chance. */
const [EMAIL_MARK, PHONE_MARK] = [MAIL, TEL].map((value) => personalDataMask([]).mask(value)) as [string, string];
const messages: ChatMessage[] = [{ role: "user", content: `Write to ${MAIL} and call ${TEL}` }];
const tools = [{ name: "send", description: "Send", inputSchema: { type: "object" as const, properties: { to: { type: "string" } } } }];
const fetchMock = vi.fn();
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const key = () => ({ apiKey: randomUUID() });

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("MODEL_TEXT_MASKING", "true");
  vi.stubEnv("PROVIDER_SPEND_CAP", "");
});
afterEach(() => {
  const logged = JSON.stringify(Object.values(log).flatMap((one) => one.mock.calls));
  for (const value of [MAIL, TEL]) expect(logged).not.toContain(value);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe("chatCompletion", () => {
  it("an OpenAI-compatible provider gets marks; the answer and the tool call come back with the values", async () => {
    fetchMock.mockResolvedValue(reply({ model: "m", choices: [{ finish_reason: "tool_calls", message: { content: `I write to ${EMAIL_MARK}.`,
      tool_calls: [{ id: "c1", type: "function", function: { name: "send", arguments: `{"to":"${EMAIL_MARK}","tel":"${PHONE_MARK}"}` } }] } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const result = await chatCompletion({ provider: "OPENAI", model: "gpt-4o", ...key() }, "You help.", messages, 100, { tools });
    const sent = fetchMock.mock.calls[0]![1].body as string;
    expect(sent).toContain(`Write to ${EMAIL_MARK} and call ${PHONE_MARK}`);
    for (const value of [MAIL, TEL]) expect(sent).not.toContain(value);
    expect(result.content).toBe(`I write to ${MAIL}.`);
    expect(JSON.parse(result.toolCalls![0]!.argumentsJson)).toEqual({ to: MAIL, tel: TEL });
  });

  it("the same for Google and Anthropic", async () => {
    fetchMock.mockResolvedValue(reply({ candidates: [{ content: { parts: [{ text: `To ${EMAIL_MARK}` }, { functionCall: { name: "send", args: { to: EMAIL_MARK } } }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } }));
    const google = await chatCompletion({ provider: "GOOGLE", model: "gemini-2.0-flash", ...key() }, "s", messages, 100, { tools });
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(MAIL);
    expect(google).toMatchObject({ content: `To ${MAIL}`, toolCalls: [{ argumentsJson: JSON.stringify({ to: MAIL }) }] });

    anthropicCreate.mockResolvedValue({ model: "claude-sonnet-4-20250514", content: [{ type: "text", text: `To ${EMAIL_MARK}` }], usage: { input_tokens: 1, output_tokens: 1 }, stop_reason: "end_turn" });
    const claude = await chatCompletion({ provider: "ANTHROPIC", model: "claude-sonnet-4-20250514", ...key() }, "s", messages, 100);
    expect(anthropicCreate).toHaveBeenCalledOnce();
    expect(JSON.stringify(anthropicCreate.mock.calls)).not.toContain(MAIL);
    expect(claude.content).toBe(`To ${MAIL}`);
  });

  it("a provider that repeats the request in its error repeats marks only", async () => {
    fetchMock.mockImplementation(async (_url, init) => reply({ error: init.body }, 400));
    const error = await chatCompletion({ provider: "OPENAI", model: "gpt-4o", ...key() }, "s", messages, 100).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain(MAIL);
  });

  it("the hold covers what is sent, also when marks are longer than the values", async () => {
    fetchMock.mockResolvedValue(reply({ choices: [{ message: { content: "ok" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const short: ChatMessage[] = [{ role: "user", content: Array.from({ length: 200 }, (_, i) => `${i}@a.co`).join(" ") }];
    await chatCompletion({ provider: "OPENAI", model: "gpt-4o", ...key() }, "s", short, 100);
    const sent = JSON.parse(fetchMock.mock.calls[0]![1].body);
    const texts = sent.messages.map((m: { content: string }) => m.content).join("");
    expect(measureCall({ system: "s", messages: short, maxOutputTokens: 1 }).inputBytes).toBeGreaterThan(Buffer.byteLength(texts));
  });

  it("the switch OFF: the text leaves as it is, and a mark in the answer stays", async () => {
    vi.stubEnv("MODEL_TEXT_MASKING", "");
    fetchMock.mockResolvedValue(reply({ choices: [{ message: { content: EMAIL_MARK }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const result = await chatCompletion({ provider: "OPENAI", model: "gpt-4o", ...key() }, "s", messages, 100);
    expect(JSON.parse(fetchMock.mock.calls[0]![1].body).messages).toEqual([{ role: "system", content: "s" }, messages[0]]);
    expect(result.content).toBe(EMAIL_MARK);
  });
});

it("/media/generate refuses with the switch what a model would only get as a mark", async () => {
  const ask = async (text: string) => {
    const req = { auth: { tenantId: "t", userId: "u" } } as unknown as Parameters<typeof requireMediaAccess>[0];
    bindMediaAuthority(req, { tenantId: "t", userId: "u", applicationId: "app", allowsModel: async () => true, allowsInput: async () => true });
    return requireMediaAccess(req, { provider: "FAL", model: "flux" }, text).then(() => "allowed", (e: { code?: string }) => e.code);
  };
  expect(await ask("a red boat")).toBe("allowed");
  expect(await ask(`call ${TEL}`)).toBe("MEDIA_ACCESS_DENIED");
  vi.stubEnv("MODEL_TEXT_MASKING", "");
  expect(await ask(`call ${TEL}`)).toBe("allowed");
  expect(await ask(MAIL)).toBe("MEDIA_ACCESS_DENIED");
});
