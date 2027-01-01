"use client";

import { useTranslations } from "next-intl";
import { readingOf, runReadingOf } from "../../lib/second-read";

const line = { margin: "6px 0 0", fontSize: 13, lineHeight: 1.5, overflowWrap: "anywhere", color: "var(--color-on-surface)" } as const;
const small = { ...line, fontSize: 12, color: "var(--color-on-surface-variant)" } as const;

/** KOD-10: what a second model said about this finished step. Never green and never a tick: it proves nothing and approves nothing. */
export function SecondReadNote({ value }: { value: unknown }) {
  const t = useTranslations("app.secondRead");
  const reading = readingOf(value);
  if (!reading) return null;
  const { state, model } = reading;
  return (
    <div data-testid="second-read" data-state={state} style={{ marginTop: 10, paddingTop: 10, borderTop: "1px solid var(--bv-glass-border)" }}>
      <span className={`bv-pill ${state === "risky" ? "bv-pill-amber" : "bv-pill-muted"}`}>{t(state === "not_read" ? "notRead" : state)}</span>
      {/* Words of a model: plain text, in its own direction. */}
      {state === "not_read" ? <p style={line}>{t(`why.${reading.code}`)}</p> : <p dir="auto" style={line}>{reading.reason}</p>}
      <p style={small}>
        {/* Isolated, so that a Latin name does not turn the order of an Arabic line. */}
        {t(state === "not_read" ? "choice.pill" : "by", { model: `\u2068${model}\u2069` })}
        {state !== "not_read" && <span style={{ display: "block" }}>{t("opinion")}</span>}
      </p>
    </div>
  );
}

/** The mark at the head of the run. */
export function SecondReadRun({ value, status }: { value: unknown; status?: string }) {
  const t = useTranslations("app.secondRead.run");
  const run = runReadingOf(value);
  if (!run || run.risky === 0) return null;
  return (
    <div data-testid="second-read-run">
      <p style={line}>{t("risky", { count: run.risky })}</p>
      {run.waits && status?.toUpperCase() === "PAUSED" && <p role="status" style={line}>{t("waits")}</p>}
    </div>
  );
}
