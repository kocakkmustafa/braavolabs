"use client";
/**
 * EKP-10: the button with which an owner downloads the data of a company. The server says who may: while the switch is off, or
 * for anybody but the owner, it answers 403 or 404 and nothing is drawn.
 */
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "@/lib/api";
import { exportCompanyData } from "@/lib/company-data-export";
import { captureAuthSession, isAuthSessionCurrent, useAppStore } from "@/lib/store";

export type CompanyExportState = { step: "idle" | "done" | "noTeam" | "failed" } | { step: "busy"; page: number };

export function CompanyDataPanel({ state, t, onExport }: {
  state: CompanyExportState; t: (key: string, values?: Record<string, number>) => string; onExport: () => void;
}) {
  const id = useId();
  const busy = state.step === "busy";
  return (
    <section aria-labelledby={`${id}-title`} className="bv-glass bv-panel mb-6" data-testid="company-data-export">
      <h2 id={`${id}-title`} className="bv-title">{t("dataTitle")}</h2>
      <p id={`${id}-help`} className="bv-caption">{t("dataHelp")}</p>
      {/* Stays focusable while it works; the caller ignores a second press. */}
      <button type="button" className="bv-btn bv-btn-ghost min-h-11 w-fit" aria-disabled={busy} aria-busy={busy}
        aria-describedby={`${id}-help ${id}-status`} onClick={onExport}>{t("dataButton")}</button>
      <p id={`${id}-status`} role="status" aria-atomic="true" className="bv-caption">
        {state.step === "busy" ? t("dataBusy", { page: state.page }) : state.step === "done" ? t("dataDone") : state.step === "noTeam" ? t("dataNoTeam") : ""}
      </p>
      <p role="alert" className="text-sm text-error empty:hidden">{state.step === "failed" ? t("dataFailed") : ""}</p>
    </section>
  );
}

function download(filename: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const link = document.createElement("a");
  try {
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    URL.revokeObjectURL(url);
  }
}

export default function CompanyDataExport({ companyId }: { companyId: string }) {
  const t = useTranslations("app.exportBundle");
  const [offered, setOffered] = useState(false);
  const [state, setState] = useState<CompanyExportState>({ step: "idle" });
  const running = useRef<AbortController | null>(null);
  // Bound to the sign-in, not to its token: the token is renewed while an export runs, and the export goes on with the new one.
  const signIn = useAppStore(s => s.sessionRevision);
  useEffect(() => {
    let current = true;
    setOffered(false);
    setState({ step: "idle" });
    api.companyDataAvailable(captureAuthSession().token ?? "", companyId).then(answer => { if (current) setOffered(answer.available === true); }, () => undefined);
    return () => { current = false; running.current?.abort(); running.current = null; };
  }, [signIn, companyId]);
  if (!offered) return null;

  async function start() {
    if (running.current) return;
    const abort = running.current = new AbortController();
    const session = captureAuthSession();
    const current = () => running.current === abort && isAuthSessionCurrent(session);
    try {
      const step = await exportCompanyData({
        companyId, current, save: download,
        fetchPage: cursor => api.companyData(captureAuthSession().token ?? "", companyId, cursor, abort.signal),
        onPage: page => setState({ step: "busy", page }),
      });
      if (step !== "left" && current()) setState({ step });
    } catch {
      if (current()) setState({ step: "failed" });
    } finally {
      if (running.current === abort) running.current = null;
    }
  }
  return <CompanyDataPanel state={state} t={t} onExport={() => void start()} />;
}
