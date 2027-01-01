"use client";

import { useState } from "react";
import { useTranslations } from "next-intl";
import { apiFetch } from "../../lib/api";
import { useLocalizedFailure } from "../../lib/localized-error";
import { isLimitLost } from "../../lib/run-cost/consent";
import { runReadingOf } from "../../lib/second-read";

/** The page says "Resume the run when the check is done" (AJS-09), or the same about a second model's doubt (KOD-10): so its button is there too. */
export const waitsForCheck = (run: { status?: string; waitingFor?: unknown; secondRead?: unknown }) =>
  run.status?.toUpperCase() === "PAUSED"
  && ((run.waitingFor as { kind?: unknown } | null | undefined)?.kind === "milestone" || runReadingOf(run.secondRead)?.waits === true);

export default function ResumeWaiting({ runId, token, onResumed }: { runId: string; token: string; onResumed: () => Promise<void> }) {
  const t = useTranslations();
  const describeFailure = useLocalizedFailure();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function resume() {
    if (busy) return;
    setBusy(true);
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
    }
  }

  return (
    <div style={{ marginTop: 10 }}>
      <button type="button" data-testid="run-resume" onClick={() => void resume()} aria-disabled={busy} className="bv-btn bv-btn-primary bv-btn-sm aria-disabled:opacity-50 aria-disabled:cursor-not-allowed">
        {t("app.runDetail.resume")}
      </button>
      {failed && <p role="alert" className="bv-caption" style={{ margin: "8px 0 0", color: "var(--bv-status-failed)" }}>{failed}</p>}
    </div>
  );
}
