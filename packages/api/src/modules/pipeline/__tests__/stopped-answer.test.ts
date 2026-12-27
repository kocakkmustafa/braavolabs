/** A Stop at the second model of a cascade keeps the first answer, which is paid for; nothing else keeps one. */
import { describe, expect, it, vi } from "vitest";
import { HandoffInterrupt } from "../../agent/claude";
import { ResumeClaimError } from "../../agent/resume-claim";
import { thrownReason } from "../../spend-cap/refusal-reason";
import { runStepWithModelMode } from "../model-mode-runner";
import { ScopeStopError } from "../scope-stop-guard";
import { keepAnswer, stoppedAnswerField } from "../stopped-answer";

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
const interrupt = (runStatus: string, handoffLedgerId: string | null = null) => new HandoffInterrupt("run", runStatus, handoffLedgerId);

describe("the answer a Stop leaves behind", () => {
  it("a Stop at the second model keeps the first answer and says that it may have cost money", async () => {
    const stop = new ScopeStopError("Global stop is engaged (company)");
    expect(await cascade(stop)).toEqual(kept);
    expect(thrownReason(stop)).toMatchObject({ code: "SCOPE_STOPPED", params: { mayHaveCost: 1 } });
    expect(JSON.stringify(Object.entries(stop))).not.toContain(FIRST); // an error is logged with all its fields
  });
  it.each(["CANCELLED", "FAILED"])("a run that is %s keeps it too", async status => {
    expect(await cascade(interrupt(status))).toEqual(kept);
  });
  it("a pause, a handoff, a lost claim and any other failure keep none", async () => {
    for (const err of [interrupt("PAUSED"), interrupt("CANCELLED", "ledger"), new ResumeClaimError(false), new Error("ECONNRESET")]) expect(await cascade(err)).toEqual({});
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
