"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { newOneTimeKey } from "../../lib/one-time-key";
import { computerChats, mergeEvents, receiptsOf, thread, whyRefused, type ComputerSession, type Item, type RelayEvent, type Written } from "../../lib/shared-chats/computer";
import { chatRequests } from "../../lib/shared-chats/requests";
import { useAppStore } from "../../lib/store";
import { useAuthGuard } from "../../lib/useAuthGuard";
import { useDisplayFormats } from "../../lib/useDisplayFormats";
import { Bubble, Composer, Log, muted, tokenNow, useDraft, usePoll } from "./parts";

const page = { display: "grid", gap: 16, minWidth: 0 } as const;
const isGone = (error: unknown) => (error as { status?: unknown } | null)?.status === 404;

export function ChatRows({ chats, sealed }: { chats: ComputerSession[]; sealed: number }) {
  const t = useTranslations("app.sharedChats");
  const format = useDisplayFormats();
  return (
    <>
      {chats.length === 0 && <p style={muted}>{t("empty")} <code dir="ltr">braavo daemon run --relay</code></p>}
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 10 }}>
        {chats.map(c => (
          <li key={c.id} className="bv-glass rounded-2xl" style={{ padding: 16, display: "grid", gap: 4, minWidth: 0 }}>
            <Link href={`/chats/${encodeURIComponent(c.id)}`} style={{ fontWeight: 700, color: "var(--color-on-surface)", overflowWrap: "anywhere", minHeight: 24 }}>{t("chatWith", { host: c.host })}</Link>
            <span style={muted}>{t(c.ended ? "ended" : "open")} · {format.dateTime(c.createdAt)}</span>
          </li>
        ))}
      </ul>
      {sealed > 0 && <p style={muted}>{t("sealed", { count: sealed })}</p>}
    </>
  );
}

export function ComputerChats() {
  const t = useTranslations("app.sharedChats");
  const { token, hydrated } = useAuthGuard();
  const account = useAppStore((s) => (s.token ? s.tenantId ?? "" : null));
  const [load, setLoad] = useState<{ account: string | null; data: ReturnType<typeof computerChats> | null; failed: boolean } | null>(null);
  const ask = useCallback(async (signal: AbortSignal) => {
    try {
      const data = computerChats(await chatRequests.sessions(tokenNow(), signal));
      if (!signal.aborted) setLoad({ account, data, failed: false });
    } catch { if (!signal.aborted) setLoad(was => ({ account, data: was?.account === account ? was!.data : null, failed: true })); }
  }, [account]);
  usePoll(ask, 10_000, hydrated && !!token);
  const now = token && load?.account === account ? load : null;
  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-8" style={page} data-testid="computer-chats">
      <header style={{ display: "grid", gap: 6 }}>
        <h1 className="bv-headline text-on-surface" style={{ margin: 0 }}>{t("title")}</h1>
        <p style={muted}>{t("intro")}</p>
      </header>
      {!now && <p role="status" style={muted}>{t("loading")}</p>}
      {now?.failed && <p role="alert" style={{ margin: 0 }}>{t("loadError")}</p>}
      {now?.data && <ChatRows {...now.data} />}
    </div>
  );
}

/** How long a message may wait before it is said that the computer may be off. */
const LATE_MS = 45_000;

export function Thread({ items, running, now }: { items: Item[]; running: boolean; now: number }) {
  const t = useTranslations("app.sharedChats");
  const last = items.at(-1);
  return (
    <Log label={t("messages")} busy={running} mark={`${items.length}:${last?.text.length ?? 0}`}>
      {items.length === 0 && <p style={muted}>{t("noMessages")}</p>}
      {items.map(i => {
        const line = i.who === "computer"
          ? (i.state === "writing" ? t("writing") : i.state === "stopped" ? t("stopped") : i.state === "error" ? t("failed") : "")
          : i.state === "waiting" ? t(now - Date.parse(i.at) > LATE_MS ? "late" : "waiting")
            : i.state === "unknown" ? t("unknown") : i.state === "refused" ? `${t("notTaken")} ${t(`why.${i.why}`)}` : "";
        return (
          <Bubble key={i.key} who={t(i.who === "me" ? "you" : "computer")} mine={i.who === "me"} text={i.text} state={i.state}>
            {line && <span style={muted}>{line}</span>}
          </Bubble>
        );
      })}
    </Log>
  );
}

interface Held { events: RelayEvent[]; after: number; written: Written[]; canWrite: boolean; ended: boolean; at: number }

