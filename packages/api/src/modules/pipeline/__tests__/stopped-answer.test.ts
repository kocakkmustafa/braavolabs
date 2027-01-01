/** A Stop or a fault at the second model of a cascade keeps the first answer, which is paid for, and under the spend limits a refusal too; nothing else keeps one. */
import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "test" } }));
vi.mock("../../../lib/db", () => ({ prisma: {} }));
import { SpendBlocked, SpendWaits } from "../../../lib/provider-reservation";
import { AppError } from "../../../middleware/error";
import { ProviderHttpError } from "../../../services/ai-client";
import { isHandoffTriggerEligible, ProviderExhaustedError } from "../../../services/provider-chain";
import { TeamModelDenied } from "../../../services/team-model-policy";
import { ActionRefusedError } from "../../agent/action-refused";
import { ApprovalPauseInterrupt, HandoffInterrupt } from "../../agent/claude";
import { ResumeClaimError } from "../../agent/resume-claim";
import { thrownReason } from "../../spend-cap/refusal-reason";
import { PlatformSpendOff } from "../../spend-cap/route-policy";
import { runStepWithModelMode } from "../model-mode-runner";
import { ScopeStopError } from "../scope-stop-guard";
import { keepAnswer, standsFor, stoppedAnswerField } from "../stopped-answer";

const STRONG = "claude-sonnet-5-5";
const FIRST = "I cannot answer that, insufficient information.";

/** The first model answers with low confidence, the second call ends with `err`. */
async function cascade(err: unknown, finalContent = FIRST) {
  const runLoop = vi.fn(async (p: { model: string }) => {
    if (p.model === STRONG) throw err;
    return { finalContent, turns: [{ content: finalContent, toolCalls: [], inputTokens: 10, outputTokens: 5, costUsd: 0.01, stopReason: "end_turn" }],
      totalInputTokens: 10, totalOutputTokens: 5, totalCostUsd: 0.01, totalToolCalls: 0, provider: "ANTHROPIC", model: p.model };
  });
  const thrown = await runStepWithModelMode({ agent: { model: STRONG, tools: [], modelMode: "CASCADE" }, companyConfig: {},
    loopParams: { systemPrompt: "s", userMessage: "u", toolNames: [], budgetUsd: 1 } as never, runLoop: runLoop as never, runBudgetUsd: 1 }).catch((e: unknown) => e);
  expect(runLoop).toHaveBeenCalledTimes(2);
  expect(thrown).toBe(err);
  return stoppedAnswerField(thrown);
}
const kept = { stoppedAnswer: { text: FIRST, provider: "ANTHROPIC", model: "claude-haiku-5-5" } };
const failedToo = { stoppedAnswer: { ...kept.stoppedAnswer, failed: true } };
const interrupt = (runStatus: string, handoffLedgerId: string | null = null) => new HandoffInterrupt("run", runStatus, handoffLedgerId);

