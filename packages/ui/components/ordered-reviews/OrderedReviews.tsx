"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api, ApiRequestError } from "../../lib/api";
import { captureAuthSession, isAuthSessionCurrent } from "../../lib/store";
import { useAuthGuard } from "../../lib/useAuthGuard";
import { useDisplayFormats } from "../../lib/useDisplayFormats";
import type { ReviewRow, ReviewView } from "../../lib/ordered-reviews/parse";
import ReviewBody from "./ReviewBody";

// EKP-08 w: signed reviews on the web. Read only: who has signed, whose turn it is and what the signatures cover.
type Load<T> = { status: "loading" } | { status: "error" } | { status: "gone" } | { status: "ready"; data: T };
type Fetch<T> = (token: string, signal: AbortSignal) => Promise<T>;

/** What one session read is never drawn for the next one. */
export const forSession = <T,>(held: { token: string | null; load: Load<T> }, token: string | null): Load<T> => held.token === token ? held.load : { status: "loading" };

/** Loads on open, on "try again" and when the tab is shown again. An answer for another session is dropped. */
function useReviewData<T>(read: Fetch<T>) {
  const { token, hydrated } = useAuthGuard();
  const [held, setHeld] = useState<{ token: string | null; load: Load<T> }>({ token: null, load: { status: "loading" } });
  const load = forSession(held, token);
  const pending = useRef<AbortController | null>(null);
  const reload = useCallback(() => {
    if (!hydrated || !token) return;
    const setLoad = (next: Load<T>) => setHeld({ token, load: next });
    pending.current?.abort();
    const request = pending.current = new AbortController();
    const session = captureAuthSession();
    const mine = () => !request.signal.aborted && isAuthSessionCurrent(session);
    read(token, request.signal)
      .then(data => { if (mine()) setLoad({ status: "ready", data }); })
      // An old card is not kept: it could be taken for what is signed now.
      .catch(error => { if (mine()) setLoad({ status: error instanceof ApiRequestError && error.status === 404 ? "gone" : "error" }); });
  }, [hydrated, token, read]);
  useEffect(() => {
    reload();
    const seen = () => { if (document.visibilityState === "visible") reload(); };
    document.addEventListener("visibilitychange", seen);
    return () => { document.removeEventListener("visibilitychange", seen); pending.current?.abort(); };
  }, [reload]);
  return { load, retry: () => { setHeld({ token, load: { status: "loading" } }); reload(); } };
}

const muted = { color: "var(--color-on-surface-variant)", fontSize: 13, margin: 0 } as const;
type T = ReturnType<typeof useTranslations>;
function Waiting({ status, retry, t, tc }: { status: "loading" | "error" | "gone"; retry: () => void; t: T; tc: T }) {
  if (status === "loading") return <p role="status" style={muted}>{tc("loading")}</p>;
  return (
    <div role="alert" style={{ display: "grid", gap: 10, justifyItems: "start" }}>
      <p style={{ margin: 0 }}>{t(status === "gone" ? "unavailable" : "loadError")}</p>
      <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={retry}>{tc("retryLoad")}</button>
    </div>
  );
}

const readList: Fetch<{ items: ReviewRow[]; more: boolean }> = (token, signal) => api.orderedReviews(token, signal);

