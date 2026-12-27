import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { integration, plain } = vi.hoisted(() => ({ integration: vi.fn(), plain: vi.fn() }));
vi.mock("../../../lib/db", () => ({
  prisma: {
    voiceAgent: { findUnique: vi.fn().mockResolvedValue({ companyId: "company-1" }) },
    integration: { findFirst: () => integration() },
  },
}));
vi.mock("../../../lib/encryption", () => ({ decrypt: () => plain() }));
vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: vi.fn().mockResolvedValue(undefined),
  // The custom adapter sends through the pinned transport; route it to the same spy.
  safeExternalFetch: (...args: unknown[]) => (fetchMock as (...a: unknown[]) => unknown)(...args),
  SsrfError: class SsrfError extends Error {},
}));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { isDeniedBeforeSend } from "../../../lib/egress-rules";
import { AppError } from "../../../middleware/error";
import { vapiAdapter } from "../providers/vapi";
import { customAdapter } from "../providers/custom";

const fetchMock = vi.fn();
beforeEach(() => {
  integration.mockReset().mockResolvedValue({ credentials: "enc" });
  plain.mockReset().mockReturnValue(JSON.stringify({
    apiKey: "synthetic-key",
    defaultAssistantId: "asst-1",
    phoneNumberId: "pn-1",
    endpointUrl: "https://voice.example.test",
  }));
  fetchMock.mockReset();
  fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: "call-1" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); });

const voiceAgent = { id: "va-1", voiceConfig: {}, phoneNumber: "+14155550100" };

describe("provider adapters speak the AI disclosure first", () => {
  it("vapi: firstMessage starts with the disclosure and stays within 500 chars", async () => {
    const disclosure = "This is an automated AI assistant calling.";
    await vapiAdapter.placeOutboundCall({
      voiceAgent, calleeNumber: "+14155550101", prompt: "p".repeat(900), disclosure,
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    const first = body.assistantOverrides.firstMessage as string;
    expect(first.startsWith(disclosure)).toBe(true);
    expect(first.length).toBeLessThanOrEqual(500);
    expect(body.assistantOverrides.variableValues.task).toBe("p".repeat(900));
  });

  it("vapi: a 300-char disclosure is never truncated", async () => {
    const disclosure = "d".repeat(300);
    await vapiAdapter.placeOutboundCall({
      voiceAgent, calleeNumber: "+14155550101", prompt: "task", disclosure,
    });
    const first = JSON.parse(fetchMock.mock.calls[0][1].body).assistantOverrides.firstMessage as string;
    expect(first.startsWith(disclosure)).toBe(true);
  });

  it("custom: sends the disclosure field and forces it to open the prompt", async () => {
    await customAdapter.placeOutboundCall({
      voiceAgent, calleeNumber: "+14155550101", prompt: "Task", disclosure: "AI call.",
    });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.disclosure).toBe("AI call.");
    expect(body.prompt.startsWith('Begin the call by saying exactly: "AI call."')).toBe(true);
    expect(body.prompt.endsWith("Task")).toBe(true);
  });
});

describe.each([["vapi", vapiAdapter], ["custom", customAdapter]])("%s: what is known about the call after an answer", (_name, adapter) => {
  const dial = () => adapter.placeOutboundCall({ voiceAgent, calleeNumber: "+14155550101", prompt: "Task", disclosure: "AI call." });

  it.each([
    ["500", () => new Response("{}", { status: 500 })],
    ["504", () => new Response("{}", { status: 504 })],
    ["200 without a call id", () => new Response("{}", { status: 200 })],
  ])("%s: it may have been placed", async (_case, answer) => {
    fetchMock.mockResolvedValue(answer());
    await expect(dial()).rejects.toMatchObject({ code: "CALL_UNCONFIRMED" });
  });

  it.each([
    ["the key cannot be read from the database", () => integration.mockRejectedValue(new Error("connection lost"))],
    ["no key is stored", () => integration.mockResolvedValue(null)],
    ["the key cannot be decrypted", () => plain.mockImplementation(() => { throw new Error("bad tag"); })],
    ["what is stored is no key", () => plain.mockReturnValue("null")],
    ["the key is incomplete", () => plain.mockReturnValue("{}")],
  ])("%s: nothing was sent, and nobody hears that it may have been placed", async (_case, broken) => {
    broken();
    const err = await dial().catch((e: unknown) => e) as AppError;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(err).toBeInstanceOf(AppError);
    expect(isDeniedBeforeSend(err)).toBe(true);
    expect(err.code).toBeUndefined();
    expect(err.message).not.toContain("connection lost");
  });

  it("the request to the provider has a time limit", async () => {
    const limit = vi.spyOn(AbortSignal, "timeout");
    await dial();
    expect(limit).toHaveBeenCalledWith(15_000);
    expect((fetchMock.mock.calls[0]![1] as RequestInit).signal).toBe(limit.mock.results[0]!.value);
    limit.mockRestore();
  });

  it("400: it was refused, a plain failure", async () => {
    fetchMock.mockResolvedValue(new Response("{}", { status: 400 }));
    const err = await dial().catch((e: unknown) => e) as { statusCode: number; code?: string };
    expect(err.statusCode).toBe(502);
    expect(err.code).toBeUndefined();
  });
});
