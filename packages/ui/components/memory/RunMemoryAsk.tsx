"use client";
/**
 * SOH-06: an agent keeps something only after the person who started the run has said yes. This is where they are asked. The
 * server names the questions (memory/options.ts); without one, nothing is drawn.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocale } from "next-intl";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { answerConsent, readConsent, type Ask, type Consent } from "../../lib/agent-memory/capture";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { runMemoryState } from "../../lib/agent-memory/run";
import { Action, Said, Section, useMemoryConnection, useMemoryText } from "./parts";

function Question({ connection, companyId, runId, ask, mark }: { connection: MemoryConnection; companyId: string; runId: string; ask: Ask; mark: string }) {
  const t = useMemoryText();
  const locale = useLocale();
  const id = useId();
  const [consent, setConsent] = useState<Consent | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const life = useRef<AbortController | null>(null);
  const answering = useRef(false);
  const { origin, type } = ask;

  const read = useCallback(async () => {
    const signal = life.current?.signal;
    if (!signal || signal.aborted || answering.current) return;
    const seen = await readConsent(connection.capture, { companyId, runId, ask: { origin, type } }, signal).catch(() => null);
    // An answer that is on its way knows better than a look that began before it.
    if (signal.aborted || answering.current) return;
    if (seen) setConsent(seen); else setFailed(true);
  }, [connection, companyId, runId, origin, type]);
  useEffect(() => {
    const current = life.current = new AbortController();
    void read();
    return () => current.abort();
  }, [read]);

  const open = consent?.state === "ACCEPT" ? consent : null;
  // An open yes is used by the run or runs out; every other state changes only here.
  useEffect(() => { if (open) void read(); }, [mark]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const timer = setTimeout(() => void read(), Math.min(300_000, Math.max(5_000, open.expiresAtMs - Date.now())) + 1_000);
    return () => clearTimeout(timer);
  }, [open, read]);

  async function answer(allow: boolean) {
    const signal = life.current?.signal;
    if (!signal || signal.aborted || answering.current) return;
    setFailed(false);
    // Nobody can answer before they know how it stands: this press only looks again.
    if (!consent) return void read();
    answering.current = true;
    setBusy(true);
    let next: Consent | null = null;
    try { next = await answerConsent(connection.capture, { companyId, runId, ask }, consent, allow, signal); } catch { if (!signal.aborted) setFailed(true); }
    answering.current = false;
    if (signal.aborted) return;
    if (next) setConsent(next); else await read();
    setBusy(false);
  }
  const line = !consent ? "" : open ? t("askUntil", { time: formatDateTime(new Date(open.expiresAtMs), locale, { timeStyle: "short", timeZone: currentTimeZone() }) })
    : consent.state === "USED" ? t("askUsed") : consent.state === "EXPIRED" ? t("askExpired") : "";
  if (!consent && !failed) return null;
  return (
    <li className="flex flex-wrap items-center gap-2" data-testid="memory-ask">
      <span id={`${id}-what`} className="bv-body" style={{ flex: "1 1 120px", color: "var(--color-on-surface)" }}>{t(`asks.${origin}_${type}`)}</span>
      {/* One button for both answers: the keyboard stays on it. */}
      <Action busy={busy} labelledBy={`${id}-what`} onClick={() => void answer(!open)}>{t(open ? "askRevoke" : consent ? "askAllow" : "retry")}</Action>
      <div style={{ flexBasis: "100%" }}><Said good={line} bad={failed ? t("askFailed") : ""} /></div>
    </li>
  );
}

function Questions({ className, companyId, runId, status, mark, refused }: { className?: string; companyId: string; runId: string; status: string; mark: string; refused: boolean }) {
  const t = useMemoryText();
  const connection = useMemoryConnection(companyId);
  const [asks, setAsks] = useState<{ of: MemoryConnection; list: readonly Ask[] } | null>(null);
  useEffect(() => {
    const leave = new AbortController();
    void connection.options(leave.signal, runId).then(options => { if (!leave.signal.aborted) setAsks({ of: connection, list: options.asks }); });
    return () => leave.abort();
  }, [connection, runId, status]);
  if (asks?.of !== connection || !asks.list.length) return null;
  return (
    <Section title={t("ask")} help={t("askHelp")} testId="run-memory-ask" className={className} view={asks}>
      {refused && <p className="bv-body" data-testid="memory-refused">{t("askRefused")}</p>}
      <ul className="grid gap-3" style={{ margin: 0, padding: 0, listStyle: "none" }}>
        {asks.list.map(ask => <Question key={`${ask.origin}_${ask.type}`} connection={connection} companyId={companyId} runId={runId} ask={ask} mark={mark} />)}
      </ul>
    </Section>
  );
}

export default function RunMemoryAsk({ run, className }: { /** The answer of GET /runs/:id. */ run: unknown; className?: string }) {
  const { companyId, runId, ...state } = runMemoryState(run);
  return companyId && runId ? <Questions key={runId} className={className} companyId={companyId} runId={runId} {...state} /> : null;
}
