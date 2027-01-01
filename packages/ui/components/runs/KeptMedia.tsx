"use client";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { fileType, keptMedia, whyNot, type MediaKind } from "../../lib/kept-media";
import { useAppStore } from "../../lib/store";
import { useDisplayFormats } from "../../lib/useDisplayFormats";

const muted = { color: "var(--color-on-surface-variant)", fontSize: 13, margin: 0, overflowWrap: "anywhere" } as const;
/** The room of a file is the same before, while and after it comes: nothing under it moves, least of all a button that approves. */
const HEIGHT = { sound: 132, other: 260 };

type State = { at: "idle" | "loading" | "making" | "failed" | "tooLarge" | "gone" | "error" } | { at: "ready"; url: string; kind: MediaKind; ending: string };

/** One kept file. A picture comes by itself; a sound or a video of a run (`kind`) on a press. Without `kind` the file itself says what it is. */
export function KeptMediaBox({ id, kind, name = "", until = null }: { id: string; kind?: MediaKind; name?: string; until?: string | null }) {
  const t = useTranslations("app.keptMedia");
  const format = useDisplayFormats();
  // Not the token itself: a renewed session must not stop a sound that plays.
  const account = useAppStore((s) => (s.token ? s.tenantId ?? "" : null));
  const alone = !kind || kind === "picture";
  // Each press is a new try; 0 is no press yet.
  const [tries, setTries] = useState(0);
  const [state, setState] = useState<State>({ at: alone ? "loading" : "idle" });

  useEffect(() => {
    const token = useAppStore.getState().token;
    if (account === null || !token || (!alone && !tries)) return;
    const stop = new AbortController();
    let url = "";
    setState({ at: "loading" });
    api.mediaFile(token, id, stop.signal).then((file) => {
      const type = fileType(file);
      if (stop.signal.aborted) return;
      if (!type || (kind && type.kind !== kind)) return setState({ at: "error" });
      url = URL.createObjectURL(file);
      setState({ at: "ready", url, ...type });
    }).catch((error) => { if (!stop.signal.aborted) setState({ at: whyNot(error) }); });
    return () => { stop.abort(); if (url) URL.revokeObjectURL(url); };
  }, [account, id, kind, alone, tries]);

  const ready = state.at === "ready" ? state : null;
  const named = (what: string) => `${what}${name ? ` · ${name}` : ""}`;
  // Stays the same line when the file has said what it is.
  const title = named(t(kind ?? "attached"));
  const label = named(t(ready?.kind ?? kind ?? "attached"));
  const el = useRef<HTMLVideoElement & HTMLAudioElement>(null);
  const url = ready?.url;
  // The press had the focus and is gone with the answer: the player takes it.
  useEffect(() => { if (url && tries) el.current?.focus({ preventScroll: true }); }, [url, tries]);
  const player = { ref: el, src: ready?.url, controls: true, autoPlay: tries > 0 && !alone, "aria-label": label, onError: () => setState({ at: "error" }) };
  const press = state.at === "idle" ? (kind === "sound" ? "listen" : "watch") : state.at === "making" ? "look" : state.at === "error" || (state.at === "loading" && tries) ? "again" : null;

  return (
    <figure data-testid="kept-media-file" data-state={state.at} style={{ margin: 0, display: "grid", gap: 6, minWidth: 0, whiteSpace: "normal" }}>
      <figcaption style={{ fontSize: 13.5, fontWeight: 600, color: "var(--color-on-surface)", overflowWrap: "anywhere" }}><bdi>{title}</bdi></figcaption>
      <div style={{ height: kind === "sound" ? HEIGHT.sound : HEIGHT.other, overflow: "auto", display: "grid", placeItems: "safe center", borderRadius: 10, background: "var(--color-surface-container)", border: "1px solid var(--color-surface-container-highest)" }}>
        {ready?.kind === "picture" ? <img src={ready.url} alt={label} onError={() => setState({ at: "error" })} style={{ width: "100%", height: "100%", minHeight: 0, objectFit: "contain" }} />
          : ready?.kind === "video" ? <video {...player} playsInline style={{ width: "100%", height: "100%", minHeight: 0 }} />
          : ready ? <audio {...player} style={{ width: "calc(100% - 16px)" }} />
          : (
            <div style={{ display: "grid", gap: 8, justifyItems: "center", padding: 10, textAlign: "center", minWidth: 0 }}>
              <p role="status" style={muted}>{state.at === "idle" ? "" : t(state.at)}</p>
              {press && <button type="button" className="bv-btn bv-btn-ghost" style={{ minHeight: 44 }} aria-disabled={state.at === "loading"} aria-label={`${t(press)}: ${label}`}
                onClick={() => { if (state.at !== "loading") setTries((n) => n + 1); }}>{t(press)}</button>}
            </div>
          )}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ ...muted, fontSize: 12.5 }}>{until && <bdi>{t("until", { date: format.dateTime(until) })}</bdi>}</span>
        {/* Keeps its room while there is nothing to save. */}
        <a className="bv-btn bv-btn-ghost bv-btn-sm" href={ready?.url} download={`braavolabs-${id.slice(-8)}.${ready?.ending ?? ""}`} aria-label={`${t("save")}: ${label}`}
          style={{ minHeight: 44, visibility: ready ? "visible" : "hidden" }}>{t("save")}</a>
      </div>
    </figure>
  );
}

/** What the agents of a run made. Stands last on the page of a run: nothing for a run that made none. */
export default function KeptMedia({ run }: { run: unknown }) {
  const t = useTranslations("app.keptMedia");
  const files = keptMedia(run);
  if (!files.length) return null;
  return (
    <section data-testid="kept-media" aria-labelledby="kept-media-title"
      style={{ display: "grid", gap: 10, minWidth: 0, marginTop: 20, padding: 18, borderRadius: 14, background: "var(--color-surface-container-low)", border: "1px solid var(--color-surface-container-highest)" }}>
      <h2 id="kept-media-title" className="bv-title">{t("title")}</h2>
      <p style={muted}>{t("note")}</p>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 18, gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 280px), 1fr))", alignItems: "start" }}>
        {files.map((f) => <li key={f.id} style={{ minWidth: 0 }}><KeptMediaBox id={f.id} kind={f.kind} name={f.step} until={f.until} /></li>)}
      </ul>
    </section>
  );
}
