// MAL-01: with PROVIDER_SPEND_CAP on, one approved call is exactly one wire request.
import { afterEach, describe, expect, it, vi } from "vitest";

const transport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: transport,
}));

const ok = () => new Response(JSON.stringify({
  model: "deepseek-chat", choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
  usage: { prompt_tokens: 3, completion_tokens: 1 },
}), { status: 200, headers: { "content-type": "application/json" } });

describe("single-send transport gate", () => {
  afterEach(() => { vi.unstubAllEnvs(); transport.mockReset(); });

  it("refuses a cloud request without a token and accepts each token exactly once", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { chatCompletion } = await import("../ai-client");
    const { mintSingleSend } = await import("../../lib/single-send");
    const config = { provider: "DEEPSEEK" as const, model: "deepseek-chat", apiKey: "synthetic" };
    transport.mockImplementation(async () => ok());
    await expect(chatCompletion(config, "s", [{ role: "user", content: "hi" }], 16)).rejects.toThrow(/unbounded transport/);
    const token = mintSingleSend();
    await expect(chatCompletion(config, "s", [{ role: "user", content: "hi" }], 16, { singleSend: token })).resolves.toMatchObject({ content: "ok" });
    await expect(chatCompletion(config, "s", [{ role: "user", content: "hi" }], 16, { singleSend: token })).rejects.toThrow(/unbounded transport/);
    // A forged look-alike token is not a capability.
    await expect(chatCompletion(config, "s", [{ role: "user", content: "hi" }], 16,
      { singleSend: Object.freeze({ kind: "single-send.v1" as const }) })).rejects.toThrow(/unbounded transport/);
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("never retries a governed request, even on 503", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { chatCompletion } = await import("../ai-client");
    const { mintSingleSend } = await import("../../lib/single-send");
    transport.mockImplementation(async () => new Response("busy", { status: 503 }));
    await expect(chatCompletion({ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, "s",
      [{ role: "user", content: "hi" }], 16, { singleSend: mintSingleSend() })).rejects.toThrow();
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("lets the tenant's own local endpoint through without a token", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const { chatCompletion } = await import("../ai-client");
    transport.mockImplementation(async () => ok());
    await expect(chatCompletion({ provider: "OLLAMA", model: "llama3", apiKey: "", baseUrl: "http://localhost:11434/v1" }, "s",
      [{ role: "user", content: "hi" }], 16)).resolves.toMatchObject({ content: "ok" });
  });
});

// ONY-09 d: a refusal by the egress rules frees the token only when nothing was sent.
describe("wire evidence after a failure", () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); transport.mockReset(); });

  const send = async (provider: "ANTHROPIC" | "DEEPSEEK" | "GOOGLE", before?: () => void) => {
    const { chatCompletion } = await import("../ai-client");
    const { mintSingleSend, reachedWire } = await import("../../lib/single-send");
    const token = mintSingleSend();
    before?.();
    await expect(chatCompletion({ provider, model: "m", apiKey: "synthetic" }, "s",
      [{ role: "user", content: "hi" }], 16, { singleSend: token })).rejects.toThrow();
    return reachedWire(token);
  };

  it("OpenAI-compatible: released for a marked refusal, kept for a refused redirect hop and other errors", async () => {
    const { deniedBeforeSend, EGRESS_RULE_DENIED } = await import("../../lib/egress-rules");
    const { SsrfError } = await import("../../lib/ssrf");
    transport.mockRejectedValueOnce(deniedBeforeSend(new SsrfError(EGRESS_RULE_DENIED)));
    expect(await send("DEEPSEEK")).toBe(false);
    for (const err of [new SsrfError(EGRESS_RULE_DENIED), new Error("socket closed"), Object.assign(new Error("x"), { name: "AbortError" })]) {
      transport.mockRejectedValueOnce(err);
      expect(await send("DEEPSEEK"), err.message).toBe(true);
    }
  });

  it("Anthropic: released when its base URL has no rule, kept with the flag OFF", async () => {
    // A closed loopback port: with the flag OFF the attempt fails there.
    vi.stubEnv("ANTHROPIC_BASE_URL", "http://127.0.0.1:1");
    expect(await send("ANTHROPIC")).toBe(true);
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    expect(await send("ANTHROPIC")).toBe(false);
  });

  it("Gemini: released when the guarded fetch refuses, kept when the sent request fails", async () => {
    const { EgressDeniedError } = await import("../../lib/egress-guard");
    const fetchMock = vi.fn().mockRejectedValueOnce(new EgressDeniedError()).mockRejectedValueOnce(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    expect(await send("GOOGLE")).toBe(false);
    expect(await send("GOOGLE")).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
