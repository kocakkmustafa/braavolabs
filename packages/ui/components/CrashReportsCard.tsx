"use client";
import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";
import { api, ApiRequestError } from "../lib/api";
import { allowCrashReports, stopCrashReports } from "../lib/crash-reports";
import { captureAuthSession, isAuthSessionCurrent } from "../lib/store";

export type CrashReportsProblem = "unread" | "failed" | null;

export function CrashReportsPanel({ granted, busy, problem, t, onChange }: {
  /** Null while it is not known. */
  granted: boolean | null; busy: boolean; problem: CrashReportsProblem; t: (key: string) => string; onChange: (granted: boolean) => void;
}) {
  const id = useId();
  const on = granted === true;
  const locked = busy || granted === null;
  return (
    <section aria-labelledby={`${id}-title`} className="mt-6 pt-4 border-t border-outline-variant/15" data-testid="crash-reports">
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0">
          <h3 id={`${id}-title`} className="text-sm font-medium text-on-surface">{t("title")}</h3>
          <p id={`${id}-note`} className="bv-caption mt-0.5">{t("note")}</p>
        </div>
        {/* aria-disabled, not disabled: the focus stays on the switch while it is saved. */}
        <button
          type="button" role="switch" aria-checked={on} aria-disabled={locked} aria-busy={busy}
          aria-labelledby={`${id}-title`} aria-describedby={`${id}-note`}
          onClick={() => { if (!locked) onChange(!on); }}
          className={`bv-switch relative h-6 w-11 flex-shrink-0 rounded-full border transition-colors aria-disabled:opacity-60 ${on ? "bg-primary border-primary" : "bg-surface-container-highest border-outline"}`}
        >
          <span aria-hidden="true" className={`absolute top-1/2 h-4 w-4 -translate-y-1/2 rounded-full transition-[inset-inline-start] ${on ? "bg-on-primary" : "bg-on-surface-variant"}`}
            style={{ insetInlineStart: on ? 23 : 3 }} />
        </button>
      </div>
      <p role="alert" className="text-sm text-error mt-2 empty:hidden">{problem && t(problem)}</p>
    </section>
  );
}

/** The yes of the account for crash reports. It holds for all its devices and for the server. */
export default function CrashReportsCard({ token }: { token: string }) {
  const t = useTranslations("app.crashReports");
  const [offered, setOffered] = useState(true);
  const [granted, setGranted] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<CrashReportsProblem>(null);
  useEffect(() => {
    let current = true;
    api.crashReports(token).then(
      (answer) => { if (current) { setGranted(answer.granted === true); setProblem(null); } },
      (error) => {
        if (!current) return;
        if (error instanceof ApiRequestError && error.status === 404) setOffered(false); // a server that does not know it
        else setProblem("unread");
      });
    return () => { current = false; };
  }, [token]);
  if (!offered) return null;

  async function change(next: boolean) {
    const session = captureAuthSession();
    // Off here before the server has answered, and off here even if it does not.
    if (!next) stopCrashReports();
    setBusy(true);
    setProblem(null);
    try {
      const saved = (await api.setCrashReports(token, next)).granted === true;
      if (!isAuthSessionCurrent(session)) return;
      setGranted(saved);
      if (saved !== next) setProblem("failed");
      else if (saved) void allowCrashReports(session);
    } catch {
      setProblem("failed");
    } finally {
      setBusy(false);
    }
  }
  return <CrashReportsPanel granted={granted} busy={busy} problem={problem} t={t} onChange={(next) => void change(next)} />;
}
