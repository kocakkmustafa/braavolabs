/** KOD-10: the fixed form of a verdict, the reasons that keep a reading from being asked for, and who may read. No database. */
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";

const m = vi.hoisted(() => ({ links: [] as unknown[], row: null as null | { modeDetail: unknown }, writes: [] as unknown[], lost: null as string | null }));
vi.mock("../../../lib/db", () => ({ prisma: { runStep: {
  findFirst: async () => m.row, updateMany: async (w: unknown) => { m.writes.push(w); return { count: m.row ? 1 : 0 }; } } }, tenantTx: vi.fn() }));
vi.mock("../../../services/provider-chain", async original => ({ ...await original<object>(), listTenantProviderLinks: async () => m.links }));
vi.mock("../../spend-cap/run-cost-consent", () => ({ costConsentRefusal: async () => m.lost }));

import { env } from "../../../config/env";
import { HandoffInterrupt } from "../../agent/claude";
import { ResumeClaimError } from "../../agent/resume-claim";
import { SpendBlocked } from "../../../lib/provider-reservation";
import { parseVerdict, readResult, type ReadInput } from "../second-read";
import { delegatedReading, stepWithReading } from "../second-read-view";
import { keepReader, linkFor, onlyReader, readerOf, sameModel, withoutReader } from "../second-read-choice";

const link = (provider: string, model: string) => ({ provider, source: "byok-fallback", config: { provider, model } });
const answer = (finalContent: string) => ({ finalContent, turns: [{}], model: "gpt-oss-120b", provider: "CEREBRAS" });
const input = (over: Partial<ReadInput> & { text?: string } = {}): ReadInput => ({
  choice: { model: "gpt-oss-120b", wait: false }, tenantId: "t", step: { id: "s", claimStartedAt: new Date(0) }, task: "the task",
  result: { finalContent: over.text ?? "the work", turns: [], model: "claude-sonnet-5-5", provider: "ANTHROPIC" } as never, leftUsd: Infinity, signed: false,
  gov: { tenantId: "t", companyId: "c", runId: "r", runStepId: "s" }, runLoop: vi.fn(async () => answer('{"verdict":"ok","reason":"fine"}')) as never, ...over });
const code = async (over: Parameters<typeof input>[0]) => { const i = input(over); const { stored } = await readResult(i); return [(stored as { code?: string }).code ?? stored.state, vi.mocked(i.runLoop).mock.calls.length]; };

beforeEach(() => { m.links = [link("CEREBRAS", "gpt-oss-120b")]; m.row = { modeDetail: null }; m.writes = []; m.lost = null; vi.stubEnv("SECOND_MODEL_READ", "true"); });
afterEach(() => vi.unstubAllEnvs());

describe("the fixed form", () => {
  it.each([
    ['{"verdict":"ok","reason":"fine"}', { verdict: "ok", reason: "fine" }],
    ['```json\n{"verdict":"risky","reason":" two\\n lines "}\n```', { verdict: "risky", reason: "two lines" }],
    [`{"verdict":"risky","reason":"${"é".repeat(900)}"}`, { verdict: "risky", reason: "é".repeat(400) }],
    ['{"verdict":"ok","reason":"a\\u202eb\\u0000c"}', { verdict: "ok", reason: "a b c" }],
  ])("%s", (text, verdict) => expect(parseVerdict(text)).toEqual(verdict));
  it.each(["", "ok", '{"verdict":"ok"}', '{"verdict":"ok","reason":"  "}', '{"verdict":"OK","reason":"x"}', '{"verdict":"ok","reason":5}', '[{"verdict":"ok","reason":"x"}]',
    '{"verdict":"ok","reason":"x","approved":true}', 'Fine. {"verdict":"ok","reason":"x"}', '{"verdict":"ok","reason":"x"} {"verdict":"risky","reason":"y"}'])("no verdict: %s", (text) => expect(parseVerdict(text)).toBeNull());
});

