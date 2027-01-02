"use client";
import { useCallback, useState } from "react";
import { useTranslations } from "next-intl";
import { MAX_MESSAGE, outcomeOf } from "../../lib/shared-chats/draft";
import { chatRequests } from "../../lib/shared-chats/requests";
import { merge, withNewest, withOlder, type RunMessage, type RunThread } from "../../lib/shared-chats/run";
import { useAppStore } from "../../lib/store";
import { Bubble, Composer, Log, muted, tokenNow, useDraft, usePoll } from "./parts";

/** The chat of a run, below its page. Without a session it is not there: the page itself asks for the sign-in. */
export default function RunChat({ runId }: { runId: string }) {
  const account = useAppStore((s) => (s.token ? s.tenantId ?? "" : null));
  return account === null ? null : <OpenRunChat key={`${runId}\n${account}`} runId={runId} />;
}

type Edit = { message: RunMessage; text: string; busy: boolean; note: "" | "conflict" | "editFailed" | "editRefused" };

function OpenRunChat({ runId }: { runId: string }) {
  const t = useTranslations("app.sharedChats");
  const [held, setHeld] = useState<RunThread | null>(null);
  const [trouble, setTrouble] = useState<"" | "loadError" | "gone">("");
  const [sent, setSent] = useState<"" | "queued" | "notQueued">("");
  const [older, setOlder] = useState<"" | "loading" | "loadError">("");
  const [edit, setEdit] = useState<Edit | null>(null);
  const ask = useCallback(async (signal: AbortSignal) => {
    try {
      const page = await chatRequests.runPage(tokenNow(), runId, undefined, signal);
      if (!signal.aborted) { setTrouble(""); setHeld(was => withNewest(was, page)); }
    } catch (error) { if (!signal.aborted) setTrouble((error as { status?: unknown } | null)?.status === 404 ? "gone" : "loadError"); }
  }, [runId]);
  usePoll(ask, 5_000, trouble !== "gone");

  const add = (message: RunMessage) => setHeld(was => ({ messages: merge(was?.messages ?? [], [message]), older: was?.older ?? null }));
  const box = useDraft((text, id) => chatRequests.runSay(tokenNow(), runId, text, id), (answer) => { add(answer.message); setSent(answer.queued ? "queued" : "notQueued"); });

  const more = async () => {
    if (!held?.older || older === "loading") return;
    setOlder("loading");
    try { const page = await chatRequests.runPage(tokenNow(), runId, held.older); setHeld(was => was && withOlder(was, page)); setOlder(""); }
    catch { setOlder("loadError"); }
  };
  const save = async () => {
    if (!edit || edit.busy || !edit.text.trim() || edit.text.trim().length > MAX_MESSAGE) return;
    setEdit({ ...edit, busy: true, note: "" });
    try {
      const { revision } = await chatRequests.runEdit(tokenNow(), runId, edit.message, edit.text.trim());
      add({ ...edit.message, content: edit.text.trim(), revision });
      setEdit(null);
    } catch (error) {
      // Changed in another place meanwhile. Nothing is overwritten unseen: the other words are shown, the own ones stay in the field.
      const changed = (error as { code?: unknown } | null)?.code === "chat_conflict";
      const page = changed ? await chatRequests.runPage(tokenNow(), runId).catch(() => null) : null;
      if (page) setHeld(was => withNewest(was, page));
      const latest = page?.messages.find(m => m.id === edit.message.id);
      setEdit({ ...edit, busy: false, ...(latest ? { message: latest, note: "conflict" } : { note: outcomeOf(error).at === "refused" && !changed ? "editRefused" : "editFailed" }) });
    }
  };
  const messages = held?.messages ?? [];
  const last = messages.at(-1);

  return (
    <section data-testid="run-chat" aria-labelledby="run-chat-title" className="max-w-3xl mx-auto px-4 sm:px-6" style={{ display: "grid", gap: 12, minWidth: 0, paddingBlock: "8px 140px" }}>
      <h2 id="run-chat-title" className="bv-title" style={{ margin: 0 }}>{t("runTitle")}</h2>
      <p style={muted}>{t("runNote")}</p>
      {!held && !trouble && <p role="status" style={muted}>{t("loading")}</p>}
      {trouble && <p role="alert" style={{ margin: 0 }}>{t(trouble)}</p>}
      {held && (
        <Log label={t("messages")} mark={`${last?.id ?? ""}`}>
          {held.older && <button type="button" className="bv-btn bv-btn-ghost" style={{ minHeight: 44, justifySelf: "center" }} aria-disabled={older === "loading"} onClick={() => void more()}>{t("older")}</button>}
          {older === "loadError" && <p role="alert" style={{ margin: 0 }}>{t("loadError")}</p>}
          {messages.length === 0 && <p style={muted}>{t("noMessages")}</p>}
          {messages.map(m => (
            <Bubble key={m.id} who={t(m.mine ? "you" : m.role === "USER" ? "colleague" : m.role === "ASSISTANT" ? "agent" : "system")} mine={m.mine} text={m.content}>
              {m.mine && edit?.message.id !== m.id && (
                <div style={{ display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end" }}>
                  {m.revision > 1 && <span style={muted}>{t("edited")}</span>}
                  <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" style={{ minHeight: 44 }} onClick={() => { if (!edit?.busy) setEdit({ message: m, text: m.content, busy: false, note: "" }); }}>{t("edit")}</button>
                </div>
              )}
              {edit?.message.id === m.id && (
                <form onSubmit={(e) => { e.preventDefault(); void save(); }} style={{ display: "grid", gap: 8 }}>
                  <label style={{ ...muted, display: "grid", gap: 6 }}>{t("editNote")}
                    <textarea className="bv-input" dir="auto" autoFocus rows={3} value={edit.text} readOnly={edit.busy} onChange={(e) => setEdit({ ...edit, text: e.target.value })} style={{ width: "100%", fontSize: 16 }} />
                  </label>
                  {edit.note && <p role="alert" style={{ margin: 0 }}>{edit.note === "editRefused" ? `${t("editFailed")} ${t("why.notAllowed")}` : t(edit.note)}</p>}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "flex-end" }}>
                    <button type="button" className="bv-btn bv-btn-ghost" style={{ minHeight: 44 }} onClick={() => { if (!edit.busy) setEdit(null); }}>{t("cancel")}</button>
                    <button type="submit" className="bv-btn bv-btn-primary" style={{ minHeight: 44 }} aria-disabled={edit.busy || !edit.text.trim() || edit.text.trim().length > MAX_MESSAGE}>{t("save")}</button>
                  </div>
                </form>
              )}
            </Bubble>
          ))}
        </Log>
      )}
      {held && trouble !== "gone" && (
        <Composer draft={box.draft} type={(text) => { setSent(""); box.type(text); }} submit={() => void box.submit()} label={t("field")}>
          <span role="status" style={{ ...muted, flex: "1 1 160px", alignSelf: "center" }}>{sent && t(sent)}</span>
        </Composer>
      )}
    </section>
  );
}
