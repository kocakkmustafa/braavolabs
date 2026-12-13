"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { mfaApi, mfaFailure, toFactor, type SessionBundle } from "../../lib/mfa";

/**
 * Second step of a sign-in: a 6-digit authenticator code or a one-time recovery code.
 * The parent owns the session; this form only reports the verified bundle or asks to start over.
 */
export default function MfaChallenge({ mfaToken, onVerified, onRestart }: {
  mfaToken: string;
  onVerified: (bundle: SessionBundle) => void;
  onRestart: () => void;
}) {
  const t = useTranslations("mfa");
  const inputId = useId();
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const alive = useRef(true);
  const [mode, setMode] = useState<"code" | "recovery">("code");
  const [value, setValue] = useState("");
  const [failure, setFailure] = useState<"expired" | "locked" | "invalid" | "unavailable" | "generic" | "format" | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    alive.current = true;
    input.current?.focus();
    return () => { alive.current = false; };
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const factor = toFactor(value, mode);
    if (!factor) { setFailure("format"); input.current?.focus(); return; }
    setFailure(null);
    setBusy(true);
    try {
      const bundle = await mfaApi.verify(mfaToken, factor);
      if (alive.current) onVerified(bundle);
    } catch (err) {
      if (!alive.current) return;
      setFailure(mfaFailure(err));
      setBusy(false);
      input.current?.focus();
    }
  }

  const needsRestart = failure === "expired";
  return (
    <form onSubmit={submit} noValidate data-testid="mfa-challenge" className="flex flex-col gap-4" aria-labelledby={`${inputId}-title`}>
      <div>
        <h2 id={`${inputId}-title`} className="bv-title font-headline font-bold" style={{ fontSize: 18 }}>{t("challengeTitle")}</h2>
        <p className="bv-caption" style={{ marginTop: 6 }}>{mode === "code" ? t("challengeBodyCode") : t("challengeBodyRecovery")}</p>
      </div>
      {failure && (
        <div role="alert" id={errorId} data-testid="mfa-error" className="px-4 py-3 rounded-xl text-sm"
          style={{ background: "rgba(255,77,77,.08)", border: "1px solid rgba(255,77,77,.3)", color: "var(--bv-status-failed)" }}>
          {t(`errors.${failure}`)}
        </div>
      )}
      <div>
        <label htmlFor={inputId} className="bv-micro text-outline mb-1.5 block">
          {mode === "code" ? t("codeLabel") : t("recoveryLabel")}
        </label>
        <input
          ref={input}
          id={inputId}
          name={mode === "code" ? "mfa-code" : "mfa-recovery-code"}
          type="text"
          inputMode={mode === "code" ? "numeric" : "text"}
          autoComplete="one-time-code"
          autoCapitalize="characters"
          spellCheck={false}
          maxLength={mode === "code" ? 7 : 14}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          aria-invalid={failure === "format" || failure === "invalid" ? true : undefined}
          aria-describedby={failure ? errorId : undefined}
          disabled={needsRestart}
          className="w-full px-3.5 py-2.5 rounded-xl text-sm outline-none bg-surface-container border border-outline-variant/30 text-on-surface focus:border-primary/50 transition-colors"
          placeholder={mode === "code" ? "123456" : "ABCDE-FGHIJ"}
        />
      </div>
      {needsRestart ? (
        <button type="button" onClick={onRestart} className="bv-btn bv-btn-primary w-full" data-testid="mfa-restart">
          {t("restart")}
        </button>
      ) : (
        <button type="submit" disabled={busy} className="bv-btn bv-btn-primary w-full" data-testid="mfa-submit">
          {busy ? t("verifying") : t("verify")}
        </button>
      )}
      <div className="flex flex-wrap justify-between gap-2">
        <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" data-testid="mfa-toggle"
          onClick={() => { setMode(mode === "code" ? "recovery" : "code"); setValue(""); setFailure(null); }}>
          {mode === "code" ? t("useRecovery") : t("useCode")}
        </button>
        {!needsRestart && (
          <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={onRestart}>{t("back")}</button>
        )}
      </div>
    </form>
  );
}
