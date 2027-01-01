"use client";
/**
 * The connected tools of this workspace and what each may cost. An administrator marks one that never costs money as free.
 * Renders nothing while the server has the feature off, for everybody else, and while nothing is connected.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { formatCurrency } from "../i18n/locales";
import { api } from "../lib/api";
import { connectorCostErrorKey, connectorCostHidden, type ConnectorCost, type ConnectorCostView } from "../lib/connector-cost";
import { useLocalizedFailure } from "../lib/localized-error";

export interface ConnectorCostPanelProps {
  view: ConnectorCostView;
  t: (key: string, values?: Record<string, string>) => string;
  locale: string;
  busy: boolean;
  /** The connector whose mark waits for a second press. */
  confirming: string | null;
  notice: { kind: "status" | "alert"; text: string } | null;
  onConfirm: (id: string | null) => void;
  onMark: (connector: ConnectorCost, markedFree: boolean) => void;
}

export function ConnectorCostPanel({ view, t, locale, busy, confirming, notice, onConfirm, onMark }: ConnectorCostPanelProps) {
  const id = useId();
  return (
    <section className="bv-glass rounded-2xl p-6 mt-6" aria-labelledby={`${id}-title`} data-testid="connector-cost-card">
      <h2 id={`${id}-title`} className="bv-title font-headline font-bold uppercase" style={{ fontSize: 15, letterSpacing: "0.04em" }}>{t("title")}</h2>
      <p className="bv-caption mt-1">{t("subtitle")}</p>
      <p className="text-sm mt-3 text-on-surface">{t(view.asked ? "askedOn" : "askedOff")}</p>
      <p role="status" className="text-sm text-primary mt-3 empty:hidden">{notice?.kind === "status" && notice.text}</p>
      <p role="alert" className="text-sm text-error mt-3 empty:hidden">{notice?.kind === "alert" && notice.text}</p>
      <ul className="mt-4 space-y-2">
        {view.connectors.map(c => {
          const name = c.profile === "default" ? c.name : `${c.name} / ${c.profile}`;
          const sure = confirming === c.id;
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-surface-container" data-state={c.state}>
              <div className="min-w-0 flex-1 basis-56">
                <bdi className="block text-sm font-semibold text-on-surface break-words">{name}</bdi>
                <span className="bv-caption">{t(c.state, c.limitUsd === null ? undefined : { limit: formatCurrency(c.limitUsd, "USD", locale) })}</span>
                {c.closed && <span className="block text-sm text-error">{t("closed")}</span>}
                {sure && <span id={`${id}-${c.id}`} className="block text-sm mt-2 text-on-surface">{t("sure")}</span>}
              </div>
              {(c.state === "free" || c.state === "unmarked") && (
                <div className="flex flex-wrap gap-2">
                  {/* aria-disabled, not disabled: the focus stays on the button while it is saved. */}
                  <button type="button" aria-disabled={busy} className={`bv-btn min-h-11 aria-disabled:opacity-60 ${sure ? "bv-btn-primary" : ""}`}
                    aria-describedby={sure ? `${id}-${c.id}` : undefined}
                    aria-label={t(c.state === "free" ? "unmarkNamed" : sure ? "confirmNamed" : "markNamed", { name })}
                    onClick={() => { if (!busy) c.state === "free" ? onMark(c, false) : sure ? onMark(c, true) : onConfirm(c.id); }}>
                    {t(c.state === "free" ? "unmark" : sure ? "confirm" : "mark")}
                  </button>
                  {sure && <button type="button" className="bv-btn min-h-11" onClick={e => { (e.currentTarget.previousElementSibling as HTMLElement | null)?.focus(); onConfirm(null); }}>{t("cancel")}</button>}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export default function ConnectorCostCard({ token }: { token: string }) {
  const t = useTranslations("app.connectorCost");
  const locale = useLocale();
  const describeFailure = useLocalizedFailure();
  const [view, setView] = useState<ConnectorCostView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<ConnectorCostPanelProps["notice"]>(null);
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    try {
      const next = await api.connectorCost(token);
      if (mine === seq.current) setView(next);
    } catch (e) {
      if (mine !== seq.current) return;
      setView(null);
      setFailed(!connectorCostHidden(e));
    }
  }, [token]);
  // A change can rotate the access token; the reload after it must use the newest one.
  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);

  async function mark(connector: ConnectorCost, markedFree: boolean) {
    setBusy(true);
    setNotice(null);
    setConfirming(null);
    try {
      await api.markConnectorFree(token, connector.id, { markedFree, accountRevision: connector.accountRevision });
      setNotice({ kind: "status", text: t(markedFree ? "marked" : "markGone", { name: connector.name }) });
    } catch (e) {
      const key = connectorCostErrorKey(e);
      setNotice({ kind: "alert", text: key ? t(key) : describeFailure(e) });
    }
    await latestLoad.current();
    setBusy(false);
  }

  if (failed) {
    return (
      <section className="bv-glass rounded-2xl p-6 mt-6">
        <p role="alert" className="text-sm text-error">{t("loadFailed")}</p>
        <button type="button" className="bv-btn min-h-11 mt-3" onClick={() => void load()}>{t("retry")}</button>
      </section>
    );
  }
  if (!view || view.connectors.length === 0) return null;
  return <ConnectorCostPanel view={view} t={t} locale={locale} busy={busy} confirming={confirming} notice={notice} onConfirm={setConfirming} onMark={(c, free) => void mark(c, free)} />;
}
