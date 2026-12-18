"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { useAppStore } from "../../lib/store";
import { mfaApi, mfaFailure, recoveryCodesText, toFactor, type MfaStatus } from "../../lib/mfa";
import { ApiRequestError } from "../../lib/api";

type View = "idle" | "enroll" | "codes" | "disable" | "regenerate";

const INPUT_CLASS = "w-full px-3.5 py-2.5 rounded-xl text-sm outline-none bg-surface-container border border-outline-variant/30 text-on-surface focus:border-primary/50 transition-colors";

/** Settings → Security: second-factor status, set-up, recovery codes, turn-off. */
export default function MfaSettings() {
  const t = useTranslations("mfa");
  const token = useAppStore((s) => s.token);
  const alive = useRef(true);
  const [status, setStatus] = useState<MfaStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [view, setView] = useState<View>("idle");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [password, setPassword] = useState("");
  const [enroll, setEnroll] = useState<{ secret: string; otpauthUrl: string } | null>(null);
  const [code, setCode] = useState("");
  const [recoveryMode, setRecoveryMode] = useState(false);
  const [codes, setCodes] = useState<string[]>([]);
  const ids = { pw: useId(), code: useId(), err: useId() };

  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const next = await mfaApi.status(token);
      if (!alive.current) return;
      setStatus(next);
      setLoadFailed(false);
    } catch {
      if (alive.current) setLoadFailed(true);
    }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  function reset(next: View) {
    setView(next); setError(null); setCode(""); setPassword(""); setRecoveryMode(false);
    if (next !== "enroll") setEnroll(null);
    if (next !== "codes") setCodes([]);
  }

  function describe(err: unknown, fallbackKey: "enrollFailed" | "actionFailed") {
    if (err instanceof ApiRequestError && err.code === "EMAIL_NOT_VERIFIED") return t("errors.emailNotVerified");
    const kind = mfaFailure(err);
    if (kind === "locked" || kind === "unavailable") return t(`errors.${kind}`);
    if (kind === "invalid") return t(fallbackKey === "enrollFailed" ? "errors.passwordOrCode" : "errors.invalid");
    return t(`errors.${fallbackKey}`);
  }

  async function run(action: () => Promise<void>, fallbackKey: "enrollFailed" | "actionFailed") {
    if (busy || !token) return;
    setBusy(true); setError(null);
    try { await action(); } catch (err) { if (alive.current) setError(describe(err, fallbackKey)); }
    finally { if (alive.current) setBusy(false); }
  }

  const begin = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const issued = await mfaApi.enroll(token!, password || undefined);
    if (!alive.current) return;
    setEnroll(issued); setPassword(""); setView("enroll");
  }, "enrollFailed"); };

  const confirm = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const factor = toFactor(code, "code");
    if (!factor || !("code" in factor)) { setError(t("errors.format")); return; }
    const result = await mfaApi.confirm(token!, factor.code);
    if (!alive.current) return;
    setCodes(result.recoveryCodes); setEnroll(null); setCode(""); setView("codes");
    await load();
  }, "enrollFailed"); };

  const disable = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const factor = toFactor(code, recoveryMode ? "recovery" : "code");
    if (!factor) { setError(t("errors.format")); return; }
    await mfaApi.disable(token!, factor);
    if (!alive.current) return;
    reset("idle");
    await load();
  }, "actionFailed"); };

  const regenerate = (e: React.FormEvent) => { e.preventDefault(); void run(async () => {
    const factor = toFactor(code, "code");
    if (!factor || !("code" in factor)) { setError(t("errors.format")); return; }
    const result = await mfaApi.regenerate(token!, factor.code);
    if (!alive.current) return;
    setCodes(result.recoveryCodes); setCode(""); setView("codes");
    await load();
  }, "actionFailed"); };

  function download() {
    const url = URL.createObjectURL(new Blob([recoveryCodesText(codes)], { type: "text/plain" }));
    const link = document.createElement("a");
    link.href = url; link.download = "braavolabs-recovery-codes.txt";
    document.body.appendChild(link); link.click(); link.remove();
    URL.revokeObjectURL(url);
  }

  const errorBox = error && (
    <div role="alert" id={ids.err} data-testid="mfa-settings-error" className="px-4 py-3 rounded-xl text-sm"
      style={{ background: "rgba(255,77,77,.08)", border: "1px solid rgba(255,77,77,.3)", color: "var(--bv-status-failed)" }}>{error}</div>
  );
  const codeField = (label: string, mode: "code" | "recovery" = "code") => (
    <div>
      <label htmlFor={ids.code} className="bv-micro text-outline mb-1.5 block">{label}</label>
      <input id={ids.code} name="mfa-code" data-testid="mfa-settings-code" type="text" inputMode={mode === "code" ? "numeric" : "text"}
        autoComplete="one-time-code" spellCheck={false} maxLength={mode === "code" ? 7 : 14} value={code}
        onChange={(e) => setCode(e.target.value)} aria-describedby={error ? ids.err : undefined}
        aria-invalid={error ? true : undefined} className={INPUT_CLASS} placeholder={mode === "code" ? "123456" : "ABCDE-FGHIJ"} />
    </div>
  );

  if (loadFailed && !status) return <p role="alert" className="bv-caption" data-testid="mfa-load-failed">{t("loadFailed")}</p>;
  if (!status) return <p className="bv-caption" role="status">{t("loading")}</p>;

  return (
    <div className="flex flex-col gap-4" data-testid="mfa-settings">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-semibold text-sm">{t("settings.title")}</p>
          <p className="bv-caption" data-testid="mfa-status">
            {status.enabled ? t("settings.statusOn", { count: status.recoveryCodesRemaining }) : t("settings.statusOff")}
          </p>
        </div>
        <span className={`bv-pill ${status.enabled ? "bv-pill-cyan" : ""}`}>{status.enabled ? t("settings.badgeOn") : t("settings.badgeOff")}</span>
      </div>

      {view === "idle" && !status.enabled && (
        <form onSubmit={begin} className="flex flex-col gap-3" data-testid="mfa-begin">
          <p className="bv-caption">{t("settings.enableIntro")}</p>
          {errorBox}
          <div>
            <label htmlFor={ids.pw} className="bv-micro text-outline mb-1.5 block">{t("settings.passwordLabel")}</label>
            <input id={ids.pw} name="mfa-password" data-testid="mfa-password" type="password" autoComplete="current-password"
              value={password} onChange={(e) => setPassword(e.target.value)} className={INPUT_CLASS} />
            <p className="bv-caption" style={{ marginTop: 4 }}>{t("settings.passwordHint")}</p>
          </div>
          <button type="submit" disabled={busy} className="bv-btn bv-btn-primary bv-btn-sm self-start" data-testid="mfa-enable">{t("settings.enable")}</button>
        </form>
      )}

      {view === "enroll" && enroll && (
        <form onSubmit={confirm} className="flex flex-col gap-3" data-testid="mfa-enroll">
          <p className="bv-caption">{t("settings.scanIntro")}</p>
          <div>
            <p className="bv-micro text-outline mb-1.5">{t("settings.secretLabel")}</p>
            <code data-testid="mfa-secret" className="block px-3.5 py-2.5 rounded-xl text-sm bv-mono break-all bg-surface-container border border-outline-variant/30">{enroll.secret}</code>
            <a href={enroll.otpauthUrl} className="bv-caption" style={{ color: "var(--color-primary)" }}>{t("settings.openInApp")}</a>
          </div>
          {errorBox}
          {codeField(t("settings.confirmLabel"))}
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="bv-btn bv-btn-primary bv-btn-sm" data-testid="mfa-confirm">{t("settings.confirm")}</button>
            <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={() => reset("idle")}>{t("cancel")}</button>
          </div>
        </form>
      )}

      {view === "codes" && (
        <div className="flex flex-col gap-3" data-testid="mfa-codes-panel" role="region" aria-label={t("settings.codesTitle")}>
          <p className="font-semibold text-sm">{t("settings.codesTitle")}</p>
          <p className="bv-caption">{t("settings.codesIntro")}</p>
          <ul data-testid="mfa-recovery-codes" className="grid grid-cols-2 gap-2 bv-mono text-sm">
            {codes.map((c) => <li key={c} className="px-3 py-2 rounded-lg bg-surface-container">{c}</li>)}
          </ul>
          <p className="bv-caption">{t("settings.signedOutNote")}</p>
          <div className="flex gap-2">
            <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={download} data-testid="mfa-download">{t("settings.download")}</button>
            <button type="button" className="bv-btn bv-btn-primary bv-btn-sm" onClick={() => reset("idle")} data-testid="mfa-codes-done">{t("settings.savedThem")}</button>
          </div>
        </div>
      )}

      {view === "idle" && status.enabled && (
        <div className="flex flex-wrap gap-2">
          <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={() => reset("regenerate")} data-testid="mfa-regenerate">{t("settings.regenerate")}</button>
          <button type="button" className="bv-btn bv-btn-danger bv-btn-sm" onClick={() => reset("disable")} data-testid="mfa-disable">{t("settings.disable")}</button>
        </div>
      )}

      {view === "regenerate" && (
        <form onSubmit={regenerate} className="flex flex-col gap-3" data-testid="mfa-regenerate-form">
          <p className="bv-caption">{t("settings.regenerateIntro")}</p>
          {errorBox}
          {codeField(t("codeLabel"))}
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="bv-btn bv-btn-primary bv-btn-sm">{t("settings.regenerate")}</button>
            <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={() => reset("idle")}>{t("cancel")}</button>
          </div>
        </form>
      )}

      {view === "disable" && (
        <form onSubmit={disable} className="flex flex-col gap-3" data-testid="mfa-disable-form">
          <p className="bv-caption">{t("settings.disableIntro")}</p>
          {errorBox}
          {codeField(recoveryMode ? t("recoveryLabel") : t("codeLabel"), recoveryMode ? "recovery" : "code")}
          <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm self-start"
            onClick={() => { setRecoveryMode(!recoveryMode); setCode(""); setError(null); }}>
            {recoveryMode ? t("useCode") : t("useRecovery")}
          </button>
          <div className="flex gap-2">
            <button type="submit" disabled={busy} className="bv-btn bv-btn-danger bv-btn-sm" data-testid="mfa-disable-confirm">{t("settings.disable")}</button>
            <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={() => reset("idle")}>{t("cancel")}</button>
          </div>
        </form>
      )}
    </div>
  );
}
