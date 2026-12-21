// MAL-04 p (BRA-234): structured "spend stopped" code on the wire, so a client
// (the phone) can offer the raise-or-stop choice from a refused call instead of
// parsing free text. Pure helpers, no I/O. Design: spend-stop.md.
//
// Only a refusal because a customer limit is reached is a spend stop. Every
// other refusal (platform key off, unknown price, unbounded, loop, stopped,
// unavailable ...) is not: raising a limit would not let that call through.
import { scopes, type Scope } from "./reservation";

export const SPEND_STOPPED = "SPEND_STOPPED" as const;
/** Message prefix of lib/provider-reservation SpendBlocked (kept in sync by a test). */
export const SPEND_BLOCKED_PREFIX = "Provider spend blocked: ";
/** HTTP status of a spend stop that reaches the error handler. */
export const SPEND_STOPPED_STATUS = 402;

/** Scopes the phone can raise itself (PATCH /companies/:id/budget). */
const PHONE_RAISABLE: ReadonlySet<Scope> = new Set<Scope>(["company"]);

export type SpendStop = Readonly<{
  code: typeof SPEND_STOPPED;
  /** The limit that refused the call. */
  scope: Scope;
  /** Company whose limit the phone may offer to raise; null when the scope is not company. */
  raiseCompanyId: string | null;
}>;

const isScope = (value: unknown): value is Scope =>
  typeof value === "string" && (scopes as readonly string[]).includes(value);

/** Limit scope of a SpendBlocked reason, or null when the refusal is not a limit stop. */
export function spendStopScope(reason: unknown): Scope | null {
  return isScope(reason) ? reason : null;
}

/** Limit scope of a thrown SpendBlocked (duck-typed, so the error handler needs no DB imports). */
export function spendStopScopeOfError(err: unknown): Scope | null {
  const e = err as { name?: unknown; reason?: unknown; message?: unknown } | null;
  if (!e || e.name !== "SpendBlocked" || typeof e.message !== "string") return null;
  const scope = spendStopScope(e.reason);
  return scope && e.message === SPEND_BLOCKED_PREFIX + scope ? scope : null;
}

/** Limit scope of a stored step error: the exact SpendBlocked message, nothing else. */
export function spendStopScopeOfStepError(error: unknown): Scope | null {
  if (typeof error !== "string" || !error.startsWith(SPEND_BLOCKED_PREFIX)) return null;
  return spendStopScope(error.slice(SPEND_BLOCKED_PREFIX.length));
}

type StepLike = { status: string; error: string | null; stepIndex: number };

/**
 * Spend stop of a run: the run FAILED and its last failed step (highest
 * stepIndex) was refused by a reached limit. Anything else returns null, so a
 * run that failed for another reason never offers a raise.
 */
export function runSpendStop(run: { status: string; steps: readonly StepLike[] }, companyId: string): SpendStop | null {
  if (run.status !== "FAILED") return null;
  let last: StepLike | null = null;
  for (const step of run.steps) {
    if (step.status === "FAILED" && (last === null || step.stepIndex > last.stepIndex)) last = step;
  }
  const scope = last ? spendStopScopeOfStepError(last.error) : null;
  if (!scope) return null;
  return { code: SPEND_STOPPED, scope, raiseCompanyId: PHONE_RAISABLE.has(scope) ? companyId : null };
}
