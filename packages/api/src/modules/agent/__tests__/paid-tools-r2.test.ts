/**
 * BRA-227 PR-4b r2 (unit): R2 cent rounding of the one estimate, R3 HTTP classes, R4 refusal after the flag closes, R5 handler outcome,
 * R6 (m02) provider bodies carry only the expected keys. Written BEFORE the code (red commit); the implementation commit does not edit it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getActiveIntegration = vi.hoisted(() => vi.fn());
const startResearch = vi.hoisted(() => vi.fn());
const companyFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    run: { findFirst: async () => ({ status: "RUNNING" }), updateMany: async () => ({ count: 1 }) },
    activityLog: { create: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]) },
    toolCall: { create: vi.fn(), count: vi.fn().mockResolvedValue(0) },
    company: { findUnique: (...a: unknown[]) => companyFindUnique(...a), findFirst: vi.fn() },
    tenant: { findUnique: vi.fn().mockResolvedValue({ plan: "INDIVIDUAL" }) },
    entitlementEvent: { findMany: vi.fn().mockResolvedValue([]) },
  },
  tenantTx: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: vi.fn(), $queryRaw: vi.fn().mockResolvedValue([{ status: "RUNNING", now: new Date(), recent: 0 }]) }),
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../integration/checker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../integration/checker")>();
  return { ...actual, getActiveIntegration: (...a: unknown[]) => getActiveIntegration(...a) };
});
vi.mock("../../research/research.service", () => ({
  startResearch: (...a: unknown[]) => startResearch(...a),
  assertSearchProviderConfigured: () => undefined,
}));

vi.mock("../../media/media-assets", () => ({ keepPicture: async () => ({ mediaId: "m1", mime: "image/jpeg", sizeBytes: 3, expiresAt: new Date(0) }), MEDIA_MAX_BYTES: 1024, keepSound: async () => ({ mediaId: "s1", mime: "audio/mpeg", sizeBytes: 3, expiresAt: new Date(0) }) }));

import { callProvider, roundPaidEstimateMicros } from "../paid-tools";
import { executeTool, paidHandlerOutcome } from "../tool-executor";
import { getTool } from "../registry";
import { createPaidSpend } from "../../approval/paid-spend";
import { runWithToolCallContext } from "../../../lib/tool-call-context";

const KEY = ["fake", "provider", "key"].join("-");
const inCtx = <T,>(fn: () => Promise<T>) => runWithToolCallContext({ runId: "run-1", runStepId: "step-1", tenantId: "tenant-a", companyId: "company-a" }, fn);
const runHandler = (name: string, input: unknown) => inCtx(async () => getTool(name)!.handler(input)) as Promise<Record<string, unknown>>;

let savedFlag: string | undefined;
beforeEach(() => {
  vi.clearAllMocks();
  savedFlag = process.env.EXACT_ACTION_APPROVAL;
  getActiveIntegration.mockResolvedValue({ apiKey: KEY });
  companyFindUnique.mockResolvedValue({ id: "company-a", tenantId: "tenant-a" });
  startResearch.mockResolvedValue({ sessionId: "sess-1" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  if (savedFlag === undefined) delete process.env.EXACT_ACTION_APPROVAL; else process.env.EXACT_ACTION_APPROVAL = savedFlag;
});

describe("R2 the estimate is ONE number rounded UP to whole cents (card, summary hash and reserve share it)", () => {
  it("examples: 11 chars of speech -> 0.01 · 149 -> 0.05 · 100 -> 0.03 (unchanged)", () => {
    const micros = (chars: number) => roundPaidEstimateMicros(Math.ceil(Number((chars * 0.0003 * 1e6).toPrecision(12))));
    expect(micros(11)).toBe(10_000);
    expect(micros(149)).toBe(50_000);
    expect(micros(100)).toBe(30_000);
  });
  it("a positive estimate is at least 0.01 USD; exact cent multiples do not move", () => {
    expect(roundPaidEstimateMicros(1)).toBe(10_000);
    expect(roundPaidEstimateMicros(10_000)).toBe(10_000);
    expect(roundPaidEstimateMicros(10_001)).toBe(20_000);
    expect(roundPaidEstimateMicros(80_000)).toBe(80_000);
    expect(roundPaidEstimateMicros(1_500_000)).toBe(1_500_000);
  });
  it("property (600 random estimates): the result is a multiple of 10 000, never below the raw estimate, never below 10 000, and below raw + 10 000", () => {
    let seed = 12345;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let i = 0; i < 600; i++) {
      const raw = 1 + Math.floor(rnd() ** 3 * 15_000_000);
      const r = roundPaidEstimateMicros(raw);
      expect(r % 10_000, String(raw)).toBe(0);
      expect(r, String(raw)).toBeGreaterThanOrEqual(raw);
      expect(r, String(raw)).toBeGreaterThanOrEqual(10_000);
      expect(r, String(raw)).toBeLessThan(raw + 10_000);
      // the card shows micros / 1e6 at two decimals: it must equal the reserve exactly
      expect(Math.round((r / 1_000_000) * 100) * 10_000, String(raw)).toBe(r);
    }
  });
});

describe("R3 callProvider: HTTP 500+ and 408 -> UNKNOWN; every other 4xx (429 included) -> FAILED; never a retry", () => {
  const table: Array<[number, "FAILED" | "UNKNOWN"]> = [
    [400, "FAILED"], [401, "FAILED"], [403, "FAILED"], [404, "FAILED"], [408, "UNKNOWN"], [429, "FAILED"],
    [500, "UNKNOWN"], [502, "UNKNOWN"], [503, "UNKNOWN"], [504, "UNKNOWN"],
  ];
  for (const [code, want] of table) {
    it(`HTTP ${code} -> ${want}, status code in the text, ONE fetch`, async () => {
      const f = vi.fn(async () => new Response("provider body leak-9", { status: code }));
      vi.stubGlobal("fetch", f);
      const r = await callProvider("https://example.invalid/x", { method: "POST" }, 1000);
      expect(r.ok).toBe(false);
      if (r.ok) return;
      expect(r.failure.status).toBe(want);
      expect(r.failure.httpStatus).toBe(code);
      expect(r.failure.error).toContain(String(code));
      expect(r.failure.error).not.toContain("leak-9");
      if (want === "UNKNOWN") expect(r.failure.error).toMatch(/may have/i);
      expect(f).toHaveBeenCalledTimes(1);
    });
  }
});

describe("R4 a paid call replayed after the flag closed: same refusal text, but flagged paidRefused (only on a replay)", () => {
  const TEXT = (n: string) => `Tool "${n}" is not available yet: paid outside calls need an approval grant that is not enabled`;
  const spend = () => createPaidSpend({ limitMicros: 5_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
  const base = { runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a", autonomy: "AUTONOMOUS" as const, sequential: true as const };
  it("replay, flag off -> paidRefused:true, text byte-identical", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    const res = await executeTool("generate_image", { companyId: "company-a", prompt: "p" }, { ...base, spend: spend(), replayApproved: true } as never);
    expect(res).toStrictEqual({ output: null, status: "FAILED", durationMs: expect.any(Number), error: TEXT("generate_image"), paidRefused: true });
  });
  it("not a replay (flag off, with or without replayApproved:false) -> the return is byte for byte what it was: no paidRefused key", async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    for (const extra of [{}, { replayApproved: false }]) {
      const res = await executeTool("generate_image", { companyId: "company-a", prompt: "p" }, { ...base, spend: spend(), ...extra } as never);
      expect(res).toStrictEqual({ output: null, status: "FAILED", durationMs: expect.any(Number), error: TEXT("generate_image") });
    }
  });
});

describe("R5 paidHandlerOutcome: MISSING_INTEGRATION is a failure, never 'completed'", () => {
  it("table", () => {
    expect(paidHandlerOutcome({ status: "MISSING_INTEGRATION" })).toBe("failed");
    expect(paidHandlerOutcome({ status: "FAILED" })).toBe("failed");
    expect(paidHandlerOutcome({ status: "UNKNOWN" })).toBe("unknown");
    expect(paidHandlerOutcome({ status: "COMPLETED" })).toBe("completed");
    expect(paidHandlerOutcome(null)).toBe("completed");
    expect(paidHandlerOutcome([])).toBe("completed");
  });
  it("a status outside the four (research returns PENDING) is left alone: completed", () => {
    expect(paidHandlerOutcome({ status: "PENDING", sessionId: "s" })).toBe("completed");
  });
});

describe("R6 (m02) the provider body carries ONLY the expected keys; extra model fields (n, quality, model, response_format) never pass", () => {
  const EXTRA = { n: 4, quality: "hd", model: "dall-e-2", response_format: "b64_json", stream: true, voice_settings: { stability: 1 } };
  const okJson = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
  const bodyOf = async (name: string, input: Record<string, unknown>) => {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return okJson({ id: "t", data: [{ b64_json: "/9j/" }] }); }));
    await runHandler(name, { companyId: "company-a", ...input, ...EXTRA });
    return bodies[0];
  };
  it("generate_image: exactly model, prompt, size, quality, output_format, n (n is 1)", async () => {
    const b = await bodyOf("generate_image", { prompt: "p", size: "1024x1024" });
    expect(Object.keys(b).sort()).toEqual(["model", "n", "output_format", "prompt", "quality", "size"]);
    expect(b.n).toBe(1);
    expect(b.model).not.toBe(EXTRA.model);
    expect(b.quality).not.toBe(EXTRA.quality);
  });
  it("generate_video: exactly model, promptImage, promptText, ratio, duration", async () => {
    expect(Object.keys(await bodyOf("generate_video", { prompt: "p", duration: 6, imageUrl: "https://x.invalid/i.png" })).sort()).toEqual(["duration", "model", "promptImage", "promptText", "ratio"]);
  });
  it("text_to_speech: exactly text, model_id", async () => {
    const b = await bodyOf("text_to_speech", { text: "hello there" });
    expect(Object.keys(b).sort()).toEqual(["model_id", "text"]);
  });
  it("web_research_deep: startResearch gets only its known keys", async () => {
    await runHandler("web_research_deep", { companyId: "company-a", query: "what changed", maxCostUsd: 2, ...EXTRA });
    const arg = startResearch.mock.calls[0][0] as Record<string, unknown>;
    const allowed = ["tenantId", "companyId", "query", "maxRounds", "maxSources", "maxCostUsd", "initiatedByRunStepId"];
    expect(Object.keys(arg).filter((k) => !allowed.includes(k))).toEqual([]);
  });
});
