import { logger } from "../../lib/logger";
import { ResumeClaimError } from "../agent/resume-claim";

/** Not lost ownership: this runner still closes the run. As a ResumeClaimError it bypasses provider retry and failover. */
export class ScopeStopError extends ResumeClaimError {
  /** True when an earlier try of the same call had already left, so its cost is unknown. */
  afterSend = false;
  constructor(reason: string) {
    super(false);
    this.message = reason;
  }
}

export interface ScopeStopGuardOptions {
  /** Called at the first refusal, before it is recorded. */
  onRefuse?: (reason: string) => void;
  /** Called when the fan-out already cancelled the run. */
  onCancelled?: () => void;
  /** What this loop has paid so far, carried by the interrupt of a cancelled run. */
  paidUsd?: () => number;
  /** Extra fields of the audit row. */
  details?: Record<string, unknown>;
  /** A step rerun works outside its run's life: the run is usually over and no fan-out reaches it, so the run's status
   * does not matter here. Not pushed: the person who asked for it gets the answer. */
  rerun?: boolean;
}

/**
 * ONY-05: the global Stop / agent lock for work in flight, checked where the loops already prove ownership (before every
 * model turn, model dispatch and tool call). The first refusal is final for this delivery and is reported once, whatever
 * number of parallel calls meet it. A run the fan-out already cancelled is parked like every cancelled run, without a
 * second refusal. A run that waits (PAUSED, WAITING_APPROVAL) is left to the turn-boundary check, which keeps its
 * approval (for a flat step it asks `covers` while the run waits). A request that was already sent is not recalled: its cost and effect are recorded.
 */
export function createScopeStopGuard(runId: string, tenantId: string, opts: ScopeStopGuardOptions = {}) {
  let refused: string | null = null;
  let reported: Promise<void> | undefined;
  const refuse = (reason: string, report: () => Promise<void>) => {
    refused ??= reason;
    reported ??= report().catch((err) => logger.error({ runId, err }, "scope stop refusal could not be recorded"));
    opts.onRefuse?.(reason);
  };
  return {
    refused: () => refused !== null,
    /** Without a refusal of its own: only whether a stop covers the run now. */
    covers: async (): Promise<boolean> => {
      const { scopeStopRefusal } = await import("../governance/engine");
      return refused !== null || await scopeStopRefusal(runId, tenantId) !== null;
    },
    /** The delegation's governance check met the latch first and already reported it. */
    adopt: (reason: string) => refuse(reason, async () => {}),
    async check(): Promise<void> {
      if (refused === null) {
        const { scopeStopRefusal } = await import("../governance/engine");
        const refusal = await scopeStopRefusal(runId, tenantId);
        if (!refusal) return;
        if (!opts.rerun && refusal.runStatus === "CANCELLED") {
          opts.onCancelled?.();
          const { HandoffInterrupt } = await import("../agent/claude");
          throw new HandoffInterrupt(runId, "CANCELLED", null, opts.paidUsd?.() ?? 0);
        }
        // Every other state refuses, also a run that is already over: its step can still be at work, and no fan-out reaches it.
        if (!opts.rerun && ["PAUSED", "WAITING_APPROVAL"].includes(refusal.runStatus)) return;
        refuse(refusal.reason, () => refusal.report({ push: !opts.rerun, details: opts.details }));
      }
      await reported;
      throw new ScopeStopError(refused!);
    },
  };
}
export type ScopeStopGuard = ReturnType<typeof createScopeStopGuard>;
