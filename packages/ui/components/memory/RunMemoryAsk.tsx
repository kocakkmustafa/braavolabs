"use client";
/**
 * SOH-06: an agent keeps something only after the person who started the run has said yes. This is where they are asked. The
 * server names the questions (memory/options.ts); without one, nothing is drawn.
 * It comes and goes by itself, so it stands last on the page of a run and keeps its height: no button of the run moves. Above, a
 * line that takes no room (RunMemorySign) leads to it.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { useLocale } from "next-intl";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { answerConsent, readConsent, type Ask, type Consent } from "../../lib/agent-memory/capture";
import type { MemoryConnection } from "../../lib/agent-memory/ports";
import { runMemoryState } from "../../lib/agent-memory/run";
import { Action, Said, Section, useMemoryConnection, useMemoryText } from "./parts";

const PLACE = "run-memory";
/** After the button has come to mean the other answer, or stands where something else stood, a press was perhaps not meant for it. */
const QUIET_MS = 1_000;
const state = (consent: Consent | null) => consent && `${consent.state} ${consent.revision}`;

/** As it is laid out: scrolling and a movement that is only drawn change nothing. */
function topOf(node: HTMLElement) {
  let top = 0;
  for (let at: Element | null = node; at instanceof HTMLElement; at = at.offsetParent) top += at.offsetTop;
  return top;
}

/** True for a moment after `label` has changed or `row` has moved on the page; `moved` looks at once and says whether it has. */
function useQuiet(label: string, row: RefObject<HTMLElement | null>, shown: boolean) {
  const [quiet, setQuiet] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const top = useRef<number | null>(null);
  const hold = useCallback(() => {
    clearTimeout(timer.current);
    setQuiet(true);
    timer.current = setTimeout(() => setQuiet(false), QUIET_MS);
  }, []);
  const moved = useCallback(() => {
    const page = row.current?.closest(`#${PLACE}`)?.parentElement;
    if (!row.current || !page) return false;
    // Against the page around it: what lies outside moves them together.
    const now = topOf(row.current) - topOf(page), before = top.current;
    top.current = now;
    if (before !== null && Math.abs(now - before) <= 1) return false;
    hold();
    return true;
  }, [row, hold]);
  useLayoutEffect(hold, [label, hold]);
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    const at = row.current, page = at?.closest(`#${PLACE}`)?.parentElement;
    if (!shown || !at?.parentElement || !page) return;
    const watch = new ResizeObserver(() => { moved(); });
    watch.observe(page);
    // In a box that keeps its height one question can still move the next.
    watch.observe(at.parentElement);
    return () => watch.disconnect();
  }, [shown, row, moved]);
  return { quiet, moved };
}

function Question({ connection, companyId, runId, ask, mark }: { connection: MemoryConnection; companyId: string; runId: string; ask: Ask; mark: string }) {
  const t = useMemoryText();
  const locale = useLocale();
  const id = useId();
  const [consent, setConsent] = useState<Consent | null>(null);
  // "look": the last look had no answer. Else the state in which an answer was refused; in another state that is over.
  const [failed, setFailed] = useState<string | null>(null);
  const [looks, setLooks] = useState(0);
  const [busy, setBusy] = useState(false);
  const life = useRef<AbortController | null>(null);
  const answering = useRef(false);
  const { origin, type } = ask;

  const read = useCallback(async () => {
    const signal = life.current?.signal;
    if (!signal || signal.aborted || answering.current) return null;
    const seen = await readConsent(connection.capture, { companyId, runId, ask: { origin, type } }, signal).catch(() => null);
    // An answer that is on its way knows better than a look that began before it.
    if (signal.aborted || answering.current) return null;
    if (seen) setConsent(seen);
    setFailed(before => !seen ? "look" : before === "look" ? null : before);
    setLooks(n => n + 1);
    return seen;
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
  }, [open, looks, read]);

  const row = useRef<HTMLLIElement>(null);
  const shown = !!consent || !!failed;
  const label = open ? "askRevoke" : consent ? "askAllow" : "retry";
  const { quiet, moved } = useQuiet(label, row, shown);

  async function answer(allow: boolean) {
    const signal = life.current?.signal;
    if (!signal || signal.aborted || answering.current || quiet || moved()) return;
    setFailed(null);
    // Nobody can answer before they know how it stands: this press only looks again.
    if (!consent) return void read();
    answering.current = true;
    setBusy(true);
    let next: Consent | null = null;
    try { next = await answerConsent(connection.capture, { companyId, runId, ask }, consent, allow, signal); } catch { /* It is looked at below: the answer may be lost and the choice still made. */ }
    answering.current = false;
    if (signal.aborted) return;
    if (next) setConsent(next);
    else {
      const now = await read();
      // A yes that was used at once did go through as well.
      const through = now && (now.state === (allow ? "ACCEPT" : "REVOKE") || (allow && now.state === "USED" && now.revision !== consent.revision));
      if (now && !through) setFailed(state(now));
    }
    setBusy(false);
  }
  const line = !consent ? "" : open ? t("askUntil", { time: formatDateTime(new Date(open.expiresAtMs), locale, { timeStyle: "short", timeZone: currentTimeZone() }) })
    : consent.state === "USED" ? t("askUsed") : consent.state === "EXPIRED" ? t("askExpired") : "";
  if (!shown) return null;
  return (
    <li ref={row} className="flex flex-wrap items-center gap-2" data-testid="memory-ask">
      <span id={`${id}-what`} className="bv-body" style={{ flex: "1 1 120px", color: "var(--color-on-surface)" }}>{t(`asks.${origin}_${type}`)}</span>
      {/* One button for both answers: the keyboard stays on it. */}
      <Action busy={busy} quiet={quiet} labelledBy={`${id}-what`} onClick={() => void answer(!open)}>{t(label)}</Action>
      <div style={{ flexBasis: "100%" }}><Said good={line} bad={failed === "look" || (failed && failed === state(consent)) ? t("askFailed") : ""} /></div>
    </li>
  );
}