describe("nobody is asked", () => {
  it.each([
    ["an empty result", { text: "  " }, "no_text"],
    ["an answer the provider held back", { text: "[The provider held the answer back and gave no text.]" }, "no_text"],
    ["a step on signed inputs", { signed: true }, "not_allowed"],
    ["too much text", { text: "x".repeat(120_000) }, "too_long"],
    ["nothing left", { leftUsd: 0 }, "no_room"],
    ["less left than it can cost", { leftUsd: 0.0001 }, "no_room"],
    ["an overdrawn step", { leftUsd: -1 }, "no_room"],
    ["a rest that is no number", { leftUsd: NaN }, "no_room"],
    ["a model that wrote an earlier part", { alsoWrote: ["openai/gpt-oss-120b"] }, "same_model"],
  ] as const)("%s", async (_what, over, expected) => expect(await code(over)).toEqual([expected, 0]));

  it("a server whose models are its own command line program: it takes no model by name", async () => {
    const before = env.LLM_PROVIDER;
    env.LLM_PROVIDER = "local";
    try { expect(await code({})).toEqual(["not_allowed", 0]); } finally { env.LLM_PROVIDER = before; }
  });
  it("the approved cost limit of the run is not guaranteed any more", async () => {
    vi.stubEnv("RUN_COST_CONSENT", "true");
    expect(await code({})).toEqual(["ok", 1]);
    m.row = { modeDetail: null };
    m.lost = "cost-limit-not-enforced";
    expect(await code({ text: "other" })).toEqual(["not_allowed", 0]);
  });
  it("the work of a local model and a cloud reader; a local reader may read it", async () => {
    const result = { finalContent: "w", turns: [], model: "llama3.3:70b", provider: "OLLAMA" } as never;
    expect(await code({ result })).toEqual(["stays_local", 0]);
    m.links = [link("LMSTUDIO", "house-reader")];
    expect(await code({ result, choice: { model: "house-reader", wait: false }, leftUsd: 0.000001 })).toEqual(["ok", 1]);
  });
  it("this very result was sent to be read before; another result is read", async () => {
    const first = input();
    await readResult(first);
    const { data } = m.writes[0] as { data: { modeDetail: unknown } };
    expect(data.modeDetail).toMatchObject({ secondRead: { state: "not_read", code: "interrupted" } });
    m.row = { modeDetail: data.modeDetail };
    expect(await code({})).toEqual(["interrupted", 0]);
    expect(await code({ text: "another result" })).toEqual(["ok", 1]);
  });
  it("the step belongs to another worker: said to the caller, and nothing is sent", async () => {
    m.row = null;
    const i = input();
    await expect(readResult(i)).rejects.toMatchObject({ lost: true });
    expect(i.runLoop).not.toHaveBeenCalled();
  });
});

describe("the call fails", () => {
  it.each([
    [new HandoffInterrupt("r", "PAUSED", null, 0), "run_stopped"],
    [new ResumeClaimError(false), "run_stopped"],
    [new SpendBlocked("company", "company"), "no_room"],
    [new SpendBlocked("overrun"), "no_room"],
    [new SpendBlocked("the run's limit of AI turns is reached. Start the job as a new run to go on."), "no_room"],
    [new SpendBlocked("price-unknown"), "price_unknown"],
    [new SpendBlocked("unavailable"), "no_answer"],
    [new SpendBlocked("platform-off"), "not_allowed"],
    [new Error("socket"), "no_answer"],
  ])("%s", async (err, expected) => expect(await code({ runLoop: vi.fn(async () => { throw err; }) as never })).toEqual([expected, 1]));
  it("what was paid before the failure is counted", async () => {
    const onPaid = vi.fn();
    const { stored, costUsd } = await readResult(input({ gov: { tenantId: "t", companyId: "c", runId: "r", runStepId: "s", onPaid },
      runLoop: vi.fn(async (p: { govContext: { onPaid: (usd: number, model: string) => void } }) => { p.govContext.onPaid(0.02, "gpt-oss-120b"); throw new SpendBlocked("overrun"); }) as never }));
    expect([stored, costUsd]).toMatchObject([{ state: "not_read", costUsd: 0.02 }, 0.02]);
    expect(onPaid).toHaveBeenCalledWith(0.02, "gpt-oss-120b");
  });
  it("a claim lost on the way is thrown on", async () => {
    await expect(readResult(input({ runLoop: vi.fn(async () => { throw new ResumeClaimError(true); }) as never }))).rejects.toMatchObject({ lost: true });
  });
});

it("the call takes no tool, no way to ask for an approval and no picture with it", async () => {
  const i = input({ gov: { tenantId: "t", companyId: "c", runId: "r", runStepId: "s", toolGuard: { agentId: "a", paused: false }, stopOnApproval: true, sequential: true, spendBudget: {} as never, sight: {} as never, rerun: {} as never } });
  await readResult(i);
  const call = vi.mocked(i.runLoop).mock.calls[0]![0];
  expect(call).toMatchObject({ toolNames: [], maxTurns: 1, aiConfigOverride: { model: "gpt-oss-120b" }, overrideSource: "byok-fallback", govContext: { secondRead: true, rerun: {} } });
  for (const key of ["toolGuard", "stopOnApproval", "sequential", "spendBudget", "sight", "scopeStopped"]) expect(call.govContext).not.toHaveProperty(key);
});