export function ComputerChat({ id }: { id: string }) {
  const { token, hydrated } = useAuthGuard();
  const account = useAppStore((s) => s.tenantId);
  // Another account or another chat begins with nothing of this one. A renewed token is the same account: what is being written stays.
  return hydrated && token ? <OpenChat key={`${id}\n${account}`} id={id} /> : null;
}

function OpenChat({ id }: { id: string }) {
  const t = useTranslations("app.sharedChats");
  const [held, setHeld] = useState<Held | null>(null);
  const [trouble, setTrouble] = useState<"" | "loadError" | "gone">("");
  const [stop, setStop] = useState<"" | "sending" | "stopSent" | "stopFailed">("");
  const after = useRef(0);
  /** What was sent from here and has not been answered by the computer: its words come back when it was refused. */
  const mine = useRef(new Map<string, string>());

  const ask = useCallback(async (signal: AbortSignal) => {
    try {
      // First what was written, then what was said: an answer is never drawn without its question.
      const written = await chatRequests.written(tokenNow(), id, signal);
      const said = await chatRequests.events(tokenNow(), id, after.current, signal);
      if (signal.aborted) return;
      after.current = Math.max(after.current, said.lastSeq || 0);
      setTrouble("");
      setHeld(was => ({ events: mergeEvents(was?.events ?? [], said.events), after: after.current, written: written.messages, canWrite: written.canWrite, ended: said.ended, at: Date.now() }));
    } catch (error) { if (!signal.aborted) setTrouble(isGone(error) ? "gone" : "loadError"); }
  }, [id]);
  usePoll(ask, 2_500, trouble !== "gone" && !held?.ended);

  const box = useDraft((text, commandId) => chatRequests.say(tokenNow(), id, text, commandId), (_answer, text, commandId) => { mine.current.set(commandId, text); });
  const { arrived, giveBack } = box;
  useEffect(() => {
    if (!held) return;
    for (const m of held.written) if (m.commandId) arrived(m.commandId);
    for (const [commandId, outcome] of receiptsOf(held.events)) {
      const text = mine.current.get(commandId);
      if (text === undefined) continue;
      mine.current.delete(commandId);
      if (outcome.startsWith("refused_")) giveBack(text, whyRefused(outcome));
    }
  }, [held, arrived, giveBack]);

  const view = useMemo(() => thread(held?.events ?? [], held?.written ?? [], held?.ended), [held]);
  const waits = view.items.some(i => i.who === "me" && i.state === "waiting" && (held?.at ?? 0) - Date.parse(i.at) <= LATE_MS);
  useEffect(() => { if (!view.running && !waits) setStop(s => (s === "stopSent" ? "" : s)); }, [view.running, waits]);
  const halt = async () => {
    if (stop === "sending") return;
    setStop("sending");
    try { await chatRequests.stop(tokenNow(), id, newOneTimeKey()); setStop("stopSent"); } catch { setStop("stopFailed"); }
  };

  return (
    <div className="max-w-3xl mx-auto px-4 sm:px-6 py-8" style={page} data-testid="computer-chat">
      <header style={{ display: "grid", gap: 6 }}>
        <Link href="/chats" style={{ ...muted, textDecoration: "underline" }}>{t("back")}</Link>
        <h1 className="bv-headline text-on-surface" style={{ margin: 0 }}>{t("computerTitle")}</h1>
        <p style={muted}>{t("partly")}</p>
      </header>
      {!held && !trouble && <p role="status" style={muted}>{t("loading")}</p>}
      {trouble && <p role="alert" style={{ margin: 0 }}>{t(trouble)}</p>}
      {held && <Thread items={view.items} running={view.running} now={held.at} />}
      {held && (held.ended ? <p style={muted}>{t("closed")}</p> : !held.canWrite ? <p style={muted}>{t("readOnly")}</p> : trouble !== "gone" && (
        <Composer draft={box.draft} type={box.type} submit={() => void box.submit()} blocked={view.running || waits} label={t("field")}>
          <span role="status" style={{ ...muted, flex: "1 1 160px", alignSelf: "center" }}>{stop === "stopSent" || stop === "stopFailed" ? t(stop) : view.running || waits ? t("busyHint") : ""}</span>
          {(view.running || waits) && <button type="button" className="bv-btn bv-btn-ghost" style={{ minHeight: 44 }} aria-disabled={stop === "sending"} onClick={() => void halt()}>{t("stop")}</button>}
        </Composer>
      ))}
    </div>
  );
}