/** What was shown once keeps its height: a page that is scrolled to its end would slide down with it. */
function useKeptHeight(shown: boolean) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    let wide = 0, tall = 0;
    const keep = () => {
      const now = getComputedStyle(node);
      // Other lines in another width.
      if (now.width !== `${wide}px`) { wide = Number.parseFloat(now.width) || 0; tall = 0; node.style.minHeight = ""; }
      const height = Number.parseFloat(getComputedStyle(node).height) || 0;
      if (height > tall) node.style.minHeight = `${tall = height}px`;
    };
    const watch = new ResizeObserver(keep);
    watch.observe(node);
    return () => watch.disconnect();
  }, [shown]);
  return box;
}

const RETRY_MS = 15_000;
type Props = { className?: string; /** Told whether something is asked now, for the RunMemorySign of the page. */ onAsking: (asking: boolean) => void };

function Questions({ className, companyId, runId, status, mark, refused, onAsking }: Props & { companyId: string; runId: string; status: string; mark: string; refused: boolean }) {
  const t = useMemoryText();
  const connection = useMemoryConnection(companyId);
  const [found, setFound] = useState<{ of: MemoryConnection; list: readonly Ask[] } | null>(null);
  useEffect(() => {
    const leave = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = async () => {
      const list = await connection.asks(leave.signal, runId);
      if (leave.signal.aborted) return;
      // Nothing was ever asked: there is nothing to draw. Later the box stays and says that it is over.
      if (list) setFound(before => list.length || before?.of === connection ? { of: connection, list } : null);
      else timer = setTimeout(() => void look(), RETRY_MS);
    };
    void look();
    return () => { leave.abort(); clearTimeout(timer); };
  }, [connection, runId, status]);
  const asks = found?.of === connection ? found.list : null;
  const asking = !!asks?.length;
  const tell = useRef(onAsking);
  tell.current = onAsking;
  useEffect(() => {
    tell.current(asking);
    return () => tell.current(false);
  }, [asking]);
  const box = useKeptHeight(!!asks);
  if (!asks) return null;
  return (
    // No anchor: the browser would scroll the page along when something in the box goes.
    <div ref={box} id={PLACE} className={className} style={{ overflowAnchor: "none" }}>
      <Section title={t("ask")} help={asking ? t("askHelp") : undefined} testId="run-memory-ask" view={asks}>
        <Said good={asking ? "" : t("askOver")} />
        {asking && refused && <p className="bv-body" data-testid="memory-refused">{t("askRefused")}</p>}
        {asking && <ul className="grid gap-3" style={{ margin: 0, padding: 0, listStyle: "none" }}>
          {asks.map(ask => <Question key={`${ask.origin}_${ask.type}`} connection={connection} companyId={companyId} runId={runId} ask={ask} mark={mark} />)}
        </ul>}
      </Section>
    </div>
  );
}

/** Nothing stands under it on the page: see above. */
export default function RunMemoryAsk({ run, ...page }: Props & { /** The answer of GET /runs/:id. */ run: unknown }) {
  const { companyId, runId, ...state } = runMemoryState(run);
  return companyId && runId ? <Questions key={runId} {...page} companyId={companyId} runId={runId} {...state} /> : null;
}

/** Says at the top of the page that a run asks something, and goes there. First in its page, in the free edge above it: it moves nothing and covers nothing. */
export function RunMemorySign({ asking }: { asking: boolean }) {
  const t = useMemoryText();
  if (!asking) return null;
  return (
    <a href={`#${PLACE}`} data-testid="run-memory-sign" className="bv-caption"
      onClick={event => {
        event.preventDefault();
        const box = document.querySelector<HTMLElement>(`#${PLACE} > section`);
        box?.scrollIntoView({ block: "center" });
        box?.focus({ preventScroll: true });
      }}
      style={{ position: "absolute", marginTop: -24, height: 24, minHeight: 24, lineHeight: "24px", maxWidth: "calc(100vw - 48px)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textDecoration: "underline", color: "var(--color-primary)" }}>{t("ask")}</a>
  );
}
