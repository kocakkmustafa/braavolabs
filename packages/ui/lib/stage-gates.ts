/**
 * AJS-09: the step editor of a pipeline and its two gates, a milestone after a step and a person's approval before a
 * stage. What is saved here is what the runner reads (api: modules/pipeline/milestone-evidence.ts, stage-approval.ts).
 */
export interface StoredStep { name: string; agentRole: string; order: number; config?: unknown }
/** `parallel`: the step runs in the same stage as the one before it. The first step's flag counts for nothing. */
export interface StepDraft { name: string; agentRole: string; parallel: boolean; config?: Record<string, unknown> }
export type Gate = "milestone" | "approveBefore";

const asObject = (config: unknown) =>
  config && typeof config === "object" && !Array.isArray(config) ? config as Record<string, unknown> : undefined;

/** As the server reads it: anything but an explicit "no" counts as set. */
export function hasGate(config: unknown, gate: Gate): boolean {
  const v = asObject(config)?.[gate];
  if (typeof v === "string") return !["", "false", "0", "no"].includes(v.trim().toLowerCase());
  return v !== undefined && v !== null && v !== false && v !== 0;
}

/** As the runner: a step without a number stands where it is stored. */
export const orderOf = (step: { order?: unknown }, index: number): number => (typeof step.order === "number" ? step.order : index);

export function draftFrom(steps: readonly StoredStep[]): StepDraft[] {
  const sorted = steps.map((s, i) => ({ ...s, order: orderOf(s, i) })).sort((a, b) => a.order - b.order);
  return sorted.map((s, i) => ({ name: s.name, agentRole: s.agentRole, parallel: i > 0 && s.order === sorted[i - 1].order,
    ...(asObject(s.config) ? { config: asObject(s.config) } : {}) }));
}

/** The 0-based stage of a row. */
export function stageOf(draft: ReadonlyArray<{ parallel: boolean }>, i: number): number {
  let stage = 0;
  for (let k = 1; k <= i; k++) if (!draft[k].parallel) stage++;
  return stage;
}

/** Without row i. Was it the first of its stage, the next row of that stage becomes the first; it does not join the stage above. */
export const withoutStep = (draft: readonly StepDraft[], i: number): StepDraft[] =>
  draft.flatMap((s, k) => (k === i ? [] : [k === i + 1 && !draft[i].parallel ? { ...s, parallel: false } : s]));

/**
 * Row i up (-1) or down (1). Inside its stage it changes places with its neighbour. At the edge of its stage it leaves it,
 * goes past the whole next stage and stands alone there. The other rows keep their stages, so no approval reaches a step
 * that did not have it. Joining a stage is the job of the parallel button.
 */
export function withStepMoved(draft: readonly StepDraft[], i: number, dir: -1 | 1): StepDraft[] {
  const j = i + dir;
  if (!draft[i] || !draft[j]) return [...draft];
  const next = stageOf(draft, j);
  if (stageOf(draft, i) === next) {
    return draft.map((s, k) => (k === i || k === j ? { ...draft[k === i ? j : i], parallel: s.parallel } : s));
  }
  const before = draft.filter((_, k) => k !== i && (dir === 1 ? stageOf(draft, k) <= next : stageOf(draft, k) < next)).length;
  const rest = withoutStep(draft, i);
  return [...rest.slice(0, before), { ...draft[i], parallel: false }, ...rest.slice(before)];
}

function withGate(step: StepDraft, gate: Gate, on: boolean): StepDraft {
  const { [gate]: _old, ...rest } = step.config ?? {};
  const { config: _config, ...plain } = step;
  const config = on ? { ...rest, [gate]: true } : rest;
  return Object.keys(config).length ? { ...plain, config } : plain;
}

export const setMilestone = (draft: StepDraft[], i: number, on: boolean): StepDraft[] =>
  draft.map((s, k) => (k === i ? withGate(s, "milestone", on) : s));

/** One approval opens a whole stage, so it belongs to all of its steps: taking one of them away does not take it away. */
export const setStageApproval = (draft: StepDraft[], i: number, on: boolean): StepDraft[] =>
  draft.map((s, k) => (stageOf(draft, k) === stageOf(draft, i) ? withGate(s, "approveBefore", on) : s));

/** After a load, a move or a change of stages: what the box shows for a stage is written on each of its steps. */
export const spreadApproval = (draft: StepDraft[]): StepDraft[] =>
  draft.map((s, i) => (stageHasApproval(draft, i) ? withGate(s, "approveBefore", true) : s));

export const stageHasApproval = (draft: readonly StepDraft[], i: number): boolean =>
  draft.some((s, k) => stageOf(draft, k) === stageOf(draft, i) && hasGate(s.config, "approveBefore"));

/** `gates`: the server offers them. Then they are written as true or not at all; otherwise a config goes back as it came. */
export function stepsToSave(draft: StepDraft[], nameless: (i: number) => string, gates: boolean): StoredStep[] {
  return draft.map((s, i) => {
    const step = gates
      ? withGate(withGate(s, "milestone", hasGate(s.config, "milestone")), "approveBefore", stageHasApproval(draft, i))
      : s;
    return { name: s.name.trim() || nameless(i), agentRole: s.agentRole.trim(), order: stageOf(draft, i),
      ...(step.config ? { config: step.config } : {}) };
  });
}
