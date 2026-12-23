"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { ApiRequestError } from "../lib/api";
import { APPLE_ACCESS_REMOVAL_URL, deleteClosedAccount, downloadClosedAccountData } from "../lib/closed-account";

type Step = "idle" | "downloading" | "downloaded" | "confirm" | "deleting" | "deleted" | "failed" | "expired";

/**
 * Why the account is closed, and the two things that stay open: download the data, delete the account.
 * Without a pass (an open session was ended) it only asks the person to sign in again.
 */
export function ClosedAccountPanel({ pass, onBack }: { pass: string | null; onBack: () => void }) {
  const t = useTranslations("auth.closed");
  const [step, setStep] = useState<Step>("idle");
  const [apple, setApple] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const busy = step === "downloading" || step === "deleting";
  const over = !pass || step === "deleted" || step === "expired";

  useEffect(() => heading.current?.focus(), []);

  async function run(during: Step, work: (pass: string) => Promise<void>, after: Step) {
    if (!pass || busy) return;
    setStep(during);
    try {
      await work(pass);
      setStep(after);
    } catch (error) {
      setStep(error instanceof ApiRequestError && error.status === 401 ? "expired" : "failed");
    }
  }

  const status = step === "idle" || step === "confirm" ? null : t(step);

  return (
    <section aria-labelledby="closed-account-title" data-testid="closed-account">
      <h1 id="closed-account-title" ref={heading} tabIndex={-1} className="bv-display outline-none" style={{ marginBottom: 12 }}>
        {t("title")}
      </h1>
      {step !== "deleted" && <p className="text-sm text-on-surface mb-5" style={{ lineHeight: 1.6 }}>{t("body")}</p>}
      {!pass && <p className="text-sm text-on-surface-variant mb-5">{t("signInFirst")}</p>}

      {!over && step !== "confirm" && (
        <div className="flex flex-col gap-3">
          <button type="button" className="bv-btn bv-btn-primary justify-center min-h-11" aria-disabled={busy}
            onClick={() => void run("downloading", downloadClosedAccountData, "downloaded")}>
            {t("download")}
          </button>
          <button type="button" className="bv-btn bv-btn-danger justify-center min-h-11" aria-disabled={busy}
            onClick={() => { if (!busy) setStep("confirm"); }}>
            {t("delete")}
          </button>
        </div>
      )}
      {step === "confirm" && (
        <div role="group" aria-labelledby="closed-account-confirm">
          <p id="closed-account-confirm" className="text-sm text-on-surface mb-4">{t("deleteConfirm")}</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" autoFocus className="bv-btn bv-btn-ghost justify-center min-h-11" onClick={() => setStep("idle")}>{t("cancel")}</button>
            <button type="button" className="bv-btn bv-btn-danger justify-center min-h-11"
              onClick={() => void run("deleting", async (p) => setApple(await deleteClosedAccount(p)), "deleted")}>{t("deleteYes")}</button>
          </div>
        </div>
      )}

      <p role="status" aria-atomic="true" className="text-sm text-on-surface-variant mt-4 min-h-5">{status}{step === "deleted" && apple ? ` ${t("apple")}` : ""}</p>
      {step === "deleted" && apple && (
        <a href={APPLE_ACCESS_REMOVAL_URL} target="_blank" rel="noopener noreferrer" className="text-sm text-primary hover:underline mt-3 inline-block min-h-11">{t("appleLink")}</a>
      )}
      {!busy && (
        <button type="button" className="text-sm text-primary hover:underline mt-3 min-h-11" onClick={onBack}>{t("back")}</button>
      )}
    </section>
  );
}