describe("the answer a Stop or a fault leaves behind", () => {
  it("a Stop at the second model keeps the first answer and says that it may have cost money", async () => {
    const stop = new ScopeStopError("Global stop is engaged (company)");
    expect(await cascade(stop)).toEqual(kept);
    expect(thrownReason(stop)).toMatchObject({ code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } });
    expect(JSON.stringify(Object.entries(stop))).not.toContain(FIRST); // an error is logged with all its fields
  });
  it.each(["CANCELLED", "FAILED"])("a run that is %s keeps it too", async status => {
    expect(await cascade(interrupt(status))).toEqual(kept);
  });
  it("a pause, a handoff and a lost claim keep none", async () => {
    for (const err of [interrupt("PAUSED"), interrupt("RUNNING"), interrupt("CANCELLED", "ledger"), new ApprovalPauseInterrupt("run", ["a"]), new ResumeClaimError(false), new ResumeClaimError(true)]) {
      expect(await cascade(err)).toEqual({});
      expect(err).not.toHaveProperty("mayHaveCost");
    }
  });
  it("a refusal that says its own reason keeps none and stays as it was", async () => {
    for (const err of [new SpendBlocked("tenant"), new SpendBlocked("overrun"), new SpendBlocked("a reason without words"), new SpendWaits("PAUSED"), new PlatformSpendOff(), new TeamModelDenied(), new AppError(409, "Conversation is closed"),
      new ActionRefusedError("A tool call of this step was not started, so the step was stopped."), new Error("Job budget exhausted")]) {
      expect(await cascade(err)).toEqual({});
      expect(err).not.toHaveProperty("mayHaveCost");
    }
  });
  it("a refusal that stands for a failed send keeps it like the failure; one that stands for a refusal or a Stop, or for nothing, keeps none", async () => {
    const blocked = () => new SpendBlocked("unavailable");
    const failed = standsFor(blocked(), new ProviderHttpError("ANTHROPIC", STRONG, 503));
    expect(await cascade(failed)).toEqual({ stoppedAnswer: { ...kept.stoppedAnswer, failed: true } });
    expect(failed).toMatchObject({ message: "Provider spend blocked: unavailable", mayHaveCost: true });
    for (const err of [blocked(), standsFor(blocked(), new TeamModelDenied()), standsFor(blocked(), new ScopeStopError("stopped")), standsFor(blocked(), new ApprovalPauseInterrupt("run", ["a"]))]) {
      expect(await cascade(err)).toEqual({});
    }
  });
  it("a failed second model keeps it, marked as a failure and not as a Stop", async () => {
    const http = (status: number) => new ProviderHttpError("ANTHROPIC", STRONG, status);
    for (const err of [new Error("ECONNRESET"), new TypeError("fetch failed"), new DOMException("The operation was aborted due to timeout", "TimeoutError"), http(500),
      ProviderExhaustedError.wrap("TRANSIENT", "ANTHROPIC", STRONG, http(529)), new SyntaxError("Unexpected end of JSON input")]) {
      const { message, name } = err;
      expect(await cascade(err)).toEqual({ stoppedAnswer: { ...kept.stoppedAnswer, failed: true } });
      expect([err.message, err.name]).toEqual([message, name]);
      expect(JSON.stringify(Object.entries(err))).not.toContain(FIRST);
    }
    // The offer to go on with another provider reads the same error.
    const exhausted = ProviderExhaustedError.wrap("FAILOVER", "ANTHROPIC", STRONG, http(402));
    await cascade(exhausted);
    expect(isHandoffTriggerEligible(exhausted)).toBe(true);
  });
  it("an empty first answer before a failed second model keeps none", async () => {
    expect(await cascade(new Error("ECONNRESET"), " \n")).toEqual({});
  });
  it("what is thrown and is no error is given back as it came", () => {
    for (const odd of ["x", 5, null, undefined, {}]) {
      expect(keepAnswer(odd, kept.stoppedAnswer)).toBe(odd);
      expect(stoppedAnswerField(odd)).toEqual({});
    }
  });
  it("an empty first answer is no answer", () => {
    for (const answer of [undefined, { text: " \n", provider: null, model: null }]) {
      const stop = new ScopeStopError("Global stop is engaged (company)");
      expect(stoppedAnswerField(keepAnswer(stop, answer))).toEqual({});
      expect(thrownReason(stop)!.params).not.toHaveProperty("mayHaveCost");
    }
    for (const odd of [null, undefined, "x", 5]) expect(stoppedAnswerField(odd)).toEqual({});
  });
});

describe("under the spend limits a refusal of the second model leaves the first answer too", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  const on = () => vi.stubEnv("PROVIDER_SPEND_CAP", "true");

  it("one that is checked before the send: the work was stopped there", async () => {
    on();
    for (const err of [new SpendBlocked("tenant", "tenant"), new SpendBlocked("forbidden", "step"), new SpendBlocked("price-unknown"), new SpendBlocked("halted"), new SpendBlocked("a reason without words"), new PlatformSpendOff(), new TeamModelDenied()]) {
      const { message } = err;
      expect(await cascade(err)).toEqual(kept);
      expect(err).toMatchObject({ message, mayHaveCost: true });
    }
  });
  it("one after which a call may have left: the further model failed", async () => {
    on();
    for (const reason of ["overrun", "model mismatch", "unavailable", "forbidden"]) expect(await cascade(new SpendBlocked(reason))).toEqual(failedToo);
  });
  it("what goes on later, and an action that was not started, keep none there either", async () => {
    on();
    for (const err of [new SpendWaits("PAUSED"), interrupt("PAUSED"), interrupt("RUNNING"), new ApprovalPauseInterrupt("run", ["a"]), new ResumeClaimError(false), new ResumeClaimError(true),
      new AppError(409, "Conversation is closed"), new ActionRefusedError("A tool call of this step was not started, so the step was stopped."),
      new ActionRefusedError("the spend could not be recorded; the action was not run")]) {
      expect(await cascade(err)).toEqual({});
      expect(err).not.toHaveProperty("mayHaveCost");
    }
  });
  it("only a step of a run does so: what calls keepAnswer without saying it keeps none", () => {
    on();
    expect(stoppedAnswerField(keepAnswer(new SpendBlocked("tenant", "tenant"), kept.stoppedAnswer))).toEqual({});
  });
});
