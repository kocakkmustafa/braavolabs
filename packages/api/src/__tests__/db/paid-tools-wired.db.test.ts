/**
 * BRA-227 PR-4b — the four REAL paid tools through the REAL executeTool and the REAL approved-call replay (real Postgres, fake `fetch`,
 * no queue). Run it twice: schema owner only (TEST_DATABASE_URL) and again with the restricted role (TEST_RUNTIME_DATABASE_URL = aicos_app).
 *   E2E  card -> approve -> runs EXACTLY ONCE (fake fetch count 1) -> a second replay never runs it again, for each of the four tools
 *   B2   three outcome classes -> spend result row + approval execution record + the estimate stays; no provider text anywhere
 *   B4   minute limits with the real tool names (per tenant), the card is not opened while the minute is full (D-2)
 *   B5   plan / sandbox / integration gates: no card, grant intact; a plan that drops after approval -> not run
 *   B6   paidBy per tool; budget, run cap and minute gates apply to all four
 *   B7   the reservation's lock limit does not leak onto the connection
 * Price figures and the minute map are the code's named constants, NOT verified list prices.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, TEST_DB_URL, type Seed, decider } from "./db-harness";

bindEnvToTestDb();

const TIERS = vi.hoisted(() => ({ paid: true }));
const startResearch = vi.hoisted(() => vi.fn());
const searchConfigured = vi.hoisted(() => ({ ok: true }));
const integrationRead = vi.hoisted(() => ({ fail: false }));
const planRead = vi.hoisted(() => ({ fail: false }));
vi.mock("../../modules/billing/entitlement-ledger.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/billing/entitlement-ledger.service")>();
  return { ...actual, getEffectivePlan: (...a: Parameters<typeof actual.getEffectivePlan>) => { if (planRead.fail) throw new Error("plan read failed"); return actual.getEffectivePlan(...a); } };
});
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the REAL table has paid:false everywhere (a founder decision); these tests need it open, a few of them use the real one
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (TIERS.paid && (k === "INDIVIDUAL" || k === "TEAM") ? { ...((t as Record<string, object>)[k as string]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});
vi.mock("../../modules/research/research.service", () => ({
  startResearch: (...a: unknown[]) => startResearch(...a),
  assertSearchProviderConfigured: () => { if (!searchConfigured.ok) throw new Error("no search provider"); },
}));
vi.mock("../../modules/integration/checker", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/integration/checker")>();
  return { ...actual, getActiveIntegration: (...a: Parameters<typeof actual.getActiveIntegration>) => { if (integrationRead.fail) throw new Error("integration read failed"); return actual.getActiveIntegration(...a); } };
});
const journal = vi.hoisted(() => ({ before: null as null | (() => Promise<unknown>) }));
vi.mock("../../lib/run-loop-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/run-loop-store")>();
  return { ...actual, beginTool: async (...a: Parameters<typeof actual.beginTool>) => { await journal.before?.(); return actual.beginTool(...a); } };
});
vi.mock("../../services/push",() => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const d = hasTestDb ? describe : describe.skip;
const MARK = ["leak", "marker", "77c1"].join("-");
const KEY = ["fake", "provider", "key"].join("-");
const NAMES = ["generate_image", "generate_video", "text_to_speech", "web_research_deep"] as const;
type Name = (typeof NAMES)[number];
const MINUTE: Record<Name, number> = { generate_image: 5, generate_video: 2, text_to_speech: 10, web_research_deep: 3 };
const PAID_BY: Record<Name, string> = { generate_image: "tenant", generate_video: "tenant", text_to_speech: "tenant", web_research_deep: "platform" };
/** The start of an MP3 frame, and made-up bytes. */
const SOUND = [0xff, 0xfb, 0x90, 0x00, 1, 2, 3];
const PROVIDER: Record<string, string> = { generate_image: "OPENAI", generate_video: "RUNWAY", text_to_speech: "ELEVENLABS" };

