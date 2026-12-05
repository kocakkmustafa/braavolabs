/**
 * Reserved run-step names (BRA-111b).
 *
 * The HIERARCHICAL runner writes bookkeeping rows into `run_steps` with fixed names:
 * `manager:dispatch` (its own dispatch turn, stepIndex 0, agentId = the manager) and
 * `delegate:<worker>` (one per delegation). Governance must not count the manager row as a step of
 * work, and other readers (step-graph, delegation resume) recognise the delegate rows by their
 * prefix. In a SEQUENTIAL run the step name is user free text (`pipeline.steps[].name`), so a NAME
 * can never be what tells the two apart:
 *
 *  1. `isManagerDispatchRow` is the STRUCTURAL test the governance engine uses: the run must be of a
 *     HIERARCHICAL pipeline AND the row must be the manager's dispatch row (stepIndex 0, agentId =
 *     pipeline.managerAgentId, the name the runner writes). A sequential run never matches, whatever
 *     its steps are called, so a user cannot hide a step from the loop stop or the step/token budget
 *     by naming it `manager:dispatch`.
 *  2. `assertNoReservedStepNames` rejects the reserved names where step definitions are written
 *     (create, update, restore, natural-language builder, import, template install/publish), so the
 *     confusing names do not enter new pipelines at all. It is defence in depth: (1) alone already
 *     makes the engine correct for rows written any other way (legacy pipelines, direct DB writes).
 */
import { AppError } from "../../middleware/error";

/** Name of the run-step row the hierarchical runner writes for its manager (hierarchical.ts recordManagerDispatch). */
export const MANAGER_DISPATCH_STEP_NAME = "manager:dispatch";
/** Prefix of the run-step rows the hierarchical runner writes per delegation (hierarchical-runner.ts). */
export const DELEGATE_STEP_PREFIX = "delegate:";

/** True for a name a user-written step must not carry (compared trimmed and case-insensitively). */
export function isReservedStepName(name: unknown): boolean {
  if (typeof name !== "string") return false;
  const n = name.trim().toLowerCase();
  return n === MANAGER_DISPATCH_STEP_NAME || n.startsWith(DELEGATE_STEP_PREFIX);
}

/**
 * Throws a 422 when any step definition in `steps` has a reserved name. Anything that is not an
 * array of objects with a string `name` is left to the callers' own schema validation.
 */
export function assertNoReservedStepNames(steps: unknown): void {
  if (!Array.isArray(steps)) return;
  for (const s of steps) {
    const name = s && typeof s === "object" ? (s as { name?: unknown }).name : undefined;
    if (isReservedStepName(name)) {
      throw new AppError(
        422,
        `Step name "${String(name).slice(0, 40)}" is reserved for hierarchical runs ("${MANAGER_DISPATCH_STEP_NAME}" and names starting with "${DELEGATE_STEP_PREFIX}"). Choose another name.`,
      );
    }
  }
}

/**
 * Structural test: is `step` the manager's dispatch bookkeeping row of a HIERARCHICAL run?
 * Needs the run's pipeline (`pipelineType`, `managerAgentId`), which the governance engine already loads.
 */
export function isManagerDispatchRow(
  step: { name: string; stepIndex: number; agentId: string | null },
  pipeline: { pipelineType: string; managerAgentId: string | null },
): boolean {
  return (
    pipeline.pipelineType === "HIERARCHICAL" &&
    step.name === MANAGER_DISPATCH_STEP_NAME &&
    step.stepIndex === 0 &&
    step.agentId !== null &&
    step.agentId === pipeline.managerAgentId
  );
}
