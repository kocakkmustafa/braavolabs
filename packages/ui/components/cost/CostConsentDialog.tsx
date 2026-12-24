"use client";
/**
 * MAL-02: the question before a run starts. A native modal dialog like the other ones (top layer, page behind it inert, Esc
 * cancels). It decides nothing: `onAnswer(true)` comes only from the Approve button, while the offer is valid and, without a
 * verified limit, after the tick. An unknown limit is written as words, never as an amount.
 */
import { useLocale, useTranslations } from "next-intl";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { formatUsdAmount, parseRecordedConsent, type RunCostQuote, reasonKeys } from "../../lib/run-cost/consent";

const MAX_TIMER_MS = 2_147_483_647;
const text = { margin: 0, color: "var(--color-on-surface)", fontSize: 14, lineHeight: 1.5, overflowWrap: "anywhere" } as const;
const muted = { ...text, color: "var(--color-on-surface-variant)", fontSize: 13 } as const;
const button = { minHeight: 44, flex: "1 1 140px", whiteSpace: "normal" } as const;

export function Modal({ title, icon, onClose, children, testId = "run-cost-dialog" }: { title: string; icon: string; onClose: () => void; children: ReactNode; testId?: string }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const id = useId();
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    node.showModal();
    heading.current?.focus(); // the question is read first; no button is one key press away
    return () => node.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-body`}
      data-testid={testId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClose={onClose}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        // Keep Tab inside the dialog even at the browser chrome boundary.
        if (event.key !== "Tab") return;
        const controls = event.currentTarget.querySelectorAll<HTMLElement>("button:enabled, input:enabled, textarea:enabled");
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.target === (event.shiftKey ? first : last) || (event.shiftKey && event.target === heading.current)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus();
        }
      }}
      className="fixed inset-0 m-0 open:flex h-dvh max-h-none w-full max-w-none overflow-y-auto border-0 p-4 text-inherit backdrop:bg-transparent"
      style={{ background: "rgba(0,0,0,0.7)", backdropFilter: "blur(4px)" }}
    >
      <div
        className="bv-glass bv-rise m-auto"
        style={{ width: "100%", maxWidth: 460, padding: 24, background: "var(--color-surface-container)" }}
      >
        <div className="flex items-start gap-3 mb-4">
          <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 22, color: "var(--color-primary)" }}>
            {icon}
          </span>
          <h2 id={`${id}-title`} ref={heading} tabIndex={-1} className="bv-title" style={{ margin: 0, minWidth: 0, outline: "none" }}>
            {title}
          </h2>
        </div>
        <div id={`${id}-body`} style={{ display: "grid", gap: 14 }}>
          {children}
        </div>
      </div>
    </dialog>
  );
}

export function CostConsentDialog({ quote, stale, onAnswer }: { quote: RunCostQuote; stale: boolean; onAnswer: (yes: boolean) => void }) {
  const t = useTranslations("app.runCost");
  const locale = useLocale();
  const [understood, setUnderstood] = useState(false);
  const [expired, setExpired] = useState(() => Date.now() >= quote.validUntil);
  useEffect(() => {
    const timer = setTimeout(
      () => setExpired(Date.now() >= quote.validUntil),
      Math.min(Math.max(quote.validUntil - Date.now(), 0), MAX_TIMER_MS),
    );
    return () => clearTimeout(timer);
  }, [quote.validUntil]);

  const { status } = quote;
  const amount = status === "verified" && quote.upperBoundUsd !== null ? formatUsdAmount(quote.upperBoundUsd, locale) : null;
  const ready = !expired && (amount !== null || understood);
  const approve = () => {
    if (!ready) return;
    // A sleeping computer runs no timers: look at the clock again.
    if (Date.now() >= quote.validUntil) setExpired(true);
    else onAnswer(true);
  };
  return (
    <Modal title={t("title")} icon="payments" onClose={() => onAnswer(false)}>
      {stale && <p style={{ ...text, fontWeight: 600 }}>{t("stale")}</p>}
      <div>
        <p style={muted}>{t(amount !== null ? "verifiedLabel" : "limitLabel")}</p>
        <p data-testid="run-cost-limit" style={{ ...text, fontSize: 24, fontWeight: 700, lineHeight: 1.3 }}>
          <bdi>{amount ?? t(status === "unbounded" ? "noLimit" : "unknown")}</bdi>
        </p>
      </div>
      <p style={text}>{t(`${status}Body`)}</p>
      {status === "unverified" && quote.taskBudgetUsd !== null && (
        <div data-testid="run-cost-budget">
          <p style={muted}>{t("budgetLabel")}</p>
          <p style={text}>
            <bdi>{formatUsdAmount(quote.taskBudgetUsd, locale)}</bdi> · {t("budgetNote")}
          </p>
        </div>
      )}
      {quote.unverifiedReasons.length > 0 && (
        <div>
          <p style={muted}>{t("reasonsHead")}</p>
          <ul style={{ ...text, paddingInlineStart: 20, listStyle: "disc" }}>
            {reasonKeys(quote.unverifiedReasons).map((key) => (
              <li key={key}>{t(`reason.${key}`)}</li>
            ))}
          </ul>
        </div>
      )}
      {amount === null && !expired && (
        <label style={{ ...text, display: "flex", alignItems: "center", gap: 10, minHeight: 44, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={understood}
            onChange={(event) => setUnderstood(event.target.checked)}
            style={{ width: 20, height: 20, flexShrink: 0, accentColor: "var(--color-primary)" }}
          />
          <span>{t("ack")}</span>
        </label>
      )}
      <div role="alert">{expired && <p style={{ ...text, color: "var(--color-error)", fontWeight: 600 }}>{t("expired")}</p>}</div>
      <div className="flex flex-wrap gap-2">
        <button type="button" className="bv-btn bv-btn-ghost" style={button} onClick={() => onAnswer(false)}>
          {t(expired ? "close" : "cancel")}
        </button>
        {!expired && (
          <button type="button" className="bv-btn bv-btn-primary disabled:opacity-50" style={button} disabled={!ready} onClick={approve}>
            {amount !== null ? t("approveVerified", { amount }) : t("approveUnverified")}
          </button>
        )}
      </div>
    </Modal>
  );
}

/** malformed: the offer could not be read, nothing was started. failed: an approved start got no good answer. */
export function CostNoticeDialog({ kind, onClose }: { kind: "malformed" | "failed" | "computer"; onClose: () => void }) {
  const t = useTranslations("app.runCost");
  const job = useTranslations("app.pipelines.codeJob");
  return (
    <Modal title={t("noticeTitle")} icon="error" onClose={onClose}>
      <p style={text}>{kind === "computer" ? job("startOnPhone") : t(kind)}</p>
      <div className="flex">
        <button type="button" className="bv-btn bv-btn-primary" style={button} onClick={onClose}>
          {t("close")}
        </button>
      </div>
    </Modal>
  );
}

/** One line on the run page: what was approved and when. Nothing when the answer has no recorded approval. */
export function RunCostConsentLine({ value }: { value: unknown }) {
  const t = useTranslations("app.runCost");
  const locale = useLocale();
  const consent = parseRecordedConsent(value);
  if (!consent) return null;
  const date = formatDateTime(consent.consentedAt, locale, { timeZone: currentTimeZone(), dateStyle: "medium", timeStyle: "short" });
  return (
    <p data-testid="run-cost-consent" className="bv-caption" style={{ margin: "8px 0 0", overflowWrap: "anywhere" }}>
      {consent.upperBoundUsd !== null
        ? t("recordedVerified", { amount: formatUsdAmount(consent.upperBoundUsd, locale), date })
        : t("recordedUnverified", { date })}
    </p>
  );
}