d("BRA-227 PR-4b: the four paid tools, end to end", () => {
  let db: PrismaClient;
  let seed: Seed;
  let executeToolRaw: typeof import("../../modules/agent/tool-executor").executeTool;
  const executeTool = ((...a: Parameters<typeof executeToolRaw>) => inTenant(() => executeToolRaw(...a))) as typeof executeToolRaw;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let inTenant: <T>(fn: () => Promise<T>) => Promise<T>;
  let fetchCalls: Array<{ url: string; body: unknown }>;
  let fetchMode: { kind: "ok" } | { kind: "http"; code: number } | { kind: "timeout" } | { kind: "network" } | { kind: "denied" };
  const inputOf = (n: Name): Record<string, unknown> => ({
    generate_image: { companyId: "", prompt: "a cat", size: "1024x1024" },
    generate_video: { companyId: "", prompt: "a cat", duration: 6, imageUrl: "https://img.example.invalid/first.png" },
    text_to_speech: { companyId: "", text: "hello there" },
    web_research_deep: { companyId: "", query: "what is new in the market", maxCostUsd: 2 },
  })[n]!;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    ({ executeTool: executeToolRaw } = await import("../../modules/agent/tool-executor"));
    ({ runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
  });
  afterAll(async () => {
    await db.$disconnect();
  });
  // Spend rows go only with their tenant, so every test gets its own: an empty counter per minute.
  beforeEach(async () => {
    seed = await seedTenant(db, "pr4b");
    const { encryptForTenant } = await import("../../lib/encryption");
    for (const provider of ["OPENAI", "RUNWAY", "ELEVENLABS"] as const) {
      await db.integration.create({ data: { companyId: seed.companyId, provider, status: "ACTIVE", credentials: encryptForTenant(JSON.stringify({ apiKey: KEY }), seed.tenantId) } });
    }
    const { runWithTenant } = await import("../../lib/tenant-context");
    inTenant = (fn) => runWithTenant(seed.tenantId, fn);
    process.env.EXACT_ACTION_APPROVAL = "true";
    TIERS.paid = true;
    searchConfigured.ok = true;
    integrationRead.fail = false;
    planRead.fail = false;
    fetchCalls = [];
    fetchMode = { kind: "ok" };
    startResearch.mockReset();
    startResearch.mockImplementation(async (a: unknown) => { fetchCalls.push({ url: "research", body: a }); return { sessionId: "sess-1" }; });
    await db.entitlementEvent.deleteMany({ where: { tenantId: seed.tenantId } });
    await db.integration.updateMany({ where: { companyId: seed.companyId }, data: { status: "ACTIVE" } });
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
      fetchCalls.push({ url, body: JSON.parse(init.body) });
      if (fetchMode.kind === "denied") throw new (await import("../../lib/egress-guard")).EgressDeniedError();
      if (fetchMode.kind === "timeout") throw new DOMException(`The operation timed out ${MARK}`, "TimeoutError");
      if (fetchMode.kind === "network") throw Object.assign(new TypeError(`fetch failed ${MARK}`), { cause: new Error(MARK) });
      if (fetchMode.kind === "http") return new Response(JSON.stringify({ error: { message: MARK } }), { status: fetchMode.code });
      if (url.includes("elevenlabs")) return new Response(new Uint8Array(SOUND), { status: 200, headers: { "content-type": "audio/mpeg" } });
      return new Response(JSON.stringify({ id: "task-1", data: [{ b64_json: "/9j/4AAQ" }] }), { status: 200 });
    }));
  });
  afterEach(async () => {
    delete process.env.EXACT_ACTION_APPROVAL;
    vi.unstubAllGlobals();
    await dropTenants(db, [seed.tenantId]);
  });

  const spendOf = (limitUsd = 5) => createPaidSpend({ limitMicros: Math.round(limitUsd * 1e6), seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
  async function newRun() {
    const runId = await seedRun(db, seed, "RUNNING");
    const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    return { runId, stepId: step.id };
  }
  const ctxOf = (r: { runId: string; stepId: string }, over: Record<string, unknown> = {}) =>
    ({ runId: r.runId, runStepId: r.stepId, companyId: seed.companyId, tenantId: seed.tenantId, autonomy: "AUTONOMOUS", sequential: true, spend: spendOf(), ...over }) as never;
  const withCompany = (n: Name) => ({ ...inputOf(n), companyId: seed.companyId });
  const approve = async (approvalId: string, runId: string) => {
    await db.approval.update({ where: { id: approvalId, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
  };
  const replay = (r: { runId: string; stepId: string }, approvalId: string, name: Name, over: Record<string, unknown> = {}) =>
    inTenant(() => runApprovedPausedCalls({
      runId: r.runId, runStepId: r.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
      allowedToolNames: [name], spend: spendOf(), approvalIds: [approvalId],
      messages: [{ role: "user", content: "go" }, { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) }] as never,
      ...over,
    } as never));
  const cardCount = (runId: string) => db.approval.count({ where: { runId, tenantId: seed.tenantId } });
  const rowsOf = (runId: string, action: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action } });
  /** card -> approve; returns the approval id */
  async function cardAndApprove(n: Name, r: { runId: string; stepId: string }) {
    const first = await executeTool(n, withCompany(n), ctxOf(r));
    expect(first.status, `${n}: ${first.error}`).toBe("PENDING_APPROVAL");
    await approve(first.approvalId!, r.runId);
    return first.approvalId!;
  }
  const insertMinuteRows = async (tool: string, count: number, tenantId = seed.tenantId) => {
    for (let i = 0; i < count; i++) await db.activityLog.create({ data: { tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: `other-${randomUUID()}`, details: { toolName: tool, estimatedMicros: 1 } as never } });
  };

  it("ONY-07 a step's grant is not spent by a parallel step that asks for the same; a new row of the same step may spend it", async () => {
    const one = await newRun();
    const row = (stepIndex: number) => db.runStep.create({ data: { runId: one.runId, stepIndex, name: "s", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    const granted = await cardAndApprove("generate_image", one);
    const ask = (stepId: string) => executeTool("generate_image", withCompany("generate_image"), ctxOf({ runId: one.runId, stepId }));
    const other = await ask((await row(1)).id);
    expect(other.status, other.error).toBe("PENDING_APPROVAL");
    expect(other.approvalId).not.toBe(granted);
    expect(fetchCalls).toHaveLength(0);
    await db.run.update({ where: { id: one.runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
    expect((await ask((await row(0)).id)).status).toBe("COMPLETED");
    expect(fetchCalls).toHaveLength(1);
    expect((await db.approval.findUniqueOrThrow({ where: { id: granted, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
    expect((await db.approval.findUniqueOrThrow({ where: { id: other.approvalId!, tenantId: seed.tenantId } }))).toMatchObject({ status: "PENDING", consumedAt: null });
  });

  it("BRA-513 a concurrent effect claim rolls back grant consumption and spend", async () => {
    const { reserveAndConsume } = await import("../../modules/approval/paid-spend");
    const { tenantTx } = await import("../../lib/db");
    const { runId, stepId } = await newRun();
    const tenantId = seed.tenantId;
    const id = await cardAndApprove("generate_image", { runId, stepId });
    const where = { id, tenantId };
    const card = await db.approval.findUniqueOrThrow({ where });
    await db.taskEffect.create({ data: { tenantId, runId, effectKey: "taken" } });
    const result = await inTenant(() => reserveAndConsume(
      { db: db as never, tx: tenantTx as never },
      { tenantId, runId, toolName: "generate_image", estimateMicros: 80000, spend: spendOf(),
        expected: { tenantId, runId, actionHash: card.actionHash! }, minuteLimit: 5, paidBy: "tenant",
        grantApprovalId: id, effectKey: "taken" },
    ));
    expect(result).toMatchObject({ ok: false, kind: "refused", gate: "record" });
    expect((await db.approval.findUniqueOrThrow({ where })).consumedAt).toBeNull();
    expect(await rowsOf(runId, "tool.spend")).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);
  });

  it("BRA-513 suppresses a fresh request after an approved action without another card or spend", async () => {
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    try {
      const r = await newRun();
      const id = await cardAndApprove("generate_image", r);
      expect((await replay(r, id, "generate_image")).outcomes[0].state).toBe("RAN");
      const again = await executeTool("generate_image", withCompany("generate_image"), ctxOf(r));
      expect(again).toMatchObject({ status: "FAILED", paidRefused: true });
      expect(await cardCount(r.runId)).toBe(1);
      expect(await rowsOf(r.runId, "tool.spend")).toHaveLength(1);
      expect(fetchCalls).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  for (const n of NAMES) {
    it(`E2E ${n}: card -> approve -> ONE provider call -> a second replay does not run it again; paidBy ${PAID_BY[n]}; spend + result rows; approval says RAN`, async () => {
      const r = await newRun();
      const approvalId = await cardAndApprove(n, r);
      expect(fetchCalls).toHaveLength(0);
      const card = await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } });
      expect(Number(card.amountUsd)).toBeGreaterThan(0);
      // ONY-07: the card names the step whose persisted agent asked (approval/pending-advisory.ts).
      expect(card.metadata).toMatchObject({ toolName: n, moneyTouching: true, paidAgentStep: r.stepId });

      const one = await replay(r, approvalId, n);
      expect(one.outcomes[0].state).toBe("RAN");
      expect(fetchCalls).toHaveLength(1);
      const two = await replay(r, approvalId, n);
      expect(fetchCalls).toHaveLength(1); // THE SECOND REPLAY NEVER RUNS IT
      expect(two.outcomes[0].state).not.toBe("DEFERRED");

      const spend = await rowsOf(r.runId, "tool.spend");
      expect(spend).toHaveLength(1);
      expect((spend[0].details as Record<string, unknown>).paidBy).toBe(PAID_BY[n]);
      expect((spend[0].details as Record<string, unknown>).toolName).toBe(n);
      expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe("completed");
      expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).metadata).toMatchObject({ execution: { state: "RAN" } });
    });
  }

  it("E2E image: the card asks for 0.06, the picture is kept for the company of the run, and the record holds its id, not its bytes", async () => {
    const r = await newRun();
    const approvalId = await cardAndApprove("generate_image", r);
    expect(Number((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).amountUsd)).toBe(0.06);
    await replay(r, approvalId, "generate_image");
    const [kept, ...more] = await db.mediaAsset.findMany({ where: { tenantId: seed.tenantId } });
    expect(more).toEqual([]);
    expect(kept).toMatchObject({ companyId: seed.companyId, mime: "image/jpeg", sizeBytes: 6 });
    const call = await db.toolCall.findFirstOrThrow({ where: { runStepId: r.stepId, toolName: "generate_image", status: "COMPLETED" } });
    expect(call.output).toMatchObject({ status: "COMPLETED", mediaId: kept.id });
    expect(JSON.stringify(call.output)).not.toContain("/9j/");
  });

  it("E2E speech: the card asks for 0.01, the sound is kept for the company of the run, and the record holds its id", async () => {
    const r = await newRun();
    const approvalId = await cardAndApprove("text_to_speech", r);
    expect(Number((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).amountUsd)).toBe(0.01);
    await replay(r, approvalId, "text_to_speech");
    expect(fetchCalls).toEqual([{ url: expect.stringContaining("/v1/text-to-speech/"), body: { text: "hello there", model_id: "eleven_multilingual_v2" } }]);
    const [kept, ...more] = await db.mediaAsset.findMany({ where: { tenantId: seed.tenantId } });
    expect(more).toEqual([]);
    expect(kept).toMatchObject({ companyId: seed.companyId, mime: "audio/mpeg", sizeBytes: SOUND.length });
    expect([...kept.bytes]).toEqual(SOUND);
    const call = await db.toolCall.findFirstOrThrow({ where: { runStepId: r.stepId, toolName: "text_to_speech", status: "COMPLETED" } });
    expect(call.output).toMatchObject({ status: "COMPLETED", mediaId: kept.id });
  });

  it("E2E speech: 5,000 digits whose sound is larger than the store takes still leave a sound, and the record says that it is cut", async () => {
    const r = await newRun();
    const input = { ...withCompany("text_to_speech"), text: "7".repeat(5000) };
    const first = await executeTool("text_to_speech", input, ctxOf(r));
    await approve(first.approvalId!, r.runId);
    const sound = new Uint8Array(11 * 1024 * 1024);
    sound.set(SOUND);
    const fetched = vi.fn(async (_url: string) => new Response(sound, { status: 200 }));
    vi.stubGlobal("fetch", fetched);
    expect((await replay(r, first.approvalId!, "text_to_speech")).outcomes[0].state).toBe("RAN");
    expect(fetched).toHaveBeenCalledOnce();
    expect(fetched.mock.calls[0][0]).toMatch(/output_format=mp3_22050_32$/);
    const kept = await db.mediaAsset.findMany({ where: { tenantId: seed.tenantId }, select: { id: true, sizeBytes: true, companyId: true } });
    expect(kept).toEqual([{ id: expect.any(String), sizeBytes: 10 * 1024 * 1024, companyId: seed.companyId }]);
    const call = await db.toolCall.findFirstOrThrow({ where: { runStepId: r.stepId, toolName: "text_to_speech", status: "COMPLETED" } });
    expect(call.output).toMatchObject({ status: "COMPLETED", mediaId: kept[0].id, cut: true });
    expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe("completed");
  });

  it("E2E video: the provider body carries the clamped duration (the replayed call sends what was priced)", async () => {
    const r = await newRun();
    const first = await executeTool("generate_video", { ...withCompany("generate_video"), duration: 1000 }, ctxOf(r));
    expect(first.status).toBe("PENDING_APPROVAL");
    await approve(first.approvalId!, r.runId);
    await replay(r, first.approvalId!, "generate_video");
    expect((fetchCalls[0].body as { duration: number }).duration).toBe(10);
    // the id the agent hears is the one under which the video will be kept
    const [waiting, ...more] = await db.mediaAsset.findMany({ where: { tenantId: seed.tenantId } });
    expect(more).toEqual([]);
    expect(waiting).toMatchObject({ companyId: seed.companyId, mime: expect.stringMatching(/^application\/x-video-waiting;next=\d{13}$/) });
    expect(Buffer.from(waiting.bytes).toString()).toBe("task-1");
    const call = await db.toolCall.findFirstOrThrow({ where: { runStepId: r.stepId, toolName: "generate_video", status: "COMPLETED" } });
    expect(call.output).toMatchObject({ status: "COMPLETED", mediaId: waiting.id, taskId: "task-1" });
  });

  describe("a kept picture is used", () => {
    const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
    const keepFor = async (companyId: string) => (await (await import("../../modules/media/media-assets")).keepPicture({ tenantId: seed.tenantId, companyId }, JPEG.toString("base64")))!.mediaId;
    const sister = async () => (await db.company.create({ data: { id: randomUUID(), tenantId: seed.tenantId, name: "Sister", slug: `sister-${randomUUID()}`, status: "ACTIVE" } })).id;
    const video = (mediaId: string) => ({ companyId: seed.companyId, prompt: "a cat", duration: 6, mediaId });

    it("starts a video only after the usual card, which names it, at the price of the seconds; the picture itself is sent", async () => {
      const r = await newRun();
      const mediaId = await keepFor(seed.companyId);
      const first = await executeTool("generate_video", video(mediaId), ctxOf(r));
      expect(first.status, first.error).toBe("PENDING_APPROVAL");
      expect(fetchCalls).toEqual([]);
      const card = await db.approval.findUniqueOrThrow({ where: { id: first.approvalId!, tenantId: seed.tenantId } });
      expect(Number(card.amountUsd)).toBe(0.3);
      const { extractArtifactFromInput } = await import("../../modules/approval/artifact");
      expect(extractArtifactFromInput((card.metadata as { input: unknown }).input)).toMatchObject({ body: "a cat", mediaId, shows: ["prompt"] });
      await approve(first.approvalId!, r.runId);
      await replay(r, first.approvalId!, "generate_video");
      await replay(r, first.approvalId!, "generate_video");
      expect(fetchCalls).toHaveLength(1);
      expect(fetchCalls[0].body).toMatchObject({ promptImage: `data:image/jpeg;base64,${JPEG.toString("base64")}`, duration: 6 });
      expect(await rowsOf(r.runId, "tool.spend")).toHaveLength(1);
    });

    it("counts against the spend ceiling like every video", async () => {
      const r = await newRun();
      const out = await executeTool("generate_video", video(await keepFor(seed.companyId)), ctxOf(r, { spend: spendOf(0.1) }));
      expect(out.status).toBe("FAILED");
      expect(await cardCount(r.runId)).toBe(0);
      expect(fetchCalls).toEqual([]);
    });

    it("the picture of a sister company or an unknown one opens no card and starts nothing, for a video and for a post", async () => {
      const r = await newRun();
      for (const mediaId of [await keepFor(await sister()), "cnothing"]) {
        for (const [tool, input] of [["generate_video", video(mediaId)], ["social_create_post", { companyId: seed.companyId, platform: "linkedin", content: "hi", mediaId }]] as const) {
          const out = await executeTool(tool, input, ctxOf(r));
          expect(out.status, tool).toBe("FAILED");
          expect(out.error, tool).toMatch(/referenced record is n/);
        }
      }
      expect(await cardCount(r.runId)).toBe(0);
      expect(await db.draft.count({ where: { companyId: seed.companyId } })).toBe(0);
      expect(fetchCalls).toEqual([]);
    });

    it("a sound, a video, a picture past its day and one that is too large open no card for a video", async () => {
      const r = await newRun();
      const { keepSound, keepPicture } = await import("../../modules/media/media-assets");
      const { awaitVideo } = await import("../../modules/media/kept-video");
      const owner = { tenantId: seed.tenantId, companyId: seed.companyId };
      const picture = await keepFor(seed.companyId);
      const set = async (data: object) => { const id = await keepFor(seed.companyId); await db.mediaAsset.update({ where: { id, tenantId: seed.tenantId }, data }); return id; };
      const sized = async (bytes: number) => (await keepPicture(owner, Buffer.concat([JPEG, Buffer.alloc(bytes - JPEG.length)]).toString("base64")))!.mediaId;
      // 5,000,000 characters with the 23 that stand before the picture
      const most = Math.floor((5_000_000 - 23) / 4) * 3;
      for (const [what, mediaId, why] of [
        ["sound", (await keepSound(owner, Buffer.from(SOUND)))!.mediaId, "no picture that is kept"],
        ["waiting video", (await awaitVideo(owner, "task-9"))!.mediaId, "no picture that is kept"],
        ["finished video", await set({ mime: "video/mp4" }), "no picture that is kept"],
        ["past its day", await set({ expiresAt: new Date(Date.now() - 1000) }), "no picture that is kept"],
        ["too large", await sized(most + 1), "too large to start a video"],
      ] as const) {
        const out = await executeTool("generate_video", video(mediaId), ctxOf(r));
        expect([out.status, out.error], what).toEqual(["FAILED", expect.stringContaining(why)]);
      }
      expect(await cardCount(r.runId)).toBe(0);
      expect(await rowsOf(r.runId, "tool.spend")).toHaveLength(0);
      expect(fetchCalls).toEqual([]);
      const largest = await newRun();
      expect((await executeTool("generate_video", video(await sized(most)), ctxOf(largest))).status).toBe("PENDING_APPROVAL");
      const fine = await newRun();
      expect((await executeTool("generate_video", video(picture), ctxOf(fine))).status).toBe("PENDING_APPROVAL");
    });

    it("one that went past its day after the yes is refused before anything is sent, and the amount is given back", async () => {
      const r = await newRun();
      const mediaId = await keepFor(seed.companyId);
      const first = await executeTool("generate_video", video(mediaId), ctxOf(r));
      await approve(first.approvalId!, r.runId);
      await db.mediaAsset.update({ where: { id: mediaId, tenantId: seed.tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const out = await replay(r, first.approvalId!, "generate_video");
      expect(JSON.stringify(out)).toContain("no picture that is kept");
      expect(fetchCalls).toEqual([]);
      expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(1);
    });

    it("goes into a post as a draft that waits for a person; a sound, a video that will not come and a picture past its day do not", async () => {
      const r = await newRun();
      const { keepSound, VIDEO_FAILED } = await import("../../modules/media/media-assets");
      const { awaitVideo } = await import("../../modules/media/kept-video");
      const owner = { tenantId: seed.tenantId, companyId: seed.companyId };
      const picture = await keepFor(seed.companyId);
      const waiting = (await awaitVideo(owner, "task-9"))!.mediaId;
      const post = (mediaId: string, over: Record<string, unknown> = {}) => executeTool("social_create_post", { companyId: seed.companyId, platform: "linkedin", content: "hi", mediaId }, ctxOf(r, over));
      const asked = await post(picture, { autonomy: "SUPERVISED" });
      expect(asked.status, asked.error).toBe("PENDING_APPROVAL");
      // what the post cannot carry is refused before anybody is asked
      const quiet = await newRun();
      const sound = (await keepSound(owner, Buffer.from(SOUND)))!.mediaId;
      const unasked = await executeTool("social_create_post", { companyId: seed.companyId, platform: "linkedin", content: "hi", mediaId: sound }, ctxOf(quiet, { autonomy: "SUPERVISED" }));
      expect([unasked.status, unasked.error]).toEqual(["FAILED", expect.stringContaining("no picture or video")]);
      expect(await cardCount(quiet.runId)).toBe(0);
      await db.run.update({ where: { id: r.runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
      for (const id of [picture, waiting]) {
        const out = await post(id);
        expect(out.status, out.error).toBe("COMPLETED");
        const draft = await db.draft.findUniqueOrThrow({ where: { id: (out.output as { draftId: string }).draftId } });
        expect(draft).toMatchObject({ status: "PENDING", publishedAt: null, content: { body: "hi", mediaId: id } });
      }
      const past = await keepFor(seed.companyId);
      await db.mediaAsset.update({ where: { id: past, tenantId: seed.tenantId }, data: { expiresAt: new Date(Date.now() - 1000) } });
      const failed = await keepFor(seed.companyId);
      await db.mediaAsset.update({ where: { id: failed, tenantId: seed.tenantId }, data: { mime: VIDEO_FAILED } });
      for (const id of [(await keepSound(owner, Buffer.from(SOUND)))!.mediaId, past, failed]) {
        expect((await post(id)).output).toMatchObject({ status: "FAILED", error: expect.stringContaining("no picture or video") });
      }
      expect(await db.draft.count({ where: { companyId: seed.companyId } })).toBe(2);
      expect(fetchCalls).toEqual([]);
    });
  });

  describe("B2 outcome classes", () => {
    const run3 = (kind: typeof fetchMode) => async () => {
      fetchMode = kind;
      const r = await newRun();
      const approvalId = await cardAndApprove("generate_image", r);
      const out = await replay(r, approvalId, "generate_image");
      return { r, approvalId, out };
    };
    for (const code of [400, 404, 429]) { // r2 R3: 500+ and 408 are UNKNOWN now (own tests below)
      it(`HTTP ${code}: spend result failed, approval says it RAN and FAILED, the estimate stays counted (no adjust row), no provider text in any record`, async () => {
        const { r, approvalId, out } = await run3({ kind: "http", code })();
        expect(out.outcomes[0].state).toBe("FAILED");
        expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe("failed");
        expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(0);
        expect((await rowsOf(r.runId, "tool.spend"))).toHaveLength(1);
        expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).metadata).toMatchObject({ execution: { state: "FAILED" } });
        const dump = JSON.stringify([
          await db.toolCall.findMany({ where: { runStepId: r.stepId } }),
          await db.approval.findMany({ where: { runId: r.runId, tenantId: seed.tenantId } }),
          await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: { in: [r.runId, approvalId] } } }),
          out,
        ]);
        expect(dump).not.toContain(MARK);
        expect(dump).toContain(String(code));
      });
    }
    it("ONY-09: refused by the egress rules before sending: not run, not unknown, and the estimate no longer counts", async () => {
      const { sumRecordedSpend } = await import("../../modules/approval/paid-spend");
      const total = async (runId: string) => sumRecordedSpend(await db.activityLog.findMany({
        where: { tenantId: seed.tenantId, resourceId: runId, action: { in: ["tool.spend", "tool.spend.adjust"] } } }) as never, { tenantId: seed.tenantId, runId } as never);
      const { r, approvalId, out } = await run3({ kind: "denied" })();
      expect(out.outcomes[0].state).toBe("NOT_RUN");
      expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe("failed");
      expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).metadata).toMatchObject({ execution: { state: "NOT_RUN", notSent: true } });
      expect(await total(r.runId)).toEqual({ micros: 0, count: 1 });
      expect(JSON.stringify(out.messages)).not.toMatch(/unknown/i);
      // SW-5: a step cut and resumed again meets the used approval: the same answer, and no second request.
      const sentBefore = fetchCalls.length;
      const again = await replay(r, approvalId, "generate_image");
      expect(again.outcomes[0]).toMatchObject({ state: "NOT_RUN", notSent: true });
      expect(again.outcomes[0].mayHaveRun).toBeUndefined();
      expect(JSON.stringify(again.messages)).toMatch(/Nothing was sent/);
      expect(JSON.stringify(again.messages)).not.toMatch(/may have run|unknown/i);
      expect(fetchCalls).toHaveLength(sentBefore);
      // Any other failure keeps it.
      const sent = await run3({ kind: "http", code: 400 })();
      expect((await total(sent.r.runId)).micros).toBeGreaterThan(0);
    });
    it("SW-5: with RUN_TASK_EFFECTS the refused call gives its mark back; a call that was sent keeps it", async () => {
      vi.stubEnv("RUN_TASK_EFFECTS", "true");
      onTestFinished(() => { vi.unstubAllEnvs(); });
      const marks = (runId: string) => db.taskEffect.count({ where: { tenantId: seed.tenantId, runId } });
      const refused = await run3({ kind: "denied" })();
      expect(fetchCalls).toHaveLength(1);
      expect(await marks(refused.r.runId)).toBe(0);
      const sent = await run3({ kind: "http", code: 400 })();
      expect(await marks(sent.r.runId)).toBe(1);
    });
    for (const breaks of [false, true]) {
      it(`with RUN_TASK_EFFECTS and the journal: ${breaks ? "the journal cannot be written" : "the run is paused"} after the approval was used: nothing is sent, and mark and estimate are given back`, async () => {
        vi.stubEnv("RUN_TASK_EFFECTS", "true");
        const r = await newRun();
        onTestFinished(() => { journal.before = null; vi.unstubAllEnvs(); });
        const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "a", role: "r", systemPrompt: "" } });
        const claimStartedAt = new Date();
        await db.runStep.update({ where: { id: r.stepId }, data: { agentId: agent.id, startedAt: claimStartedAt } });
        const approvalId = await cardAndApprove("generate_image", r);
        journal.before = async () => {
          if (breaks) throw new Error("journal down");
          await db.run.update({ where: { id: r.runId, tenantId: seed.tenantId }, data: { status: "PAUSED" } });
        };
        const out = await replay(r, approvalId, "generate_image", { toolGuard: { agentId: agent.id, paused: false }, claimStartedAt }).catch((err: Error) => err);
        if (breaks) expect(out).toBeInstanceOf(Error);
        else expect((out as { outcomes: { state: string }[] }).outcomes[0].state).toBe("NOT_RUN");
        expect(fetchCalls).toHaveLength(0);
        expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
        expect(await db.taskEffect.count({ where: { tenantId: seed.tenantId, runId: r.runId } })).toBe(0);
        expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(1);
      });
    }
    for (const kind of ["timeout", "network"] as const) {
      it(`${kind}: spend result unknown, the approval says "result unknown" (NOT ran-and-failed, NOT not-run-cleanly), estimate stays, the SAME approval never runs again`, async () => {
        const { r, approvalId, out } = await run3({ kind })();
        expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe("unknown");
        expect(out.outcomes[0].state).not.toBe("FAILED");
        expect(out.outcomes[0].state).not.toBe("RAN");
        expect(out.outcomes[0].mayHaveRun).toBe(true);
        expect(JSON.stringify(out.messages)).toMatch(/unknown/i);
        expect(JSON.stringify(out.messages)).not.toContain(MARK);
        expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
        expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(0);
        fetchMode = { kind: "ok" };
        const again = await replay(r, approvalId, "generate_image");
        expect(fetchCalls).toHaveLength(1); // after a timeout the same approval is burnt: no second provider call
        expect(again.outcomes[0].state).not.toBe("RAN");
      });
    }
    it("a timeout/failure leaves the estimate in the run's recorded spend: the next paid call sees less budget", async () => {
      const { r } = await run3({ kind: "timeout" })();
      const second = await executeTool("generate_image", withCompany("generate_image"), ctxOf(r, { spend: spendOf(0.1) })); // recorded 0.06 + 0.06 > 0.10
      expect(second.status).toBe("FAILED");
      expect(second.paidRefused).toBe(true);
      const third = await executeTool("generate_image", { ...withCompany("generate_image"), prompt: "other" }, ctxOf(r, { spend: spendOf(0.19) })); // 0.12 <= 0.19 passes
      expect(third.status).toBe("PENDING_APPROVAL");
      const fourth = await executeTool("generate_image", { ...withCompany("generate_image"), prompt: "third" }, ctxOf(r, { spend: spendOf(0.11) })); // 0.12 > 0.11
      expect(fourth.paidRefused).toBe(true);
    });
  });

  describe("B4 minute limit with the real tool names (D-2: no card while the minute is full)", () => {
    for (const n of NAMES) {
      it(`${n}: limit ${MINUTE[n]} per tenant per minute: ${MINUTE[n] - 1} recent calls -> card opens; ${MINUTE[n]} -> refused BEFORE any card; another tenant's calls do not count`, async () => {
        const other = await seedTenant(db, "pr4b-other");
        try {
          await insertMinuteRows(n, MINUTE[n], other.tenantId); // another tenant's rows: no effect
          await insertMinuteRows(n, MINUTE[n] - 1);
          const r1 = await newRun();
          expect((await executeTool(n, withCompany(n), ctxOf(r1))).status).toBe("PENDING_APPROVAL");
          await insertMinuteRows(n, 1);
          const r2 = await newRun();
          const full = await executeTool(n, withCompany(n), ctxOf(r2));
          expect(full.status).toBe("FAILED");
          expect(full.paidRefused).toBe(true);
          expect(full.error).toMatch(/Rate limit exceeded/);
          expect(await cardCount(r2.runId)).toBe(0);
        } finally {
          await dropTenants(db, [other.tenantId]);
        }
      });
    }
    it("a full minute with an APPROVED card: the replay is refused, the grant stays intact", async () => {
      const r = await newRun();
      const approvalId = await cardAndApprove("generate_video", r);
      await insertMinuteRows("generate_video", 2);
      const out = await replay(r, approvalId, "generate_video");
      expect(fetchCalls).toHaveLength(0);
      expect(out.outcomes[0].state).not.toBe("FAILED");
      expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).consumedAt).toBeNull();
    });
  });

  describe("B5 run-time gates (no card, grant intact)", () => {
    it("plan tier: the REAL plan table has the paid tier closed for every plan -> all four are refused before any card", async () => {
      TIERS.paid = false;
      for (const n of NAMES) {
        const r = await newRun();
        const res = await executeTool(n, withCompany(n), ctxOf(r));
        expect(res.status, n).toBe("FAILED");
        expect(res.paidRefused, n).toBe(true);
        expect(await cardCount(r.runId), n).toBe(0);
      }
    });
    it("a plan that cannot be read refuses (fail closed): no card", async () => {
      planRead.fail = true;
      const r = await newRun();
      const res = await executeTool("generate_image", withCompany("generate_image"), ctxOf(r));
      expect(res.paidRefused).toBe(true);
      expect(await cardCount(r.runId)).toBe(0);
    });
    const sandboxEvent = (env: string | null) => db.entitlementEvent.create({ data: { tenantId: seed.tenantId, source: "apple", streamId: `s-${randomUUID()}`, sourceEventId: randomUUID(), sourceTimestamp: new Date(), type: "purchase", planTier: "INDIVIDUAL", expiresAt: new Date(Date.now() + 86_400_000), storeEnvironment: env } });
    for (const env of ["sandbox", "test", null] as const) {
      it(`a subscription whose store environment is ${env ?? "unknown (NULL)"} refuses all four (no card)`, async () => {
        await sandboxEvent(env);
        for (const n of NAMES) {
          const r = await newRun();
          const res = await executeTool(n, withCompany(n), ctxOf(r));
          expect(res.paidRefused, n).toBe(true);
          expect(await cardCount(r.runId), n).toBe(0);
        }
      });
    }
    it("a production store subscription passes the sandbox gate", async () => {
      await sandboxEvent("production");
      const r = await newRun();
      expect((await executeTool("generate_image", withCompany("generate_image"), ctxOf(r))).status).toBe("PENDING_APPROVAL");
    });
    for (const n of ["generate_image", "generate_video", "text_to_speech"] as const) {
      it(`${n}: no active ${PROVIDER[n]} integration -> refused, no card; an integration read that throws -> refused, no card`, async () => {
        await db.integration.updateMany({ where: { companyId: seed.companyId, provider: PROVIDER[n] as never }, data: { status: "PENDING" } });
        const r = await newRun();
        const res = await executeTool(n, withCompany(n), ctxOf(r));
        expect(res.paidRefused).toBe(true);
        expect(await cardCount(r.runId)).toBe(0);
        await db.integration.updateMany({ where: { companyId: seed.companyId, provider: PROVIDER[n] as never }, data: { status: "ACTIVE" } });
        integrationRead.fail = true;
        const r2 = await newRun();
        const res2 = await executeTool(n, withCompany(n), ctxOf(r2));
        expect(res2.paidRefused).toBe(true);
        expect(await cardCount(r2.runId)).toBe(0);
      });
    }
    it("web_research_deep: no platform search key -> refused, no card", async () => {
      searchConfigured.ok = false;
      const r = await newRun();
      const res = await executeTool("web_research_deep", withCompany("web_research_deep"), ctxOf(r));
      expect(res.paidRefused).toBe(true);
      expect(await cardCount(r.runId)).toBe(0);
    });
    for (const how of ["plan", "sandbox"] as const) {
      it(`the ${how} drops AFTER the approval: the replay does NOT run, the approval stays unspent (temporary), and runs once when the gate opens again`, async () => {
        const r = await newRun();
        const approvalId = await cardAndApprove("generate_image", r);
        if (how === "plan") TIERS.paid = false; else await db.entitlementEvent.create({ data: { tenantId: seed.tenantId, source: "apple", streamId: `s-${randomUUID()}`, sourceEventId: randomUUID(), sourceTimestamp: new Date(), type: "purchase", planTier: "INDIVIDUAL", expiresAt: new Date(Date.now() + 86_400_000), storeEnvironment: "sandbox" } });
        const out = await replay(r, approvalId, "generate_image");
        expect(fetchCalls).toHaveLength(0);
        expect(out.outcomes[0].state).not.toBe("RAN");
        expect(out.outcomes[0].state).not.toBe("FAILED");
        expect((await db.approval.findUniqueOrThrow({ where: { id: approvalId, tenantId: seed.tenantId } })).consumedAt).toBeNull();
        if (how === "plan") TIERS.paid = true; else await db.entitlementEvent.deleteMany({ where: { tenantId: seed.tenantId } });
        const later = await replay(r, approvalId, "generate_image");
        expect(later.outcomes[0].state).toBe("RAN");
        expect(fetchCalls).toHaveLength(1);
      });
    }
  });

  describe("B6 budget, run cap and minute gates apply to all four", () => {
    for (const n of NAMES) {
      it(`${n}: an estimate above the remaining budget -> no card; 10 recorded paid calls on the run -> no card`, async () => {
        const r = await newRun();
        const poor = await executeTool(n, withCompany(n), ctxOf(r, { spend: spendOf(0.005) })); // r2 R2: the estimate is whole cents (min 0.01), so "poor" is below one cent
        expect(poor.paidRefused).toBe(true);
        expect(await cardCount(r.runId)).toBe(0);
        for (let i = 0; i < 10; i++) await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: r.runId, createdAt: new Date(Date.now() - 3_600_000), details: { toolName: "other_tool", estimatedMicros: 1 } as never } });
        const capped = await executeTool(n, withCompany(n), ctxOf(r, { spend: spendOf(100) }));
        expect(capped.paidRefused).toBe(true);
        expect(await cardCount(r.runId)).toBe(0);
      });
    }
  });

  it("B7 the reservation's lock limit does not leak: after the transaction, SHOW lock_timeout on the SAME connection is the default", async () => {
    const u = new URL(TEST_DB_URL!);
    u.searchParams.set("connection_limit", "1");
    const single = new PrismaClient({ datasources: { db: { url: u.toString() } } });
    try {
      const { reserveAndConsume } = await import("../../modules/approval/paid-spend");
      const { computeActionHash } = await import("../../modules/approval/exact-action");
      const r = await newRun();
      const [before] = await single.$queryRaw<Array<{ lock_timeout: string }>>`SHOW lock_timeout`;
      const input = withCompany("generate_image");
      const actionHash = computeActionHash({ tenantId: seed.tenantId, runId: r.runId, type: "SPEND", toolName: "generate_image", input, amountUsd: 0.06 });
      const res = await reserveAndConsume(
        { db: single as never, tx: (fn: (tx: never) => Promise<unknown>) => single.$transaction((tx) => fn(tx as never), { isolationLevel: "ReadCommitted" }) as never },
        { tenantId: seed.tenantId, runId: r.runId, toolName: "generate_image", estimateMicros: 60_000, spend: spendOf(), expected: { tenantId: seed.tenantId, runId: r.runId, actionHash }, minuteLimit: 5, paidBy: "tenant" } as never,
      );
      expect(JSON.stringify(res)).toBeTruthy();
      expect(res).toMatchObject({ ok: false, kind: "grant" }); // no grant exists: a "grant" refusal, but the transaction DID run (and set the limit)
      const [after] = await single.$queryRaw<Array<{ lock_timeout: string }>>`SHOW lock_timeout`;
      expect(after.lock_timeout).toBe(before.lock_timeout);
      expect(after.lock_timeout).not.toBe("5s");
    } finally {
      await single.$disconnect();
    }
  });

  it("D-8 logs: no provider marker, key or request header reaches the logger on a provider failure", async () => {
    const { logger } = await import("../../lib/logger");
    const seen: string[] = [];
    const spies = (["debug", "info", "warn", "error"] as const).map((lvl) => vi.spyOn(logger, lvl).mockImplementation(((...a: unknown[]) => { seen.push(JSON.stringify(a)); }) as never));
    for (const kind of [{ kind: "http", code: 500 }, { kind: "timeout" }] as const) {
      fetchMode = kind;
      const r = await newRun();
      const approvalId = await cardAndApprove("text_to_speech", r);
      await replay(r, approvalId, "text_to_speech");
    }
    for (const sp of spies) sp.mockRestore();
    const all = seen.join("\n");
    expect(all).not.toContain(MARK);
    expect(all).not.toContain(KEY);
    expect(all).not.toMatch(/xi-api-key|Authorization/i);
  });

  describe("r2 (R1-R4, R6/m12)", () => {
    const approvalOf = (id: string) => db.approval.findUniqueOrThrow({ where: { id, tenantId: seed.tenantId } });
    const actionsOf = async (approvalId: string) => (await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resource: "approval", resourceId: approvalId } })).map((x) => x.action);

    for (const kind of ["timeout", "network"] as const) {
      it(`R1 ${kind}: the approval records UNKNOWN / approval.run_outcome_unknown (never NOT_RUN / run_skipped); a second replay keeps it, runs nothing, adds no replayable marker (m12)`, async () => {
        fetchMode = { kind };
        const r = await newRun();
        const approvalId = await cardAndApprove("generate_image", r);
        const out = await replay(r, approvalId, "generate_image");
        expect(out.outcomes[0].state).toBe("UNKNOWN");
        expect((await approvalOf(approvalId)).metadata).toMatchObject({ execution: { state: "UNKNOWN" } });
        const actions = await actionsOf(approvalId);
        expect(actions).toContain("approval.run_outcome_unknown");
        expect(actions).not.toContain("approval.run_skipped");
        expect(JSON.stringify(out.messages)).not.toContain("replayableApprovalId");
        fetchMode = { kind: "ok" };
        const again = await replay(r, approvalId, "generate_image");
        expect(fetchCalls).toHaveLength(1);
        expect(again.outcomes[0].state).not.toBe("RAN");
        expect(JSON.stringify(again.messages)).not.toContain("replayableApprovalId");
        expect((await approvalOf(approvalId)).metadata).toMatchObject({ execution: { state: "UNKNOWN" } });
      });
    }

    const R3: Array<[number, "FAILED" | "UNKNOWN"]> = [[400, "FAILED"], [401, "FAILED"], [403, "FAILED"], [404, "FAILED"], [408, "UNKNOWN"], [429, "FAILED"], [500, "UNKNOWN"], [502, "UNKNOWN"], [503, "UNKNOWN"], [504, "UNKNOWN"]];
    for (const [code, want] of R3) {
      it(`R3 HTTP ${code} -> ${want}: spend result ${want.toLowerCase()}, approval ${want}, estimate counted (no adjust row), one provider call even after a second replay`, async () => {
        fetchMode = { kind: "http", code };
        const r = await newRun();
        const approvalId = await cardAndApprove("generate_image", r);
        const out = await replay(r, approvalId, "generate_image");
        expect(out.outcomes[0].state).toBe(want);
        expect(((await rowsOf(r.runId, "tool.spend.result"))[0].details as Record<string, unknown>).outcome).toBe(want.toLowerCase());
        expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(0);
        expect(await rowsOf(r.runId, "tool.spend")).toHaveLength(1);
        expect((await approvalOf(approvalId)).metadata).toMatchObject({ execution: { state: want } });
        expect(JSON.stringify([out, await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: { in: [r.runId, approvalId] } } })])).not.toContain(MARK);
        fetchMode = { kind: "ok" };
        await replay(r, approvalId, "generate_image");
        expect(fetchCalls).toHaveLength(1);
      });
    }

    for (const [chars, cents] of [[11, 0.01], [34, 0.02], [100, 0.03], [149, 0.05], [5000, 1.5]] as const) {
      it(`R2 ${chars} characters of speech: the card, the action digest and the reserve all carry ${cents} USD (rounded UP to a cent)`, async () => {
        const r = await newRun();
        const input = { companyId: seed.companyId, text: chars === 11 ? "hello there" : "x".repeat(chars) };
        const first = await executeTool("text_to_speech", input, ctxOf(r, { spend: spendOf(10) }));
        expect(first.status, first.error).toBe("PENDING_APPROVAL");
        const card = await approvalOf(first.approvalId!);
        expect(Number(card.amountUsd)).toBeCloseTo(cents, 9);
        await approve(first.approvalId!, r.runId);
        const out = await replay(r, first.approvalId!, "text_to_speech", { spend: spendOf(10) });
        expect(out.outcomes[0].state).toBe("RAN"); // the digest the grant was bound to matches the replayed amount
        const reserve = (await rowsOf(r.runId, "tool.spend"))[0].details as Record<string, unknown>;
        expect(Number(reserve.estimatedMicros)).toBe(Math.round(cents * 1_000_000));
        expect(Number(reserve.estimatedMicros)).toBeGreaterThanOrEqual(chars * 0.0003 * 1_000_000 - 1e-6);
      });
    }

    it("R4 the flag closes AFTER the approval: the refusal text is today's, the approval says NOT_RUN (not 'ran and failed'), the grant is not spent, and it runs once when the flag is back", async () => {
      const r = await newRun();
      const approvalId = await cardAndApprove("generate_image", r);
      delete process.env.EXACT_ACTION_APPROVAL;
      const out = await replay(r, approvalId, "generate_image");
      expect(fetchCalls).toHaveLength(0);
      expect(out.outcomes[0].state).toBe("NOT_RUN");
      expect(JSON.stringify(out.messages)).toContain("is not available yet: paid outside calls need an approval grant that is not enabled");
      expect(JSON.stringify(out.messages)).not.toContain("run by the platform and failed");
      const row = await approvalOf(approvalId);
      expect(row.consumedAt).toBeNull();
      expect(row.metadata).not.toMatchObject({ execution: { state: "FAILED" } });
      process.env.EXACT_ACTION_APPROVAL = "true";
      const later = await replay(r, approvalId, "generate_image");
      expect(later.outcomes[0].state).toBe("RAN");
      expect(fetchCalls).toHaveLength(1);
    });
  });
});
