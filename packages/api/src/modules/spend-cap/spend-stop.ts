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

export type SpendStop = Readonly<{
  code: typeof SPEND_STOPPED;
  /** The limit that refused the call. */
  scope: Scope;
  /** Company whose limit a client may offer to raise (PATCH /companies/:id/budget); null when the scope is not company. */
  raiseCompanyId: string | null;
  /** Only with scope project: the pipeline whose limit it is (PATCH /pipelines/:id/budget). */
  raiseProjectId?: string;
  /** Only with scope agent: the one agent whose limit it is (PATCH /agents/:id/budget). */
  raiseAgentId?: string;
}>;

const isScope = (value: unknown): value is Scope =>
  typeof value === "string" && (scopes as readonly string[]).includes(value);

/** Any SpendBlocked, by its message: nothing was sent. Duck-typed, so callers import no DB code. */
export const isSpendBlocked = (err: unknown): boolean => err instanceof Error && err.message.startsWith(SPEND_BLOCKED_PREFIX);

/** Limit scope of a SpendBlocked reason, or null when the refusal is not a limit stop. */
export function spendStopScope(reason: unknown): Scope | null {
  return isScope(reason) ? reason : null;
}

/**
 * Limit scope of a thrown SpendBlocked: an Error with a scope `reason` and exactly the
 * SpendBlocked message. Duck-typed, so the error handler imports no DB code.
 */
export function spendStopScopeOfError(err: unknown): Scope | null {
  if (!(err instanceof Error)) return null;
  const scope = spendStopScope((err as { reason?: unknown }).reason);
  return scope && err.message === SPEND_BLOCKED_PREFIX + scope ? scope : null;
}

/** Limit scope of a stored step error: the exact SpendBlocked message, nothing else. */
export function spendStopScopeOfStepError(error: unknown): Scope | null {
  if (typeof error !== "string" || !error.startsWith(SPEND_BLOCKED_PREFIX)) return null;
  return spendStopScope(error.slice(SPEND_BLOCKED_PREFIX.length));
}

/** Extra fields of a STEP_FAILED event: the code and the limit when the step error is a limit refusal, otherwise none. */
export function spendStopEventFields(error: unknown): { code: typeof SPEND_STOPPED; scope: Scope } | Record<never, never> {
  const scope = spendStopScopeOfStepError(error);
  return scope ? { code: SPEND_STOPPED, scope } : {};
}

/** The ceilings of the server are not the ones this run began with. The run keeps to its own, so it cannot go on under others. */
export const LOOP_LIMITS_CHANGED = "the limits of AI turns and messages were changed after this run had begun. Start the job as a new run to go on.";

/**
 * RUN_LOOP_BUDGET: a used-up ceiling in words, for every client that shows the error as it is. The web app has its own sentence for it
 * (packages/ui lib/run-cost/runError.ts knows the text up to "is reached"). Not a spend stop: no money limit would let the call through.
 * The ceilings count for the run, whoever starts it again and however: only a new run begins at zero.
 */
export const loopRefusal = (reason: string): string => {
  if (reason === "limitsChanged") return LOOP_LIMITS_CHANGED;
  const what = reason === "turns" ? "AI turns" : reason === "agentMessages" ? "messages between agents" : null;
  return what ? `the run's limit of ${what} is reached. Start the job as a new run to go on.` : "loop " + reason;
};

type StepLike = { id?: string; agentId?: string | null; status: string; error: string | null; stepIndex: number; createdAt?: Date | string | null };

/** Run-level terminal error of a step run ("Step failed: <step error>") or a hierarchical run (bare). */
const STEP_FAILED_PREFIX = "Step failed: ";

/** Limit scope named by the run's own terminal error, or null. */
export function spendStopScopeOfRunError(error: unknown): Scope | null {
  if (typeof error !== "string") return null;
  const bare = error.startsWith(STEP_FAILED_PREFIX) ? error.slice(STEP_FAILED_PREFIX.length) : error;
  return spendStopScopeOfStepError(bare);
}

const time = (value: Date | string | null | undefined): number => {
  const t = value instanceof Date ? value.getTime() : typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(t) ? t : Number.NEGATIVE_INFINITY;
};

/** A retry adds a new row with the same stepIndex: keep only the newest row of each step (createdAt, then id). */
function newestRows(steps: readonly StepLike[]): StepLike[] {
  const newest = new Map<number, StepLike>();
  for (const step of steps) {
    const seen = newest.get(step.stepIndex);
    const later = !seen || time(step.createdAt) > time(seen.createdAt) ||
      (time(step.createdAt) === time(seen.createdAt) && String(step.id ?? "") > String(seen.id ?? ""));
    if (later) newest.set(step.stepIndex, step);
  }
  return [...newest.values()];
}

/**
 * Spend stop of a run. The run's own terminal error decides (sequential and parallel
 * runs prefix the step error with "Step failed: ", hierarchical runs store the manager's
 * error bare). It can be stale (a retry or a handoff refusal does not clear it), so a failed
 * worker, an older attempt or another member of a parallel group never names the
 * reason. It must also agree with the newest rows (one per stepIndex): in a step run
 * every newest FAILED row is that refusal, in a hierarchical run the manager row
 * (stepIndex 0) is. Anything else (other failure, no failed step, an old refusal
 * that a retry replaced, a parallel group with another failure) returns null.
 * Each of the three limits with a setter names its own target and never another one. An agent limit names an agent only
 * when every refused step was that agent's: raising one of two would not let the run through.
 */
export function runSpendStop(
  run: { status: string; error?: string | null; steps: readonly StepLike[] },
  companyId: string,
  projectId?: string,
): SpendStop | null {
  if (run.status !== "FAILED" || typeof run.error !== "string") return null;
  const scope = spendStopScopeOfRunError(run.error);
  if (!scope) return null;
  const newest = newestRows(run.steps);
  const refused = (step: StepLike | undefined) => step?.status === "FAILED" && spendStopScopeOfStepError(step.error) === scope;
  const failed = newest.filter(step => step.status === "FAILED");
  const stepRun = run.error.startsWith(STEP_FAILED_PREFIX);
  const manager = newest.find(step => step.stepIndex === 0);
  const agrees = stepRun
    // Step run: run.error names the first failed member of a parallel group, not the cause in time.
    // Offer a raise only when every failed step was refused by this same limit (a raise alone fixes the run).
    // A RUNNING row in a FAILED run is a member that threw before closing its row: its failure is unknown.
    ? failed.length > 0 && failed.every(refused) && !newest.some(step => step.status === "RUNNING")
    // Hierarchical run: the manager row (stepIndex 0) ended the run; failed workers do not count.
    : refused(manager);
  if (!agrees) return null;
  const agents = new Set((stepRun ? failed : [manager]).map(step => step?.agentId ?? null));
  const [agentId] = agents;
  return {
    code: SPEND_STOPPED, scope, raiseCompanyId: scope === "company" ? companyId : null,
    ...(scope === "project" && projectId ? { raiseProjectId: projectId } : {}),
    ...(scope === "agent" && agents.size === 1 && agentId ? { raiseAgentId: agentId } : {}),
  };
}
