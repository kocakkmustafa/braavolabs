import { PLAN_PRICING } from "@ai-company-os/core";
import type { PlanLabelView } from "../../lib/plan-gate";

/**
 * BRA-273 — the "current plan" card on /billing. Presentational (static-markup tested): the internal entitlement code
 * (MANUAL_REVIEW / FREE) never reaches the reader. Without a subscription the card says "No subscription": no ACTIVE badge,
 * no price line, no run telemetry. A subscribed account keeps its name, badge, the Individual price line and run telemetry.
 */
export interface PlanSummaryCardProps {
  view: PlanLabelView;
  /** Normalised plan id (price line is shown for INDIVIDUAL only, as before). */
  plan: string;
  noSubscriptionLabel: string;
  activeLabel: string;
  priceSuffix: string;
  runsRemainingLabel: string;
  /** "Renews <date> …" / "Cancels <date> …" or null when the tenant has no subscription record. */
  renewalText: string | null;
  /** Remaining runs; `null` = unlimited. */
  runsRemaining: number | null;
  /** Shown under the name while the plan cannot be stated (a billing read failed): "can't be shown right now". null = say nothing. */
  unavailableText?: string | null;
}

export default function PlanSummaryCard({ view, plan, noSubscriptionLabel, activeLabel, priceSuffix, runsRemainingLabel, renewalText, runsRemaining, unavailableText }: PlanSummaryCardProps) {
  const name = view.kind === "named" ? view.name : view.kind === "none" ? noSubscriptionLabel : "—";
  return (
    <div className="bv-glass p-[26px] flex-1" data-testid="plan-summary-card">
      <div className="flex items-center gap-3 mb-[14px]">
        <span className="bv-display uppercase tracking-tight text-on-surface" data-testid="plan-summary-name">{name}</span>
        {view.kind === "named" && <span className="bv-pill bv-pill-cyan">{activeLabel}</span>}
      </div>
      {/* BRA-006: the web shows one price (Individual). A legacy Team tenant keeps its plan name but no price line. */}
      {view.kind === "named" && plan === "INDIVIDUAL" && (
        <div className="flex items-baseline gap-1 mb-[6px]">
          <span className="bv-headline text-on-surface">{`$${PLAN_PRICING.INDIVIDUAL.monthlyUsd}`}</span>
          <span className="bv-caption">{priceSuffix}</span>
        </div>
      )}
      {view.kind === "pending" && unavailableText && <p className="bv-caption text-on-surface-variant" data-testid="plan-unavailable">{unavailableText}</p>}
      {renewalText && <p className="bv-mono text-on-surface-variant mb-[20px]">{renewalText}</p>}
      {/* Operational run telemetry; not an inference entitlement. */}
      {view.kind === "named" && (
        <div
          className="flex items-center gap-3 px-4 py-3 rounded-[11px] mt-5"
          style={{ border: "1px solid rgba(var(--bv-status-running, 255,122,26), 0.35)", background: "rgba(255,122,26,0.06)" }}
        >
          <span className="bv-dot bv-running bv-ping flex-shrink-0" />
          <div className="flex items-baseline gap-2">
            <span className="bv-headline" style={{ color: "var(--bv-status-running)" }}>{runsRemaining === null ? "∞" : runsRemaining}</span>
            <span className="bv-caption">{runsRemainingLabel}{" "}{name}</span>
          </div>
        </div>
      )}
    </div>
  );
}