export function ReviewRows({ items, more, t, time }: { items: ReviewRow[]; more: boolean; t: (key: string, values?: Record<string, string | number>) => string; time: (at: string) => string }) {
  if (items.length === 0) return <p style={muted}>{t("empty")}</p>;
  return (
    <>
      <ul style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 12 }}>
        {items.map(r => (
          <li key={`${r.runId}:${r.stepIndex}`} className="bv-glass rounded-2xl" style={{ padding: 16, display: "grid", gap: 4, minWidth: 0 }}>
            <Link href={`/ordered-reviews/${encodeURIComponent(r.runId)}`} style={{ fontWeight: 700, color: "var(--color-on-surface)", overflowWrap: "anywhere" }}>
              <bdi>{r.stepName ?? `${t("step")} ${r.stepIndex + 1}`}</bdi>
            </Link>
            <p dir="auto" style={{ ...muted, overflowWrap: "anywhere" }}>{r.companyName} · {r.pipelineName}</p>
            <p style={muted}>{t("progress", { done: r.position, total: r.reviewerCount })}{r.expiresAt ? ` · ${t("openUntil", { time: time(r.expiresAt) })}` : ""}</p>
            {r.runStatus === "PAUSED" && <p style={muted}>{t("paused")}</p>}
            {r.myTurn && <p style={{ margin: 0, fontWeight: 700 }}>{t("yourTurn")}</p>}
            {r.requester && <p style={muted}>{t("youAnswer")}</p>}
          </li>
        ))}
      </ul>
      {more && <p style={muted}>{t("more", { count: items.length })}</p>}
    </>
  );
}

export function OrderedReviewList() {
  const t = useTranslations("app.orderedReviews"), tc = useTranslations("app.approvals");
  const { dateTime: time } = useDisplayFormats();
  const { load, retry } = useReviewData(readList);
  return (
    <div className="max-w-3xl mx-auto px-6 py-8" style={{ display: "grid", gap: 16 }}>
      <header>
        <h1 className="bv-headline text-on-surface">{t("title")}</h1>
        <p className="bv-caption mt-1">{t("intro")}</p>
      </header>
      {load.status === "ready" ? <ReviewRows {...load.data} t={t} time={time} /> : <Waiting status={load.status} retry={retry} t={t} tc={tc} />}
    </div>
  );
}

export function OrderedReviewPage({ runId }: { runId: string }) {
  const t = useTranslations("app.orderedReviews"), tc = useTranslations("app.approvals"), modes = useTranslations("app.jobs.kaput.modes");
  const { dateTime: time, number } = useDisplayFormats();
  const read = useCallback<Fetch<ReviewView>>((token, signal) => api.orderedReview(token, runId, signal), [runId]);
  const { load, retry } = useReviewData(read);
  return (
    <div className="max-w-3xl mx-auto px-6 py-8" style={{ display: "grid", gap: 20 }}>
      <header style={{ display: "grid", gap: 6 }}>
        <h1 className="bv-headline text-on-surface">{t("title")}</h1>
        <Link href={`/runs/${encodeURIComponent(runId)}`} style={{ color: "var(--color-primary)", fontSize: 13, fontWeight: 600 }}>{t("openRun")}</Link>
      </header>
      {load.status === "ready" ? <ReviewBody review={load.data} t={t} format={{ time, number }} modeName={mode => ["DIRECT", "CASCADE", "COMPARE"].includes(mode) ? modes(mode) : null} /> : <Waiting status={load.status} retry={retry} t={t} tc={tc} />}
    </div>
  );
}

/**
 * The way in from the pages people already use (approvals, inbox, one run). Rendered only with the switch ON; shows nothing while
 * nothing waits. With `runId` only that run counts.
 */
export function OrderedReviewsNotice({ runId }: { runId?: string }) {
  const t = useTranslations("app.orderedReviews");
  const { load } = useReviewData(readList);
  if (load.status !== "ready") return null;
  const items = load.data.items.filter(r => !runId || r.runId === runId);
  if (items.length === 0) return null;
  return (
    <div className="max-w-3xl mx-auto px-6 pt-6">
      <Link href={runId ? `/ordered-reviews/${encodeURIComponent(runId)}` : "/ordered-reviews"} className="bv-glass rounded-2xl"
        style={{ display: "block", padding: 14, fontWeight: 600, color: "var(--color-on-surface)" }}>
        {runId ? t("title") : t("waitingCount", { count: items.length })}{items.some(r => r.myTurn) ? ` · ${t("yourTurn")}` : ""}
      </Link>
    </div>
  );
}
