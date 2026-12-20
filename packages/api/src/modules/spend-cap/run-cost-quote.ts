// MAL-02 (BRA-426): pre-run cost quote and explicit consent.
//
// Before a manual run starts, the server states the upper limit of what the
// run may spend on the customer's own provider keys, and the start request
// must echo that exact quote back as consent. See spend-policy.md, "Pre-run
// quote and consent (MAL-02)".
//
// What counts as a verified upper limit: the customer's task budget (the job
// budget's maxUsd for this run), and only while PROVIDER_SPEND_CAP is on. In
// that mode every metered provider call takes a worst-case hold against the
// run's job scope before anything is sent (MAL-01 spend store), so the run's
// provider spend cannot pass the budget without an overrun halt. With the cap
// flag off the budget is checked only after each step, so it is shown as an
// unverified figure. Without a task budget there is no upper limit: the quote
// says so (null), and null is never shown or counted as zero.
import crypto from "node:crypto";
import { z } from "zod";
import type { JobBudget } from "../run/job-budget";

export const RUN_COST_QUOTE_VERSION = "run-cost-quote.v1" as const;

/** OFF by default. With it on, POST /pipelines/:id/run needs matching consent. */
export function runCostConsentEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RUN_COST_CONSENT === "true";
}

/**
 * verified: a task budget enforced before every metered call (cap flag on).
 * unverified: a task budget exists but is checked only between steps.
 * unbounded: no task budget, so no upper limit exists. Never zero.
 */
export type RunCostBoundStatus = "verified" | "unverified" | "unbounded";

export interface RunCostQuote {
  version: typeof RUN_COST_QUOTE_VERSION;
  pipelineId: string;
  status: RunCostBoundStatus;
  /** Decimal USD string with 6 places, only when status is "verified". */
  upperBoundUsd: string | null;
  /** The customer's task budget as set, verified or not; null when none. */
  taskBudgetUsd: string | null;
  /** The mechanism that makes the bound hold, or null. */
  enforcedBy: "provider-spend-cap" | null;
  /** Binds consent to this exact quote, person and pipeline revision. */
  quoteId: string;
}

export interface RunCostQuoteInput {
  tenantId: string;
  userId: string;
  pipelineId: string;
  /** Pipeline revision: any edit makes earlier consent stale. */
  pipelineUpdatedAt: Date;
  /** The job budget the run would be created with (after playbook replay rules). */
  jobBudget: JobBudget | null;
  spendCapOn: boolean;
}

export class RunCostQuoteError extends Error {
  constructor(message: string) { super(message); this.name = "RunCostQuoteError"; }
}

/** Same rounding as the spend store's limit reader (Math.round to micro-USD). */
function budgetMicros(value: unknown): bigint | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new RunCostQuoteError("Invalid task budget");
  const micros = Math.round(value * 1e6);
  if (!Number.isSafeInteger(micros)) throw new RunCostQuoteError("Invalid task budget");
  return BigInt(micros);
}

export function formatMicrosUsd(micros: bigint): string {
  if (micros < 0n) throw new RunCostQuoteError("Negative amount");
  const whole = micros / 1_000_000n;
  const frac = (micros % 1_000_000n).toString().padStart(6, "0");
  return `${whole}.${frac}`;
}

export function quoteRunCost(input: RunCostQuoteInput): RunCostQuote {
  const { tenantId, userId, pipelineId, pipelineUpdatedAt, jobBudget, spendCapOn } = input;
  if (!tenantId || !userId || !pipelineId || !(pipelineUpdatedAt instanceof Date) || Number.isNaN(pipelineUpdatedAt.getTime())) {
    throw new RunCostQuoteError("Incomplete quote input");
  }
  const budget = budgetMicros(jobBudget?.maxUsd);
  const taskBudgetUsd = budget === null ? null : formatMicrosUsd(budget);
  const status: RunCostBoundStatus = budget === null ? "unbounded" : spendCapOn === true ? "verified" : "unverified";
  const upperBoundUsd = status === "verified" ? taskBudgetUsd : null;
  const enforcedBy = status === "verified" ? "provider-spend-cap" as const : null;
  const quoteId = crypto.createHash("sha256").update(JSON.stringify([
    RUN_COST_QUOTE_VERSION, tenantId, userId, pipelineId, pipelineUpdatedAt.toISOString(),
    status, upperBoundUsd, taskBudgetUsd, enforcedBy,
  ])).digest("hex");
  return { version: RUN_COST_QUOTE_VERSION, pipelineId, status, upperBoundUsd, taskBudgetUsd, enforcedBy, quoteId };
}

/**
 * The client's consent: the quote id it showed and the exact upper bound it
 * showed. upperBoundUsd must be present; null means the person approved a run
 * with no upper limit, and it never matches a "0.000000" bound or vice versa.
 */
export const RunCostConsentSchema = z.object({
  quoteId: z.string().regex(/^[0-9a-f]{64}$/),
  upperBoundUsd: z.union([z.string().regex(/^\d{1,12}\.\d{6}$/), z.null()]),
}).strict();
export type RunCostConsent = z.infer<typeof RunCostConsentSchema>;

export type ConsentVerdict =
  | { ok: true; consent: RunCostConsent }
  | { ok: false; code: "cost-consent-required" | "cost-consent-invalid" | "cost-consent-stale" };

export function checkRunCostConsent(quote: RunCostQuote, raw: unknown): ConsentVerdict {
  if (raw === undefined || raw === null) return { ok: false, code: "cost-consent-required" };
  const parsed = RunCostConsentSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, code: "cost-consent-invalid" };
  const consent = parsed.data;
  if (consent.quoteId !== quote.quoteId || consent.upperBoundUsd !== quote.upperBoundUsd) {
    return { ok: false, code: "cost-consent-stale" };
  }
  return { ok: true, consent };
}
