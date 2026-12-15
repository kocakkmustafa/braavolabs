import { resolveSpendLimit, usdToMicros } from "../approval/paid-spend";

export interface GroupBudget {
  spentUsd: number;
  counted: ReadonlyMap<string, number>;
  activeSteps: number;
}

/**
 * BRA-358: split the remaining run/job allowance only among steps that need to run.
 * A resumed row is already in the pass total. Only a cost increase since that
 * snapshot comes out of this worker's share. Never round up a sibling's share.
 */
export function stepAllowanceMicros(
  run: { budgetUsd?: unknown; jobBudget?: unknown; costUsd?: unknown },
  group: GroupBudget | undefined,
  rowId: string,
  priorUsd: number,
): number {
  const { limitMicros } = resolveSpendLimit(run.budgetUsd ?? 1, run.jobBudget);
  const stored = usdToMicros(Number(run.costUsd ?? 0));
  const spent = usdToMicros(group?.spentUsd ?? 0);
  const counted = usdToMicros(group?.counted.get(rowId) ?? 0);
  const prior = usdToMicros(priorUsd);
  const size = group?.activeSteps ?? 1;
  if (limitMicros === null || stored === null || spent === null || counted === null || prior === null ||
      !Number.isSafeInteger(size) || size < 1) return 0;
  const share = Math.floor((limitMicros - Math.max(stored, spent)) / size);
  return Math.max(0, share - Math.max(0, prior - counted));
}
