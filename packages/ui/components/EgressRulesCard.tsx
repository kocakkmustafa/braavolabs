"use client";
/**
 * ONY-09: the addresses this workspace may contact, as its owner approved them.
 * Lists approvals, shows what is configured without one, approves and removes.
 * Renders nothing while the server has the feature off or the role cannot see it.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "../lib/api";
import { EGRESS_PURPOSES, egressErrorKey, egressHidden, type EgressApproval, type EgressPurpose, type EgressRulesView } from "../lib/egress-rules";
import { useLocalizedFailure } from "../lib/localized-error";

const FIELD = "w-full min-w-0 min-h-11 px-3.5 py-2.5 rounded-xl text-sm bg-surface-container border border-outline-variant/30 text-on-surface";

export interface EgressPanelProps {
  view: EgressRulesView;
  t: (key: string, values?: Record<string, string>) => string;
  busy: boolean;
  /** Rule waiting for a second press before it is removed. */
  confirming: string | null;
  notice: { kind: "status" | "alert"; text: string } | null;
  purpose: EgressPurpose;
  url: string;
  onPurpose: (p: EgressPurpose) => void;
  onUrl: (u: string) => void;
  onApprove: (a: EgressApproval) => void;
  onRemove: (id: string) => void;
}

export function EgressRulesPanel(p: EgressPanelProps) {
  const { view, t, busy } = p;
  const id = useId();
  return (
    <section className="bv-glass rounded-2xl p-6 mt-6" aria-labelledby={`${id}-title`} data-testid="egress-rules-card">
      <h2 id={`${id}-title`} tabIndex={-1} className="bv-title font-headline font-bold uppercase" style={{ fontSize: 15, letterSpacing: "0.04em" }}>{t("title")}</h2>
      <p className="bv-caption mt-1">{t("subtitle")}</p>
      <p className="text-sm mt-3 text-on-surface" data-testid="egress-state">{t(view.enforced ? "enforcedOn" : "enforcedOff")}</p>
      {p.notice && <p role={p.notice.kind} className={`text-sm mt-3 ${p.notice.kind === "alert" ? "text-error" : "text-primary"}`}>{p.notice.text}</p>}

      {view.pending.length > 0 && (
        <div className="mt-5" data-testid="egress-pending">
          <h3 className="text-sm font-semibold text-on-surface">{t("pendingTitle")}</h3>
          <p className="bv-caption mt-1">{t("pendingHelp")}</p>
          <ul className="mt-2 space-y-2">
            {view.pending.map(d => (
              <li key={`${d.purpose} ${d.url} ${d.methods.join()}`} className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-surface-container">
                <div className="min-w-0 flex-1 basis-56">
                  <span className="bv-caption">{t(`purpose_${d.purpose}`)} · {d.source}</span>
                  <code dir="ltr" className="block text-sm text-on-surface break-all">{d.url}</code>
                  {!d.approvable && <span className="bv-caption text-error">{t("notApprovable")}</span>}
                </div>
                {view.canApprove && d.approvable && (
                  <button type="button" disabled={busy} className="bv-btn bv-btn-primary min-h-11" aria-label={t("approveNamed", { url: d.url })}
                    onClick={() => p.onApprove({ purpose: d.purpose, url: d.url, methods: d.methods })}>{t("approve")}</button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-5">
        <h3 className="text-sm font-semibold text-on-surface">{t("approvedTitle")}</h3>
        {view.rules.length === 0 ? <p className="bv-caption mt-1">{t("approvedEmpty")}</p> : (
          <ul className="mt-2 space-y-2">
            {view.rules.map(r => {
              const url = `${r.origin}${r.pathPrefix}`;
              const sure = p.confirming === r.id;
              return (
                <li key={r.id} className="flex flex-wrap items-center gap-3 p-3 rounded-xl bg-surface-container">
                  <div className="min-w-0 flex-1 basis-56">
                    <span className="bv-caption">{t(`purpose_${r.purpose}`)} · {r.methods.join(", ")}</span>
                    <code dir="ltr" className="block text-sm text-on-surface break-all">{url}</code>
                  </div>
                  <button type="button" disabled={busy} className="bv-btn min-h-11" aria-label={t(sure ? "removeConfirmNamed" : "removeNamed", { url })}
                    onClick={() => p.onRemove(r.id)}>{t(sure ? "removeConfirm" : "remove")}</button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {view.canApprove ? (
        <form className="mt-5 grid gap-3" onSubmit={e => { e.preventDefault(); if (p.url.trim()) p.onApprove({ purpose: p.purpose, url: p.url.trim() }); }}>
          <h3 className="text-sm font-semibold text-on-surface">{t("addTitle")}</h3>
          <label htmlFor={`${id}-purpose`} className="grid gap-1 text-sm text-on-surface-variant">{t("purposeLabel")}
            <select id={`${id}-purpose`} className={FIELD} value={p.purpose} onChange={e => p.onPurpose(e.target.value as EgressPurpose)}>
              {EGRESS_PURPOSES.map(x => <option key={x} value={x}>{t(`purpose_${x}`)}</option>)}
            </select>
          </label>
          <label htmlFor={`${id}-url`} className="grid gap-1 text-sm text-on-surface-variant">{t("addressLabel")}
            <input id={`${id}-url`} dir="ltr" type="url" inputMode="url" autoComplete="off" maxLength={2048} required placeholder="https://api.example.com/v1"
              aria-describedby={`${id}-help`} className={FIELD} value={p.url} onChange={e => p.onUrl(e.target.value)} />
          </label>
          <p id={`${id}-help`} className="bv-caption">{t("addressHelp")}</p>
          <div><button type="submit" disabled={busy || !p.url.trim()} className="bv-btn bv-btn-primary min-h-11">{t("approve")}</button></div>
        </form>
      ) : <p className="bv-caption mt-5" data-testid="egress-owner-only">{t("ownerOnly")}</p>}
    </section>
  );
}

export default function EgressRulesCard({ token }: { token: string }) {
  const copy = useTranslations("app.egress");
  const describeFailure = useLocalizedFailure();
  const [view, setView] = useState<EgressRulesView | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<EgressPanelProps["notice"]>(null);
  const [purpose, setPurpose] = useState<EgressPurpose>("llm");
  const [url, setUrl] = useState("");
  const seq = useRef(0);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setFailed(false);
    try {
      const next = await api.egressRules(token);
      if (mine === seq.current) setView(next);
    } catch (e) {
      if (mine !== seq.current) return;
      setView(null);
      setFailed(!egressHidden(e));
    }
  }, [token]);
  // A change can rotate the access token; the reload after it must use the newest one.
  const latestLoad = useRef(load);
  latestLoad.current = load;
  useEffect(() => {
    void load();
    return () => { seq.current++; };
  }, [load]);

  async function change(run: () => Promise<unknown>, done: string, after?: () => void) {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    setConfirming(null);
    try {
      await run();
      after?.();
      setNotice({ kind: "status", text: copy(done) });
    } catch (e) {
      const key = egressErrorKey(e);
      setNotice({ kind: "alert", text: key ? copy(key) : describeFailure(e) });
    }
    await latestLoad.current();
    setBusy(false);
  }

  if (failed) {
    return (
      <div className="bv-glass rounded-2xl p-6 mt-6">
        <p role="alert" className="text-sm text-error">{copy("loadFailed")}</p>
        <button type="button" className="bv-btn min-h-11 mt-3" onClick={() => void load()}>{copy("retry")}</button>
      </div>
    );
  }
  if (!view) return null;
  return (
    <EgressRulesPanel view={view} t={copy} busy={busy} confirming={confirming} notice={notice} purpose={purpose} url={url}
      onPurpose={setPurpose} onUrl={setUrl}
      onApprove={a => void change(() => api.approveEgressRule(token, a), "approved", () => { if (!a.methods) setUrl(""); })}
      onRemove={id => { if (confirming !== id) setConfirming(id); else void change(() => api.removeEgressRule(token, id), "removed"); }} />
  );
}
