"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { apiFetch } from "../../lib/api";
import { useLocalizedFailure } from "../../lib/localized-error";
import { isLimitLost } from "../../lib/run-cost/consent";

/** The line "Resume the run when the check is done" stands on the page (AJS-09), so its button does too. */
export const waitsForCheck = (run: { status?: string; waitingFor?: unknown }) =>
  run.status?.toUpperCase() === "PAUSED" && (run.waitingFor as { kind?: unknown } | null | undefined)?.kind === "milestone";

export default function ResumeWaiting({ runId, token, onResumed, held = false, onBusy }: {
  runId: string;
  token: string;
  onResumed: () => Promise<void>;
  /** Another action of this run waits for its answer: one goes at a time. */
  held?: boolean;
  onBusy?: (busy: boolean) => void;
}) {
  const t = useTranslations();
  const describeFailure = useLocalizedFailure();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function resume() {
    if (busy || held) return;
    setBusy(true);
    onBusy?.(true);
    setFailed(null);
    try {
      await apiFetch(`/runs/${runId}/resume`, { method: "POST", token });
    } catch (e) {
      setFailed(isLimitLost(e) ? t("app.runCost.limitLost") : describeFailure(e, t("app.runDetail.actionFailed")));
    }
    // Also after a refusal: somebody else may have resumed it. A failed read says nothing about the resume.
    try {
      await onResumed();
    } catch {
      // the live stream reads again
    } finally {
      setBusy(false);
      onBusy?.(false);
    }
  }

  return (
    <div style={{ marginTop: 10 }}>
      <button type="button" data-testid="run-resume" onClick={() => void resume()} aria-disabled={busy || held} className="bv-btn bv-btn-primary bv-btn-sm aria-disabled:opacity-50 aria-disabled:cursor-not-allowed">
        {t("app.runDetail.resume")}
      </button>
      {failed && <p role="alert" className="bv-caption" style={{ margin: "8px 0 0", color: "var(--bv-status-failed)" }}>{failed}</p>}
    </div>
  );
}
