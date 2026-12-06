/**
 * BRA-227 PR-4b — the four paid tools wired to the PR-4a core (unit level; real-database cases: __tests__/db/paid-tools-wired.db.test.ts).
 *   B1 estimate + one pure input normaliser per tool (estimate and handler share it)
 *   B2 handler hardening: timeout signal, three outcome classes, no provider body in the result
 *   B3 the refusal lifts only when ALL five conditions hold; otherwise the TODAY text, byte for byte
 *   B4 per-minute map 5/2/10/3
 *   B7 pending-card lookup database error
 * Price figures below are the ones the code names; they are NOT verified list prices (see the PR body).
 * No secret-looking literal: provider keys are built from parts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const approvalFindFirst = vi.hoisted(() => vi.fn());
const approvalCreate = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
const getActiveIntegration = vi.hoisted(() => vi.fn());
const startResearch = vi.hoisted(() => vi.fn());
const assertSearchProviderConfigured = vi.hoisted(() => vi.fn());
const companyFindUnique = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: { create: (...a: unknown[]) => approvalCreate(...a), findFirst: (...a: unknown[]) => approvalFindFirst(...a), findMany: vi.fn().mockResolvedValue([]), deleteMany: vi.fn() },
    run: { findFirst: async () => ({ status: "RUNNING" }), updateMany: async () => ({ count: 1 }) },
    activityLog: { create: vi.fn().mockResolvedValue({}), findMany: vi.fn().mockResolvedValue([]) },
    toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: vi.fn().mockResolvedValue(0) },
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
  assertSearchProviderConfigured: () => assertSearchProviderConfigured(),
}));

import { executeTool } from "../tool-executor";
import { getTool } from "../registry";
import { PAID_CALLS_PER_MINUTE, resolvePaidMinuteLimit, createPaidSpend } from "../../approval/paid-spend";
import { runWithToolCallContext } from "../../../lib/tool-call-context";

const NAMES = ["generate_image", "generate_video", "text_to_speech", "web_research_deep"] as const;
const est = (name: string, input: unknown) => getTool(name)!.meta!.estimateCostUsd!(input);
const throwsEst = (name: string, input: unknown) => expect(() => est(name, input), JSON.stringify(input)).toThrow();
const KEY = ["fake", "provider", "key"].join("-");
const base = { runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a" };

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

const inCtx = <T,>(fn: () => Promise<T>) => runWithToolCallContext({ runId: "run-1", runStepId: "step-1", tenantId: "tenant-a", companyId: "company-a" }, fn);
const runHandler = (name: string, input: unknown) => inCtx(async () => getTool(name)!.handler(input)) as Promise<Record<string, unknown>>;

describe("B1 golden (flag OFF, nothing changes for the model): name, description and input schema of the four tools", () => {
  const GOLDEN: Record<string, { description: string; schema: unknown }> = {
    generate_image: {
      description: "Generate an image using AI (DALL-E / Midjourney / Flux). Requires OPENAI integration. Returns image URL or indicates missing integration.",
      schema: { type: "object", properties: { prompt: { type: "string", description: "Image generation prompt" }, style: { type: "string", description: "Style hint: realistic, cartoon, abstract, etc." }, size: { type: "string", enum: ["1024x1024", "1792x1024", "1024x1792"], description: "Image dimensions" }, companyId: { type: "string", description: "Company ID for integration lookup" } }, required: ["prompt", "companyId"] },
    },
    generate_video: {
      description: "Generate a video using AI (Runway / Pika). Requires RUNWAY integration. Returns video URL or indicates missing integration.",
      schema: { type: "object", properties: { prompt: { type: "string", description: "Video generation prompt" }, duration: { type: "number", description: "Duration in seconds (4-16)" }, imageUrl: { type: "string", description: "Optional: source image URL for image-to-video" }, companyId: { type: "string", description: "Company ID for integration lookup" } }, required: ["prompt", "companyId"] },
    },
    text_to_speech: {
      description: "Generate voice audio from text using ElevenLabs. Requires ELEVENLABS integration.",
      schema: { type: "object", properties: { text: { type: "string", description: "Text to convert to speech" }, voiceId: { type: "string", description: "ElevenLabs voice ID (optional, uses default)" }, companyId: { type: "string", description: "Company ID for integration lookup" } }, required: ["text", "companyId"] },
    },
    web_research_deep: {
      description: "Run a multi-round autonomous web research session: search → fetch → distill → synthesise. Returns a session id; poll /research/{id} for results.",
      schema: { type: "object", properties: { companyId: { type: "string", description: "Company that owns the research" }, query: { type: "string", description: "Research question (5-1000 chars)" }, maxRounds: { type: "number", description: "Search → distill rounds. 1-6. Default 3." }, maxSources: { type: "number", description: "Total pages fetched across all rounds. 5-40. Default 20." }, maxCostUsd: { type: "number", description: "Per-session cost cap in USD. 0.10-10.00. Default 1.00." } }, required: ["companyId", "query"] },
    },
  };
  for (const n of NAMES) {
    it(`${n}: description and inputSchema are byte-identical to live`, () => {
      const t = getTool(n)!;
      expect(t.description).toBe(GOLDEN[n].description);
      expect(JSON.stringify(t.inputSchema)).toBe(JSON.stringify(GOLDEN[n].schema));
    });
  }
});

describe("B1 estimate tables", () => {
  it("every one of the four declares estimateCostUsd and moneyTouching:true (paidExternalCall stays)", () => {
    for (const n of NAMES) {
      const m = getTool(n)!.meta!;
      expect(typeof m.estimateCostUsd, n).toBe("function");
      expect(m.moneyTouching, n).toBe(true);
      expect(m.paidExternalCall, n).toBe(true);
    }
  });

  it("generate_image: price per size; a missing or unknown size is the MOST expensive; a wrongly typed field refuses", () => {
    const P = (size?: unknown) => est("generate_image", { companyId: "c", prompt: "p", ...(size === undefined ? {} : { size }) });
    expect(P("1024x1024")).toBeCloseTo(0.08, 9);
    expect(P("1792x1024")).toBeCloseTo(0.12, 9);
    expect(P("1024x1792")).toBeCloseTo(0.12, 9);
    expect(P()).toBeCloseTo(0.12, 9);
    expect(P("512x512")).toBeCloseTo(0.12, 9);
    expect(P("")).toBeCloseTo(0.12, 9);
    throwsEst("generate_image", { companyId: "c", prompt: "p", size: { w: 1 } });
    throwsEst("generate_image", { companyId: "c", prompt: "p", size: 1024 });
    throwsEst("generate_image", { companyId: "c", prompt: ["p"] });
    throwsEst("generate_image", { companyId: "c" });
    throwsEst("generate_image", { companyId: "c", prompt: "p", style: 5 });
    throwsEst("generate_image", null);
  });

  it("generate_video: seconds x price, seconds clamped to 4..16, missing = the handler default 5, fractions round UP, wrong types refuse", () => {
    const P = (duration?: unknown) => est("generate_video", { companyId: "c", prompt: "p", ...(duration === undefined ? {} : { duration }) });
    const per = P(4) / 4;
    expect(per).toBeGreaterThan(0);
    expect(P()).toBeCloseTo(5 * per, 9);
    expect(P(4)).toBeCloseTo(4 * per, 9);
    expect(P(16)).toBeCloseTo(16 * per, 9);
    expect(P(17)).toBeCloseTo(16 * per, 9);
    expect(P(1000)).toBeCloseTo(16 * per, 9);
    expect(P(3)).toBeCloseTo(4 * per, 9);
    expect(P(0)).toBeCloseTo(4 * per, 9);
    expect(P(-7)).toBeCloseTo(4 * per, 9);
    expect(P(4.2)).toBeCloseTo(5 * per, 9);
    expect(P(15.01)).toBeCloseTo(16 * per, 9);
    throwsEst("generate_video", { companyId: "c", prompt: "p", duration: "8" });
    throwsEst("generate_video", { companyId: "c", prompt: "p", duration: {} });
    throwsEst("generate_video", { companyId: "c", prompt: "p", duration: [8] });
    throwsEst("generate_video", { companyId: "c", prompt: "p", duration: Number.NaN });
    throwsEst("generate_video", { companyId: "c", prompt: "p", duration: Number.POSITIVE_INFINITY });
    throwsEst("generate_video", { companyId: "c", prompt: 7 });
    throwsEst("generate_video", { companyId: "c", prompt: "p", imageUrl: 3 });
  });

  it("text_to_speech: characters (UTF-16 units) x price; 0 chars refuses; over 5000 refuses; wrong types refuse", () => {
    const P = (text: unknown) => est("text_to_speech", { companyId: "c", text });
    const per = P("a");
    expect(per).toBeGreaterThan(0);
    expect(P("a".repeat(5000))).toBeCloseTo(5000 * per, 9);
    expect(P("😀")).toBeCloseTo(2 * per, 9); // 2 UTF-16 units
    throwsEst("text_to_speech", { companyId: "c", text: "" });
    throwsEst("text_to_speech", { companyId: "c", text: "a".repeat(5001) });
    throwsEst("text_to_speech", { companyId: "c", text: ["a"] });
    throwsEst("text_to_speech", { companyId: "c", text: 12 });
    throwsEst("text_to_speech", { companyId: "c" });
    throwsEst("text_to_speech", { companyId: "c", text: "hi", voiceId: "../../x" });
    throwsEst("text_to_speech", { companyId: "c", text: "hi", voiceId: 5 });
  });

  it("web_research_deep: clamped maxCostUsd x 1.5 (default 1.00, floor 0.10, ceiling 10); wrong types refuse", () => {
    const P = (maxCostUsd?: unknown) => est("web_research_deep", { companyId: "c", query: "what is up", ...(maxCostUsd === undefined ? {} : { maxCostUsd }) });
    expect(P()).toBeCloseTo(1.5, 9);
    expect(P(0.1)).toBeCloseTo(0.15, 9);
    expect(P(0.05)).toBeCloseTo(0.15, 9);
    expect(P(10)).toBeCloseTo(15, 9);
    expect(P(500)).toBeCloseTo(15, 9);
    expect(P(2.5)).toBeCloseTo(3.75, 9);
    throwsEst("web_research_deep", { companyId: "c", query: "what is up", maxCostUsd: "5" });
    throwsEst("web_research_deep", { companyId: "c", query: "what is up", maxCostUsd: Number.NaN });
    throwsEst("web_research_deep", { companyId: "c", query: ["x"] });
  });

  it("every estimate is a finite number above zero for a normal input (0 / NaN / negative would refuse in the core)", () => {
    for (const [n, i] of [["generate_image", { companyId: "c", prompt: "p" }], ["generate_video", { companyId: "c", prompt: "p" }], ["text_to_speech", { companyId: "c", text: "t" }], ["web_research_deep", { companyId: "c", query: "q q q q q" }]] as const) {
      const v = est(n, i);
      expect(Number.isFinite(v) && v > 0, n).toBe(true);
    }
  });
});

describe("B1/B2 the handler sends the NORMALISED input (the body of the fake fetch is measured)", () => {
  const okJson = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

  it("generate_video: duration 1000 -> 16, 4.2 -> 5, missing -> 5, 3 -> 4; body.duration x per-second price == the estimate", async () => {
    const bodies: Array<{ duration: number }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return okJson({ id: "task-1" }); }));
    const per = est("generate_video", { companyId: "c", prompt: "p", duration: 4 }) / 4;
    for (const [given, sent] of [[1000, 16], [4.2, 5], [undefined, 5], [3, 4], [16, 16]] as const) {
      bodies.length = 0;
      const input = { companyId: "c", prompt: "p", ...(given === undefined ? {} : { duration: given }) };
      await runHandler("generate_video", input);
      expect(bodies[0].duration, String(given)).toBe(sent);
      expect(est("generate_video", input), String(given)).toBeCloseTo(sent * per, 9);
    }
  });

  it("generate_image: a missing/unknown size is sent as the default size and priced at the most expensive; a known size is sent as is", async () => {
    const bodies: Array<{ size: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: { body: string }) => { bodies.push(JSON.parse(init.body)); return okJson({ data: [{ url: "u" }] }); }));
    for (const [given, sent] of [["1792x1024", "1792x1024"], [undefined, "1024x1024"], ["512x512", "1024x1024"]] as const) {
      bodies.length = 0;
      await runHandler("generate_image", { companyId: "c", prompt: "p", ...(given === undefined ? {} : { size: given }) });
      expect(bodies[0].size, String(given)).toBe(sent);
    }
    expect(est("generate_image", { companyId: "c", prompt: "p", size: "512x512" })).toBeGreaterThanOrEqual(est("generate_image", { companyId: "c", prompt: "p", size: "1792x1024" }));
  });

  it("text_to_speech: the body text is the normalised text and its length x price == the estimate; the voice id goes into the URL only when well-formed", async () => {
    const calls: Array<{ url: string; text: string }> = [];
    vi.stubGlobal("fetch", vi.fn(async (u: string, init: { body: string }) => { calls.push({ url: u, text: JSON.parse(init.body).text }); return new Response("audio", { status: 200, headers: { "content-type": "audio/mpeg" } }); }));
    const input = { companyId: "c", text: "merhaba dünya", voiceId: "Voice_123" };
    await runHandler("text_to_speech", input);
    expect(calls[0].text).toBe("merhaba dünya");
    expect(calls[0].url).toMatch(/text-to-speech\/Voice_123$/);
    const per = est("text_to_speech", { companyId: "c", text: "a" });
    expect(est("text_to_speech", input)).toBeCloseTo(input.text.length * per, 9);
  });

  it("web_research_deep: the session gets the clamped cap the estimate used", async () => {
    await runHandler("web_research_deep", { companyId: "company-a", query: "what changed", maxCostUsd: 500 });
    expect(startResearch).toHaveBeenCalledWith(expect.objectContaining({ maxCostUsd: 10 }));
    expect(est("web_research_deep", { companyId: "company-a", query: "what changed", maxCostUsd: 500 })).toBeCloseTo(15, 9);
  });
});

describe("B2 handler hardening: a timeout signal, three outcome classes, no provider text in the result", () => {
  const MARK = ["leak", "marker", "9f3a"].join("-");
  const cases: Array<[string, Record<string, unknown>]> = [
    ["generate_image", { companyId: "c", prompt: "p" }],
    ["generate_video", { companyId: "c", prompt: "p" }],
    ["text_to_speech", { companyId: "c", text: "hello" }],
  ];
  for (const [name, input] of cases) {
    it(`${name}: fetch gets an AbortSignal (a timeout)`, async () => {
      const seen: unknown[] = [];
      vi.stubGlobal("fetch", vi.fn(async (_u: unknown, init: { signal?: unknown }) => { seen.push(init.signal); return new Response(JSON.stringify({ id: "x", data: [{ url: "u" }] }), { status: 200 }); }));
      await runHandler(name, input);
      expect(seen[0]).toBeInstanceOf(AbortSignal);
    });
    for (const code of [400, 429]) { // r2 R3: 500+ and 408 are UNKNOWN now (paid-tools-r2.test.ts)
      it(`${name}: HTTP ${code} -> status FAILED with the status code and a fixed class; the provider body (marker) is nowhere in the result`, async () => {
        vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: { message: MARK } }) + MARK, { status: code })));
        const out = await runHandler(name, input);
        expect(out.status).toBe("FAILED");
        expect(JSON.stringify(out)).not.toContain(MARK);
        expect(JSON.stringify(out)).toContain(String(code));
      });
    }
    it(`${name}: a timeout and a dropped connection -> status UNKNOWN (never FAILED), no raw error text`, async () => {
      for (const err of [new DOMException(MARK, "TimeoutError"), Object.assign(new TypeError(`fetch failed ${MARK}`), { cause: new Error(MARK) })]) {
        vi.stubGlobal("fetch", vi.fn(async () => { throw err; }));
        const out = await runHandler(name, input);
        expect(out.status, String(err)).toBe("UNKNOWN");
        expect(JSON.stringify(out)).not.toContain(MARK);
      }
    });
  }
  it("an unreadable 200 answer (JSON that does not parse) is UNKNOWN: the provider may have charged", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html>not json</html>", { status: 200 })));
    expect((await runHandler("generate_image", { companyId: "c", prompt: "p" })).status).toBe("UNKNOWN");
    expect((await runHandler("generate_video", { companyId: "c", prompt: "p" })).status).toBe("UNKNOWN");
  });
  it("a normal success stays COMPLETED", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [{ url: "u1" }] }), { status: 200 })));
    expect((await runHandler("generate_image", { companyId: "c", prompt: "p" })).status).toBe("COMPLETED");
  });
});

describe("B4 per-minute map", () => {
  it("is exactly image 5 · video 2 · tts 10 · research 3; a paid tool that is not in it has no limit (refuses)", () => {
    expect(PAID_CALLS_PER_MINUTE).toEqual({ generate_image: 5, generate_video: 2, text_to_speech: 10, web_research_deep: 3 });
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "generate_image")).toBe(5);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "generate_video")).toBe(2);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "text_to_speech")).toBe(10);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "web_research_deep")).toBe(3);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "some_other_paid_tool")).toBeNull();
  });
});

describe("B3 the refusal lifts only when ALL FIVE hold; every other case keeps TODAY's text", () => {
  const TEXT_SEQ = (n: string) => `Tool "${n}" is not available yet: paid outside calls need an approval grant that is not enabled`;
  const TEXT_HIER = (n: string) => `Tool "${n}" is not available in hierarchical runs`;
  const inputs: Record<string, unknown> = {
    generate_image: { companyId: "company-a", prompt: "p" },
    generate_video: { companyId: "company-a", prompt: "p" },
    text_to_speech: { companyId: "company-a", text: "t" },
    web_research_deep: { companyId: "company-a", query: "some question" },
  };
  const spend = () => createPaidSpend({ limitMicros: 5_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
  type Row = { why: string; flag: boolean; hier?: "manager" | "worker"; sequential?: true; spend: boolean; stripEstimate?: boolean; expect: "seq" | "hier" | "lifted" };
  const rows: Row[] = [
    { why: "flag off", flag: false, sequential: true, spend: true, expect: "seq" },
    { why: "no estimate function on the tool", flag: true, sequential: true, spend: true, stripEstimate: true, expect: "seq" },
    { why: "hierarchical manager", flag: true, hier: "manager", sequential: true, spend: true, expect: "hier" },
    { why: "hierarchical worker", flag: true, hier: "worker", sequential: true, spend: true, expect: "hier" },
    { why: "sequential mark missing", flag: true, spend: true, expect: "seq" },
    { why: "no budget share (spend)", flag: true, sequential: true, spend: false, expect: "seq" },
    { why: "all five true", flag: true, sequential: true, spend: true, expect: "lifted" },
  ];
  for (const n of NAMES) {
    for (const r of rows) {
      it(`${n} · ${r.why} -> ${r.expect}`, async () => {
        if (r.flag) process.env.EXACT_ACTION_APPROVAL = "true"; else delete process.env.EXACT_ACTION_APPROVAL;
        const real = getTool(n)!;
        const def = r.stripEstimate ? { ...real, meta: { ...real.meta!, estimateCostUsd: undefined } } : real;
        const res = await executeTool(n, inputs[n], { ...base, autonomy: "AUTONOMOUS", extraTools: new Map([[n, def as never]]), ...(r.hier ? { hierarchical: r.hier } : {}), ...(r.sequential ? { sequential: true as const } : {}), ...(r.spend ? { spend: spend() } : {}) });
        if (r.expect === "seq") expect(res.error).toBe(TEXT_SEQ(n));
        else if (r.expect === "hier") expect(res.error).toBe(TEXT_HIER(n));
        else {
          expect(res.error ?? "").not.toBe(TEXT_SEQ(n));
          expect(res.error ?? "").not.toBe(TEXT_HIER(n));
        }
      });
    }
  }
});

describe("B7 the pending-card lookup fails on the database: a TEMPORARY refusal with the right text (paid branch)", () => {
  it("findFirst rejects -> paidRefused, text says the approval could not be checked, NOT 'cannot be bound'", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    approvalFindFirst.mockRejectedValue(new Error("connection reset"));
    const tool = { name: "paid_lookup", description: "d", inputSchema: { type: "object", properties: {} }, meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => 0.25 }, handler: vi.fn() };
    const res = await executeTool("paid_lookup", { q: "a" }, { ...base, autonomy: "AUTONOMOUS", extraTools: new Map([["paid_lookup", tool as never]]), spend: createPaidSpend({ limitMicros: 5_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} }), sequential: true });
    expect(res.status).toBe("FAILED");
    expect(res.paidRefused).toBe(true);
    expect(res.error).toMatch(/could not be checked right now; the action was not run/);
    expect(res.error).not.toMatch(/cannot be bound/);
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(tool.handler).not.toHaveBeenCalled();
  });
});
