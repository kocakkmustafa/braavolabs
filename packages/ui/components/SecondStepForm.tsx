"use client";
/** GUV-01: the code after the first proof of a sign-in, on the sign-in page and after a provider or the company. */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useTranslations } from "next-intl";
import { ApiRequestError } from "../lib/api";
import { closedAccountPass } from "../lib/closed-account";
import { secondStepApi, secondStepErrorKey, type SignedIn } from "../lib/second-step";

const INPUT = "w-full min-h-11 px-3.5 py-2.5 rounded-xl text-base outline-none bg-surface-container border border-outline-variant/30 text-on-surface focus:border-primary/50 transition-colors";

/** One field for the code of the app or for a recovery code. The parent gives it a new `key` when it is asked again. */
export function CodeField({ recovery, value, onChange, onSwitch, error, label, disabled }: {
  recovery: boolean; value: string; onChange: (value: string) => void; onSwitch?: () => void;
  error: string | null; label?: string; disabled?: boolean;
}) {
  const t = useTranslations("auth.secondStep");
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), [recovery]);
  // The same text after a second wrong code would not be read out again: the field takes the focus back.
  useEffect(() => { if (error) input.current?.focus(); }, [error]);
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium text-on-surface mb-1.5 block">{label ?? t(recovery ? "recoveryLabel" : "codeLabel")}</label>
      <input ref={input} id={id} type="text" dir="ltr" name={recovery ? "recovery-code" : "code"} className={INPUT} value={value} disabled={disabled}
        inputMode={recovery ? "text" : "numeric"} autoComplete={recovery ? "off" : "one-time-code"} autoCapitalize="none" spellCheck={false}
        maxLength={recovery ? 40 : 9} aria-invalid={error ? true : undefined} aria-describedby={`${id}-error`}
        onChange={(e) => onChange(e.target.value)} />
      <p id={`${id}-error`} role="alert" className="text-sm text-error mt-2 empty:hidden">{error}</p>
      {onSwitch && (
        <button type="button" className="text-sm text-primary hover:underline min-h-11" onClick={onSwitch}>{t(recovery ? "useCode" : "useRecovery")}</button>
      )}
    </div>
  );
}

/** `handle` is no session. `onClosed`: the account is closed, which is told only after the step. */
export function SecondStepForm({ handle, onSignedIn, onClosed, onBack }: {
  handle: string; onSignedIn: (session: SignedIn) => void; onClosed: (pass: string) => void; onBack: () => void;
}) {
  const t = useTranslations("auth.secondStep");
  const id = useId();
  const [recovery, setRecovery] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const over = error === "expired";
  const back = useRef<HTMLButtonElement>(null);
  // The field and its button are gone: the only way on takes the focus.
  useEffect(() => { if (over) back.current?.focus(); }, [over]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy || over) return;
    if (!code.trim()) return setError("wrong");
    setBusy(true);
    setError(null);
    try {
      const session = await secondStepApi.pass(handle, code.trim());
      if (here.current) onSignedIn(session);
    } catch (err) {
      if (!here.current) return;
      const pass = closedAccountPass(err);
      if (pass) return onClosed(pass);
      setError(err instanceof ApiRequestError && err.status === 404 ? "expired" : secondStepErrorKey(err));
      setCode("");
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => void submit(e)} noValidate aria-labelledby={`${id}-title`} data-testid="second-step" className="flex flex-col gap-4">
      <div>
        <h1 id={`${id}-title`} className="bv-display" style={{ marginBottom: 8 }}>{t("title")}</h1>
        <p className="text-sm text-on-surface-variant">{t(recovery ? "recoveryHint" : "codeHint")}</p>
      </div>
      <CodeField recovery={recovery} value={code} onChange={setCode} error={error && t(error)} disabled={over}
        onSwitch={over ? undefined : () => { setRecovery(!recovery); setCode(""); setError(null); }} />
      {!over && <button type="submit" className="bv-btn bv-btn-primary justify-center min-h-11" aria-disabled={busy}>{t(busy ? "busy" : "submit")}</button>}
      <button ref={back} type="button" className="text-sm text-primary hover:underline min-h-11" onClick={onBack}>{t("back")}</button>
    </form>
  );
}