describe("who reads", () => {
  it("one model under several names is one model", () => {
    for (const [a, b] of [["claude-sonnet-4-5", "anthropic/claude-sonnet-4.5"], ["gpt-5.5", "gpt-5.5-2026-04-01"], ["Claude-Haiku-5-5", "claude-haiku-5-5-20261001"], ["qwen3", "qwen3:latest"]]) expect(sameModel(a!, b!), `${a} ${b}`).toBe(true);
    for (const [a, b] of [["gpt-4o", "gpt-4o-mini"], ["llama3.3:70b", "llama3.3:8b"], ["claude-opus-5-5", "claude-opus-5-6"]]) expect(sameModel(a!, b!), `${a} ${b}`).toBe(false);
  });
  it("the step's own choice goes before the agent's; something unreadable on the step reads nobody", () => {
    const agent = { modelModeConfig: { reviewModel: "agent-reader", reviewWait: true } };
    expect(readerOf({}, agent)).toEqual({ model: "agent-reader", wait: true });
    expect(readerOf({ config: { reviewModel: "step-reader" } }, agent)).toEqual({ model: "step-reader", wait: false });
    expect(readerOf({ config: { reviewModel: 5 } }, agent)).toBeNull();
    expect(readerOf({ config: "text" }, {})).toBeNull();
  });
  it("the working model is told nothing about it, and a repeated step gets only this part", () => {
    expect(withoutReader({ reviewModel: "x", reviewWait: true, topic: 1 })).toEqual({ topic: 1 });
    expect(withoutReader({ reviewModel: "x" })).toBeUndefined();
    const same = { topic: 1 };
    expect(withoutReader(same)).toBe(same);
    expect(onlyReader({ reviewModel: "x", requiresApproval: true })).toEqual({ reviewModel: "x", reviewWait: false });
    vi.stubEnv("SECOND_MODEL_READ", "false");
    expect(onlyReader({ reviewModel: "x" })).toBeUndefined();
  });
  it("a link that is set to this model comes first, and it is asked for this model", () => {
    const links = [link("CUSTOM", "other"), link("LMSTUDIO", "house")] as never;
    expect(linkFor(links, "house")).toMatchObject({ provider: "LMSTUDIO", config: { model: "house" } });
    expect(linkFor(links, "third")).toMatchObject({ provider: "CUSTOM", config: { model: "third" } });
    expect(linkFor([link("ANTHROPIC", "claude-x")] as never, "gpt-5.5")).toBeUndefined();
    const beside = [link("CUSTOM", "other"), link("MISTRAL", "mistral-small-latest")] as never;
    expect(linkFor(beside, "mistral-large-4-0")).toMatchObject({ provider: "MISTRAL" });
    expect(linkFor([link("CUSTOM", "other")] as never, "mistral-large-4-0")).toBeUndefined();
    expect(linkFor([link("CUSTOM", "mistral-large-4-0")] as never, "mistral-large-4-0")).toMatchObject({ provider: "CUSTOM" });
  });
  it("switch off: nothing is kept, and a delegated task says nothing", () => {
    const stored = { reviewModel: "r" };
    expect(keepReader({ budgetUsdCap: 1 }, stored)).toEqual({ budgetUsdCap: 1, reviewModel: "r" });
    expect(delegatedReading({ modelModeConfig: stored })).toHaveProperty("modeDetail");
    vi.stubEnv("SECOND_MODEL_READ", "false");
    expect(keepReader({ budgetUsdCap: 1 }, stored)).toEqual({ budgetUsdCap: 1 });
    expect(delegatedReading({ modelModeConfig: stored })).toEqual({});
  });
});

it("only a finished step shows its reading, without what is kept for the server", () => {
  const secondRead = { state: "ok", model: "m", reason: "r", costUsd: 0.1, of: "hash" };
  expect(stepWithReading({ status: "COMPLETED", modeDetail: { effective: "DIRECT", secondRead } })).toEqual({ status: "COMPLETED", modeDetail: { effective: "DIRECT" }, secondRead: { state: "ok", model: "m", reason: "r", costUsd: 0.1 } });
  for (const status of ["RUNNING", "FAILED", "PENDING"]) expect(stepWithReading({ status, modeDetail: { secondRead } })).toEqual({ status, modeDetail: null });
  const plain = { status: "COMPLETED", modeDetail: { effective: "DIRECT" } };
  expect(stepWithReading(plain)).toBe(plain);
});
