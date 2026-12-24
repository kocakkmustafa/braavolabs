import type { StepDef, StepExecutionResult } from "./executor";
import { hasOrderedReview } from "./ordered-review-signer";

/**
 * EKP-08 w: a parallel group with reviewed steps. The run has one place to wait for signatures, so the steps without
 * reviewers run side by side first and the reviewed ones follow one at a time, each with the input and the shared memory
 * the group started with. Nobody is asked to sign once a sibling has failed or the run has stopped. Results are in the
 * order of the group (`stepsBefore` in ordered-review-content.ts checks the same order).
 */
export async function runReviewedGroup(group: readonly StepDef[],
  start: (step: StepDef, idx: number, memory?: Map<string, unknown>) => Promise<StepExecutionResult>,
  memory: ReadonlyMap<string, unknown>): Promise<PromiseSettledResult<StepExecutionResult>[]> {
  const results = new Array<PromiseSettledResult<StepExecutionResult>>(group.length);
  const free = group.flatMap((step, idx) => hasOrderedReview(step) ? [] : [idx]);
  const settled = await Promise.allSettled(free.map(idx => start(group[idx], idx)));
  settled.forEach((result, i) => { results[free[i]] = result; });
  const notStarted = (status: "FAILED" | "INTERRUPTED", reasoning: string): PromiseSettledResult<StepExecutionResult> =>
    ({ status: "fulfilled", value: { stepId: "", status, reasoning, output: null, costUsd: 0, toolCallIds: [] } });
  for (const [idx, step] of group.entries()) {
    if (!hasOrderedReview(step)) continue;
    const ended = results.flatMap((r, i) => r ? [{ r, name: group[i].name }] : []);
    const failed = ended.find(({ r }) => r.status === "rejected" || r.value.status === "FAILED");
    if (failed) {
      const why = failed.r.status === "rejected" ? "it stopped unexpectedly" : failed.r.value.reasoning;
      results[idx] = notStarted("FAILED", `Not started: "${failed.name}" of the same group failed: ${why}`);
    } else if (ended.some(({ r }) => r.status === "fulfilled" && r.value.status === "INTERRUPTED")) {
      results[idx] = notStarted("INTERRUPTED", "Not started yet: the run stopped at another step of the same group");
    } else {
      [results[idx]] = await Promise.allSettled([start(step, idx, new Map(memory))]);
    }
  }
  return results;
}
