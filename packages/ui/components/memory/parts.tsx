"use client";
import { useId, useLayoutEffect, useMemo, useRef, type ReactNode } from "react";
import { useLocale, useTranslations } from "next-intl";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { memoryConnection } from "../../lib/agent-memory/ports";
import { AGENT_LIMIT, visible, type Entry } from "../../lib/agent-memory/shape";
import { useAppStore } from "../../lib/store";

export const useMemoryText = () => useTranslations("app.agentMemory");

/** A new one for another company or another sign-in; the renewed token of the same sign-in changes nothing. */
export function useMemoryConnection(companyId: string) {
  const signIn = useAppStore(s => s.sessionRevision);
  // eslint-disable-next-line react-hooks/exhaustive-deps -- signIn stands for the session the connection reads itself
  return useMemo(() => memoryConnection(companyId), [companyId, signIn]);
}

/** `view`: whatever the box shows now. A pressed button goes away with the old view; the keyboard then stays in the box. */
export function useKeptFocus<E extends HTMLElement>(view: unknown) {
  const box = useRef<E>(null);
  const used = useRef(false);
  useLayoutEffect(() => {
    if (used.current && document.activeElement === document.body) box.current?.focus({ preventScroll: true });
  }, [view]);
  return { ref: box, tabIndex: -1, onClickCapture: () => { used.current = true; } };
}

export function Section({ title, help, view, testId, className = "", children }: {
  title: string; help?: string; view: unknown; testId: string; className?: string; children: ReactNode;
}) {
  const id = useId();
  return (
    <section {...useKeptFocus<HTMLElement>(view)} aria-labelledby={`${id}-title`} aria-describedby={help ? `${id}-help` : undefined} data-testid={testId}
      className={`bv-glass bv-panel min-w-0 ${className}`} style={{ borderRadius: 16 }}>
      <h3 id={`${id}-title`} className="bv-title">{title}</h3>
      {help && <p id={`${id}-help`} className="bv-caption">{help}</p>}
      {children}
    </section>
  );
}

export function Action({ children, onClick, primary, disabled, busy, quiet, labelledBy }: {
  children: ReactNode; onClick: () => void; primary?: boolean; disabled?: boolean;
  /** Keeps the focus while the answer is on its way; the caller ignores a second press. */
  busy?: boolean;
  /** Takes no press for a moment and keeps the focus; the caller ignores one. */
  quiet?: boolean; labelledBy?: string;
}) {
  const id = useId();
  return <button type="button" id={id} disabled={disabled} aria-disabled={busy || quiet} aria-busy={busy} aria-labelledby={labelledBy && `${id} ${labelledBy}`} onClick={onClick}
    onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); /* A held key is one press. */ }}
    className={`bv-btn ${primary ? "bv-btn-primary" : "bv-btn-ghost"} min-h-11 max-w-full`} style={{ whiteSpace: "normal" }}>{children}</button>;
}
export const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap gap-2">{children}</div>;

/** The text as it is kept, with its own line ends and its own reading direction. */
export const Exact = ({ text }: { text: string }) => (
  <blockquote dir="auto" className="bv-body" data-testid="memory-text"
    style={{ margin: 0, padding: 12, borderRadius: 10, border: "1px solid var(--color-outline-variant)", color: "var(--color-on-surface)", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{visible(text)}</blockquote>
);

/** What happened, and why something did not happen. */
export const Said = ({ good, bad }: { good?: string; bad?: string }) => (
  <>
    <p role="status" className="bv-caption empty:hidden">{good ?? ""}</p>
    <p role="alert" className="text-sm text-error empty:hidden">{bad ?? ""}</p>
  </>
);

export function About({ entry: { type, updatedAt, content } }: { entry: Pick<Entry, "type" | "updatedAt" | "content"> }) {
  const t = useMemoryText();
  const locale = useLocale();
  return <>
    <span className="bv-caption">{t(`types.${type}`)} · {formatDateTime(updatedAt, locale, { dateStyle: "medium", timeStyle: "short", timeZone: currentTimeZone() })}</span>
    {content.length > AGENT_LIMIT && <span className="bv-caption" data-testid="memory-too-long">{t("tooLong", { limit: AGENT_LIMIT })}</span>}
  </>;
}
