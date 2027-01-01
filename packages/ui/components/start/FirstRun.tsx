"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useLocale, useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { firstRunOffer, firstRunSummary, type FirstRunOffer, type FirstRunSummary } from "../../lib/first-run";
import { useLocalizedFailure } from "../../lib/localized-error";
import { CostConsentStopped } from "../../lib/run-cost/consent";
import { useAuthGuard } from "../../lib/useAuthGuard";
import { useDisplayFormats } from "../../lib/useDisplayFormats";
import { useStateLabel } from "../../lib/useStateLabel";
import { useCostConsent } from "../cost/useCostConsent";

const LOOK_AGAIN_MS = 4_000;

/**
 * ILK-04: the first run, at the end of onboarding. Before it: which pipeline runs, and which of its agents have no
 * instruction yet; that stops nothing. After it: state, finished steps and cost. Shows nothing once there are more runs,
 * and nothing while the workspace cannot be read: the page around it goes on without it.
 * `companyId`: the workspace that was made just now; without it the newest one.
 */
export default function FirstRun({ companyId }: { companyId?: string }) {
  const t = useTranslations("app");
  const locale = useLocale();
  const { token } = useAuthGuard();
  const describeFailure = useLocalizedFailure();
  const stateLabel = useStateLabel();
  const format = useDisplayFormats();
  const costConsent = useCostConsent(companyId);
  const [offer, setOffer] = useState<FirstRunOffer | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [summary, setSummary] = useState<FirstRunSummary | null>(null);
  const [unread, setUnread] = useState(false);
  const [look, setLook] = useState(0);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const title = useRef<HTMLHeadingElement>(null);
  const startedHere = useRef(false);

  useEffect(() => {
    if (!token) return;
    let active = true;
    (async () => {
      const page = await api.listRuns(token, 1);
      const only = page.total === 1 && !companyId ? page.runs[0]?.id : null; // a workspace made just now has no run yet
      if (only && active) setRunId(only);
      if (page.total !== 0) return;
      const id = companyId ?? (await api.listCompanies(token)).find((c) => c?.status === "ACTIVE")?.id;
      const found = id ? firstRunOffer(await api.getCompany(token, id)) : null;
      if (active) setOffer(found);
    })().catch(() => { /* nothing to say */ });
    return () => { active = false; };
  }, [token, companyId]);

  useEffect(() => {
    if (!token || !runId) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    api.getRun(token, runId).then((run) => {
      if (!active) return;
      const next = firstRunSummary(run, runId);
      setUnread(!next);
      if (!next) return;
      setSummary(next);
      if (!next.ended) timer = setTimeout(() => setLook((n) => n + 1), LOOK_AGAIN_MS);
    }, () => { if (active) setUnread(true); });
    return () => { active = false; if (timer) clearTimeout(timer); };
  }, [token, runId, look]);

  // The button that was pressed is gone.
  useEffect(() => { if (runId && startedHere.current) title.current?.focus(); }, [runId]);

  async function start() {
    if (!token || !offer || starting) return;
    setStarting(true);
    setError(null);
    try {
      const run = await costConsent.start(token, {
        subject: { pipelineId: offer.pipelineId },
        send: (current, consent) => api.triggerRun(current, offer.pipelineId, undefined, consent),
      });
      if (run?.id) { startedHere.current = true; setRunId(run.id); }
    } catch (e) {
      if (!(e instanceof CostConsentStopped)) setError(describeFailure(e));
    }
    setStarting(false);
  }

  if (!runId && !offer) return null;
  return (
    <section aria-labelledby="first-run-title" data-testid="first-run" className="bv-glass p-5 mb-6 text-start">
      <h2 id="first-run-title" ref={title} tabIndex={-1} className="bv-title">{t("firstRun.title")}</h2>
      {runId ? (
        <>
          <div role="status">
            {summary && (
              <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm text-on-surface">
                <dt className="text-on-surface-variant">{t("runsList.colStatus")}</dt>
                <dd>{stateLabel(summary.status)}</dd>
                {summary.steps && <dt className="text-on-surface-variant">{t("runsList.colSteps")}</dt>}
                {summary.steps && <dd>{t("firstRun.steps", summary.steps)}</dd>}
                <dt className="text-on-surface-variant">{t("companyStatus.cost")}</dt>
                <dd>{summary.costUsd === null ? t("runCost.unknown") : format.usd(summary.costUsd, 6)}</dd>
              </dl>
            )}
            {unread && <p className="text-sm text-on-surface mt-2">{t("firstRun.unread")}</p>}
          </div>
          <div className="flex flex-wrap gap-3 mt-4">
            <Link href={`/runs/${runId}`} className="bv-btn bv-btn-ghost min-h-11">{t("inbox.openRun")}</Link>
            {unread && <button type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={() => setLook((n) => n + 1)}>{t("companyStatus.retry")}</button>}
          </div>
        </>
      ) : offer && (
        <>
          <p className="mt-2 text-sm text-on-surface-variant break-words">{t("firstRun.body", { pipeline: offer.pipeline, workspace: offer.workspace })}</p>
          {offer.unsaid.length > 0 && (
            <div data-testid="first-run-warning" className="mt-3 px-4 py-3 rounded-xl text-sm text-on-surface" style={{ border: "1px solid var(--bv-status-running)" }}>
              <p className="break-words">{t("firstRun.noInstruction", { names: new Intl.ListFormat(locale).format(offer.unsaid) })}</p>
              <Link href={`/companies/${offer.companyId}`} className="inline-flex items-center min-h-11 underline">{t("firstRun.writeInstruction")}</Link>
            </div>
          )}
          {error && <p role="alert" className="text-sm text-error mt-3">{error}</p>}
          <button type="button" className="bv-btn bv-btn-primary min-h-11 mt-4" disabled={starting} onClick={() => void start()}>
            {t(starting ? "firstRun.starting" : "firstRun.start")}
          </button>
        </>
      )}
      {costConsent.dialog}
    </section>
  );
}
