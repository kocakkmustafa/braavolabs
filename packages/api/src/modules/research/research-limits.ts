/**
 * Bounds of the per-session web-research knobs (BRA-213). Pure and dependency
 * free so the HTTP route, the agent tool and the service share ONE definition.
 * The HTTP route validates against RESEARCH_LIMITS (research.router.ts); the tool
 * path (model-supplied, unvalidated input) is clamped to them by
 * clampResearchLimits.
 */
export const RESEARCH_LIMITS = {
  maxRounds: { min: 1, max: 6, default: 3 },
  maxSources: { min: 5, max: 40, default: 20 },
  maxCostUsd: { min: 0.1, max: 10, default: 1.0 },
} as const;

// BRA-340: normalise subtraction noise only for deciding what can run next
// (e.g. 0.10 - (0.09 + 0.01)). Never round or cap the recorded spend here.
// A single model call may still overshoot before its cost is reported.
export function remainingResearchBudget(maxCostUsd: unknown, spent: number): number {
  const remaining = Number(maxCostUsd) - spent;
  return Number.isFinite(remaining) && remaining > 0 ? Number(remaining.toFixed(12)) : 0;
}

// Only accept the loop's own non-enumerable data property (withCostSoFar).
// Avoid getters, numeric coercion and parsing provider messages.
export function failedLoopSpend(err: unknown): number | undefined {
  if (!(err instanceof Error)) return undefined;
  const stamp = Object.getOwnPropertyDescriptor(err, "costSoFarUsd");
  if (!stamp || stamp.enumerable || !("value" in stamp)) return undefined;
  const cost: unknown = stamp.value;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : undefined;
}

/** A comparison with no surviving answer can still have metered spend. */
export class FailedComparison extends Error {
  constructor(message: string, readonly spentUsd: number) {
    super(message);
  }
}

function clampNumber(value: unknown, min: number, max: number, integer: boolean): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  const v = integer ? Math.trunc(value) : value;
  return Math.min(max, Math.max(min, v));
}

/**
 * Clamp model- or caller-supplied research limits into RESEARCH_LIMITS.
 * Larger values are cut down to the maximum, smaller ones raised to the minimum;
 * a missing or non-numeric value stays undefined (the default applies).
 */
export function clampResearchLimits(input: { maxRounds?: unknown; maxSources?: unknown; maxCostUsd?: unknown }): {
  maxRounds?: number;
  maxSources?: number;
  maxCostUsd?: number;
} {
  const L = RESEARCH_LIMITS;
  return {
    maxRounds: clampNumber(input.maxRounds, L.maxRounds.min, L.maxRounds.max, true),
    maxSources: clampNumber(input.maxSources, L.maxSources.min, L.maxSources.max, true),
    maxCostUsd: clampNumber(input.maxCostUsd, L.maxCostUsd.min, L.maxCostUsd.max, false),
  };
}
