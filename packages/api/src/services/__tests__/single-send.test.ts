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
