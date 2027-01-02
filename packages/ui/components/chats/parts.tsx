"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { newOneTimeKey } from "../../lib/one-time-key";
import { useAppStore } from "../../lib/store";
import { canSend, emptyDraft, MAX_MESSAGE, outcomeOf, returned, sending, settled, typed, type Draft } from "../../lib/shared-chats/draft";

export const muted = { color: "var(--color-on-surface-variant)", fontSize: 13, margin: 0, overflowWrap: "anywhere" } as const;

/** Read at each request: a token is renewed while a chat is open, and what is being written must not go with the old one. */
export const tokenNow = (): string => useAppStore.getState().token ?? "";

/** Asks at once, then again `ms` after each answer, only while the page is seen. `ask` must not throw. */
export function usePoll(ask: (signal: AbortSignal) => Promise<void>, ms: number, on: boolean) {
  useEffect(() => {
    if (!on) return;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined, busy = false;
    const look = async () => {
      clearTimeout(timer);
      if (busy || stop.signal.aborted) return;
      if (document.visibilityState === "visible") { busy = true; await ask(stop.signal); busy = false; }
      if (!stop.signal.aborted) timer = setTimeout(look, ms);
    };
    void look();
    document.addEventListener("visibilitychange", look);
    return () => { stop.abort(); clearTimeout(timer); document.removeEventListener("visibilitychange", look); };
  }, [ask, ms, on]);
}

/** The field of one chat. `send` gets the words and their id; the same words sent again after no answer keep that id. */
export function useDraft<R>(send: (text: string, id: string) => Promise<R>, onSent: (answer: R, text: string, id: string) => void) {
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const now = useRef(draft);
  const put = useCallback((next: Draft) => { now.current = next; setDraft(next); }, []);
  const submit = async () => {
    if (!canSend(now.current)) return;
    const going = sending(now.current, newOneTimeKey), text = going.text.trim();
    put(going);
    let answer: R;
    try { answer = await send(text, going.id); }
    catch (error) { put(settled(now.current, going.id, outcomeOf(error))); return; }
    put(settled(now.current, going.id, { at: "sent" }));
    onSent(answer, text, going.id);
  };
  return {
    draft, submit,
    type: (text: string) => put(typed(now.current, text)),
    /** It did arrive, although its own answer was lost. */
    arrived: useCallback((id: string) => put(settled(now.current, id, { at: "sent" })), [put]),
    giveBack: useCallback((text: string, why: string) => put(returned(now.current, text, why)), [put]),
  };
}

export function DraftNote({ draft }: { draft: Draft }) {
  const t = useTranslations("app.sharedChats");
  const long = draft.text.trim().length;
  const words = long > MAX_MESSAGE ? t("tooLong", { count: long, max: MAX_MESSAGE })
    : draft.phase === "unsure" ? t("unsure")
      : draft.phase === "refused" || draft.phase === "returned" ? `${t("notTaken")} ${t(`why.${draft.why ?? "notSent"}`)}` : "";
  return <p role="status" data-testid="draft-note" data-phase={draft.phase} style={{ ...muted, minHeight: 20, color: words ? "var(--color-on-surface)" : muted.color }}>{words}</p>;
}

export function Composer({ draft, type, submit, blocked = false, label, children }: {
  draft: Draft; type: (text: string) => void; submit: () => void; blocked?: boolean; label: string; children?: React.ReactNode;
}) {
  const t = useTranslations("app.sharedChats");
  const off = blocked || !canSend(draft);
  const go = () => { if (!off) submit(); };
  return (
    <form onSubmit={(e) => { e.preventDefault(); go(); }} style={{ display: "grid", gap: 8 }}>
      <label style={{ display: "grid", gap: 6, fontSize: 13, fontWeight: 600, color: "var(--color-on-surface)" }}>
        {label}
        {/* Read only, not disabled, while it is sent: the focus stays. */}
        <textarea className="bv-input" dir="auto" rows={3} value={draft.text} readOnly={draft.phase === "sending"} onChange={(e) => type(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go(); } }} style={{ width: "100%", resize: "vertical", fontSize: 16, fontWeight: 400 }} />
      </label>
      <DraftNote draft={draft} />
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
        {children}
        <button type="submit" className="bv-btn bv-btn-primary" aria-disabled={off} style={{ minHeight: 44 }}>{t("send")}</button>
      </div>
    </form>
  );
}

/** The messages. Follows the newest one only while the reader is at the end. */
export function Log({ label, busy = false, mark, children }: { label: string; busy?: boolean; mark: string; children: React.ReactNode }) {
  const el = useRef<HTMLDivElement>(null), atEnd = useRef(true);
  useEffect(() => { if (atEnd.current && el.current) el.current.scrollTop = el.current.scrollHeight; }, [mark]);
  return (
    <div ref={el} role="log" aria-label={label} aria-busy={busy} tabIndex={0}
      onScroll={(e) => { const box = e.currentTarget; atEnd.current = box.scrollHeight - box.scrollTop - box.clientHeight < 48; }}
      style={{ display: "grid", gap: 12, alignContent: "start", maxHeight: "min(60dvh, 620px)", overflowY: "auto", padding: 4, minWidth: 0 }}>
      {children}
    </div>
  );
}

export function Bubble({ who, mine, text, state, children }: { who: string; mine: boolean; text: string; state?: string; children?: React.ReactNode }) {
  return (
    <article data-testid="chat-message" data-mine={mine} data-state={state} style={{
      display: "grid", gap: 4, minWidth: 0, maxWidth: "min(92%, 640px)", justifySelf: mine ? "end" : "start", padding: "10px 14px", borderRadius: 14,
      background: mine ? "var(--color-surface-container-high)" : "var(--color-surface-container-low)", border: "1px solid var(--color-surface-container-highest)",
    }}>
      <strong style={{ fontSize: 12.5, color: "var(--color-on-surface-variant)" }}>{who}</strong>
      <p dir="auto" style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", color: "var(--color-on-surface)" }}>{text}</p>
      {children}
    </article>
  );
}
