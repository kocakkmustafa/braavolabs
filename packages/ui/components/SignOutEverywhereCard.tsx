"use client";
/**
 * GUV-02: end every session of the account, this one too (docs/sign-in-security.md).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { api } from "../lib/api";

export type SignOutStep = "idle" | "asking" | "busy" | "failed";

export function SignOutEverywherePanel({ step, t, onAsk, onCancel, onConfirm }: {
  step: SignOutStep; t: (key: string) => string; onAsk: () => void; onCancel: () => void; onConfirm: () => void;
}) {
  const id = useId();
  const question = useRef<HTMLParagraphElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const asked = useRef(false);
  const open = step !== "idle";
  useEffect(() => {
    // The pressed button goes away, so the focus moves to what replaced it, and back.
    if (open) question.current?.focus();
    else if (asked.current) opener.current?.focus();
    asked.current = open;
  }, [open]);
  return (
    <section aria-labelledby={`${id}-title`} className="py-3.5 border-b border-error/10" data-testid="sign-out-everywhere">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-56">
          <h3 id={`${id}-title`} className="text-sm font-medium text-on-surface">{t("title")}</h3>
          <p className="bv-caption mt-0.5">{t("note")}</p>
        </div>
        {!open && <button ref={opener} type="button" className="bv-btn bv-btn-ghost min-h-11" onClick={onAsk}>{t("button")}</button>}
      </div>
      {open && (
        <div className="mt-3">
          <p ref={question} tabIndex={-1} className="text-sm text-on-surface outline-none">{t("question")}</p>
          <div className="flex flex-wrap gap-3 mt-3">
            <button type="button" className="bv-btn bv-btn-danger min-h-11" aria-disabled={step === "busy"}
              onClick={() => { if (step !== "busy") onConfirm(); }}>{t(step === "busy" ? "busy" : "confirm")}</button>
            <button type="button" className="bv-btn bv-btn-ghost min-h-11" aria-disabled={step === "busy"}
              onClick={() => { if (step !== "busy") onCancel(); }}>{t("cancel")}</button>
          </div>
        </div>
      )}
      <p role="alert" className="text-sm text-error mt-2 empty:hidden">{step === "failed" ? t("failed") : ""}</p>
    </section>
  );
}

/** `children`: what stands here while the server does not offer it. */
export default function SignOutEverywhereCard({ token, onSignedOut, children }: { token: string; onSignedOut: () => void; children?: ReactNode }) {
  const t = useTranslations("app.signOutEverywhere");
  const [offered, setOffered] = useState(false);
  const [step, setStep] = useState<SignOutStep>("idle");
  useEffect(() => {
    let current = true;
    // Off, or a server that does not know it: 404, and the card stays away.
    api.signInSecurity(token).then((s) => { if (current) setOffered(s.signOutEverywhere === true); }, () => undefined);
    return () => { current = false; };
  }, [token]);
  if (!offered) return <>{children}</>;
  async function confirm() {
    setStep("busy");
    try {
      await api.signOutEverywhere(token);
    } catch {
      setStep("failed");
      return;
    }
    onSignedOut();
  }
  return <SignOutEverywherePanel step={step} t={t} onAsk={() => setStep("asking")} onCancel={() => setStep("idle")} onConfirm={() => void confirm()} />;
}
