"use client";
import { useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { bidiIsolate } from "../i18n/locales";
import { api } from "../lib/api";
import { SUPPORT_EMAIL } from "../lib/contact";
import { useLocalizedFailure } from "../lib/localized-error";

/**
 * The button that had the focus is gone: read on from the new heading. Someone who is already in another field stays there.
 * Stable, so it runs once and not on every draw.
 */
const takeFocus = (node: HTMLElement | null) => {
  const now = document.activeElement;
  if (!now || now === document.body) node?.focus();
};

/**
 * Says that the account's address is not verified and sends the link again.
 * The parent shows it only when the profile was read and `emailVerifiedAt` is null.
 * `mailDown`: when the profile was read, account mail could not be sent. A mail that left since then ends that note.
 */
export default function EmailNotVerified({ token, email, mailDown = false }: { token: string; email: string; mailDown?: boolean }) {
  const t = useTranslations("app.verifyEmail");
  const tSettings = useTranslations("app.settings");
  const tMail = useTranslations("auth.forgot");
  const locale = useLocale();
  const describeFailure = useLocalizedFailure();
  const busy = useRef(false);
  const [state, setState] = useState<"idle" | "sending" | "sent" | "verified">("idle");
  const [error, setError] = useState<string | null>(null);
  const address = bidiIsolate(email, locale);
  const support = bidiIsolate(SUPPORT_EMAIL, locale);

  async function sendAgain() {
    if (busy.current) return;
    busy.current = true;
    setError(null);
    setState("sending");
    try {
      // The link may have been opened in another tab since the profile was read: then nothing was sent.
      const { alreadyVerified } = await api.resendVerifyEmail(token);
      setState(alreadyVerified ? "verified" : "sent");
    } catch (err) {
      setError(describeFailure(err, t("failed", { support })));
      setState("idle");
    } finally {
      busy.current = false;
    }
  }

  if (state === "verified") {
    return (
      <section aria-label={t("verifiedTitle")} className="mb-6 rounded-2xl border border-emerald-500/30 bg-emerald-500/10 p-5 text-sm">
        <div className="flex items-start gap-3">
          <span className="material-symbols-outlined text-emerald-600" aria-hidden>mark_email_read</span>
          <div className="flex-1 min-w-0 break-words">
            <p ref={takeFocus} tabIndex={-1} className="font-semibold text-on-surface">{t("verifiedTitle")}</p>
            <p role="status" className="mt-1 text-on-surface-variant">{`${address}: ${tSettings("verifiedBadge")}`}</p>
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-label={t("title")} className="mb-6 rounded-2xl border border-amber-500/30 bg-amber-500/10 p-5 text-sm">
      <div className="flex items-start gap-3">
        <span className="material-symbols-outlined text-amber-600" aria-hidden>mark_email_unread</span>
        <div className="flex-1 min-w-0 break-words">
          <p className="font-semibold text-on-surface">{t("title")}</p>
          <p className="mt-1 text-on-surface-variant">{t("body", { email: address })}</p>
          {mailDown && state !== "sent" && !error && (
            <div className="mt-2 text-on-surface">
              <p className="font-semibold">{tMail("downTitle")}</p>
              <p>{tMail("down", { email: support })}</p>
            </div>
          )}
          {/* Keeps the keyboard focus while sending; `busy` stops a second request. */}
          <button
            type="button"
            onClick={sendAgain}
            aria-disabled={state === "sending"}
            className="mt-3 min-h-11 rounded-full border border-on-surface/40 px-4 py-1.5 text-xs font-semibold text-on-surface transition hover:bg-amber-500/15 aria-disabled:opacity-50"
          >
            {t(state === "sending" ? "sending" : "send")}
          </button>
          <p role="status" className="mt-2 text-on-surface-variant empty:mt-0">
            {state === "sent" ? t("sent", { email: address }) : ""}
          </p>
          {state === "sent" && <p className="mt-1 text-on-surface-variant">{tMail("noMail", { email: support })}</p>}
          {error && <p role="alert" className="mt-2 text-on-surface">{error}</p>}
        </div>
      </div>
    </section>
  );
}
