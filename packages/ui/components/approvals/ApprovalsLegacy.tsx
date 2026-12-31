"use client";
import { useLocalizedFailure } from "../../lib/localized-error";

import { useDisplayFormats } from "../../lib/useDisplayFormats";

import { useLocale as useDisplayLocale } from "next-intl";
import { formatDateTime as formatDisplayDateTime, currentTimeZone as displayTimeZone } from "../../i18n/locales";

import { useTranslations as useLegacyTranslations } from "next-intl";


import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { useAuthGuard } from "../../lib/useAuthGuard";
import { useApprovalDecision } from "../../lib/useApprovalDecision";
import { captureAuthSession, isAuthSessionCurrent, useAppStore } from "../../lib/store";
import { sounds } from "../../lib/sounds";
import { ApprovalsEmpty, ApprovalsLoadError, ApprovalsLoading } from "./ApprovalsStatus";
import { approvalsAlert, approvalsFailed, approvalsLoaded, approvalsRemove, approvalsReplace, approvalsView, initialApprovalsLoad, startApprovalsLoad, type ApprovalsLoad } from "../../lib/approvalsState";
import { controlRefused, decisionErrorKind, decisionMessageKey, needsStopReason, refreshesLists, reviewToSend } from "../../lib/inboxActions";
import BrandMotion from "../BrandMotion";
import { approvalMotion } from "../../lib/brandMotion";
import { decideCard, oneTap, waitingLines } from "../../lib/approvalOpen";
import { approvalTitle, contentCut, ownContent } from "../../lib/approvalReading";
import ApprovalReading from "./ApprovalReading";
import { focusIfLost } from "../../lib/focusLost";

export default function ApprovalsLegacy() {
  const describeFailure = useLocalizedFailure();
  const displayFormat = useDisplayFormats();
  const displayLocale = useDisplayLocale();
  const uiText = useLegacyTranslations("uiCopy");
  const t = useTranslations();
  const { token, hydrated } = useAuthGuard();
  const sessionRevision = useAppStore((s) => s.sessionRevision);
  const [load, setLoad] = useState<ApprovalsLoad<any>>(initialApprovalsLoad());
  const approvals: any[] = load.status === "ready" ? load.data : [];
  const view = approvalsView(load);
  const alertInfo = approvalsAlert(load);
  const loadFailed = alertInfo.show;
  const requestSeq = useRef(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Nothing was sent: what to do, said on the card itself. */
  const [look, setLook] = useState<{ id: string; text: string } | null>(null);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const noteRef = useRef<string | undefined>(undefined);
  // Karara bağlanmış kimlikler: tazeleme yanıtı onları listeye geri getirmesin (ApprovalCenter ile aynı kural).
  const committed = useRef<Set<string>>(new Set());

  const heading = useRef<HTMLHeadingElement>(null);
  const answered = useRef(false);
  // The button of an answer goes off, then its card goes: the keyboard stays on the page.
  useEffect(() => {
    const title = heading.current;
    if (!answered.current || !title || typeof document === "undefined") return;
    title.tabIndex = -1; // only once it takes the focus: the page reads as it did
    focusIfLost(title);
  }, [loading, approvals.length]);

  const loadApprovals = useCallback(() => {
    if (!hydrated || !token) return;
    const seq = ++requestSeq.current;
    setLoad(startApprovalsLoad);
    api.listApprovals(token)
      .then((rows) => { if (seq === requestSeq.current) setLoad((prev) => approvalsLoaded<any>(Array.isArray(rows) ? rows.filter((r: any) => !committed.current.has(r?.id)) : rows, prev)); })
      .catch(() => { if (seq === requestSeq.current) setLoad(approvalsFailed); });
  }, [token, hydrated]);

  useEffect(() => { loadApprovals(); }, [loadApprovals]);

  /** False once the person left this page. */
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const decide = useApprovalDecision({
    scopeKey: sessionRevision,
    captureSession: captureAuthSession,
    isSessionCurrent: (session) => !!session.token && isAuthSessionCurrent(session),
    request: async (id, decision) => {
      const card = approvals.find((a) => a.id === id);
      if (!card) return { ran: false };
      const note = noteRef.current;
      const session = captureAuthSession();
      const tap = oneTap(() => isAuthSessionCurrent(session) ? captureAuthSession().token : null, () => here.current);
      const answer = await decideCard<any, unknown>(card, decision, (cardId, shown) => api.openApproval(tap.token(), cardId, shown),
        (now, window) => api.decideApproval(tap.yes(), id, decision, note, reviewToSend(now, decision), window));
      if (answer.kind === "sent") return { ran: true, result: answer.result };
      // Nothing was sent: the card is shown as it is now, and only another tap says yes to that.
      setLoad((prev) => approvalsReplace(prev, answer.card));
      if (answer.closed) { setError(t(answer.say)); loadApprovals(); }
      else if (!answer.card.onlyNo) setLook({ id, text: t(answer.say) });
      return { ran: false };
    },
    onBusy: (_id, busy) => { setLoading(busy); if (busy) { answered.current = true; setError(null); setLook(null); } },
    onCommit: (id) => { committed.current.add(id); setLoad((prev) => approvalsRemove(prev, id)); },
    onSuccess: (decision) => decision === "APPROVED" ? sounds.success() : sounds.click(),
    onBlocked: (reason) => {
      setError(t("app.approvals.handoffIncomplete", { reason: reason ?? t("app.approvals.handoffNeedsAttention") }));
      loadApprovals(); // claimFailed: karar kaydedildi, devir alınamadı → liste sunucudan tazelenir
      sounds.error();
    },
    onError: (err, id, decision) => {
      const kind = controlRefused(approvals.find((a) => a.id === id), err) ? "controlRefused" : decisionErrorKind(err);
      // 403 yetki yok, 404/409 başkası aldı/zaten işlendi (liste tazelenir); diğerleri genel hata.
      setError(kind === "error" && (err as { status?: number } | null)?.status !== 409 ? describeFailure(err) : t(decisionMessageKey(kind)!));
      if (refreshesLists(kind)) loadApprovals();
      sounds.error();
    },
  });

  const when = (iso: string) => formatDisplayDateTime(iso, displayLocale, { timeZone: displayTimeZone(), dateStyle: "medium", timeStyle: "short" });

  if (!hydrated || !token) return (
    <div className="flex items-center justify-center min-h-[60vh]">
      <div
        className="w-6 h-6 border-2 rounded-full animate-spin"
        style={{ borderColor: "rgba(255,122,26,0.3)", borderTopColor: "#FF7A1A" }}
      />
    </div>
  );

  return (
    <div className="max-w-3xl mx-auto px-6 py-8 animate-fade-in">

      {/* Page head */}
      <div className="bv-page-head mb-8">
        <div>
          <p className="bv-micro mb-1" style={{ color: "var(--bv-status-running)" }}>{uiText("mb2df3906a88c")}</p>
          <h1 ref={heading} className="bv-headline text-on-surface">
            {t("app.approvals.title")}
          </h1>
          <p className="bv-caption mt-1">{t("app.approvals.subtitle")}</p>
        </div>
        <div className="flex items-center gap-3">
          <BrandMotion state={approvalMotion(approvals.length, error ?? (loadFailed ? "load" : null))} size={48} active={!loadFailed} />
          {approvals.length > 0 && (
            <div
              className="bv-pill bv-pill-amber"
              style={{ fontSize: 11 }}
            >
              <span
                className="bv-dot bv-running bv-ping"
                style={{ width: 6, height: 6 }}
              />
              {approvals.length}{" "}{uiText("m0e8a6ae38472")}</div>
          )}
        </div>
      </div>

      {/* Error banner */}
      {error && (
        <div
          role="alert"
          className="mb-5 flex items-center gap-3 px-4 py-3 rounded-xl text-sm"
          style={{
            background: "rgba(255,77,77,0.08)",
            border: "1px solid rgba(255,77,77,0.22)",
            color: "var(--bv-status-failed)",
          }}
        >
          <span className="material-symbols-outlined" style={{ fontSize: 18, color: "#FF4D4D" }}>
            error
          </span>
          {error}
        </div>
      )}

      {view === "loading" && <ApprovalsLoading t={t} />}
      {alertInfo.show && <ApprovalsLoadError t={t} inline={alertInfo.inline} busy={alertInfo.busy} onRetry={loadApprovals} />}

      {view === "loading" || view === "error" ? null : view === "empty" ? (
        <ApprovalsEmpty t={t} />
      ) : (
        /* Approval queue */
        <div className="bv-stagger" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {approvals.map((a) => (
            <div
              key={a.id}
              className="bv-glass bv-pulse-glow"
              style={{
                padding: "22px",
                borderColor: "rgba(255,122,26,0.35)",
                background: "linear-gradient(135deg, rgba(255,122,26,0.06) 0%, transparent 60%)",
              }}
            >
              {/* Top row: agent who + urgent tag */}
              <div className="flex items-center gap-2 mb-3">
                <span className="bv-dot bv-running bv-ping" />
                <span
                  className="bv-mono"
                  style={{ color: "var(--bv-status-running)", fontSize: 12 }}
                >
                  {a.run?.pipeline?.company?.name ?? t("app.approvals.unknownCompany")}
                </span>
                <span
                  className="bv-pill bv-pill-amber ml-auto"
                  style={{ fontSize: 10 }}
                >{uiText("mc3f685eba544")}</span>
              </div>

              {/* What / why */}
              <p
                className="bv-title mb-1"
                style={{ fontSize: 17 }}
              >
                {approvalTitle(a, t)}
              </p>

              {/* Details row: amount + run link */}
              <div className="flex items-baseline gap-4 my-3">
                {a.amountUsd != null && (
                  <span
                    className="bv-numeric"
                    style={{
                      fontSize: 32,
                      color: "var(--bv-status-running)",
                      lineHeight: 1,
                    }}
                  >
                    {displayFormat.usd(a.amountUsd)}
                  </span>
                )}
                <a
                  href={`/runs/${a.runId}`}
                  className="bv-mono"
                  style={{
                    color: "var(--color-primary)",
                    textDecoration: "none",
                    fontSize: 12,
                  }}
                >
                  ↗ {a.runId?.slice(0, 8)}
                </a>
                <span className="bv-caption" style={{ marginInlineStart: "auto" }}>
                  {waitingLines(a, when, t)?.map((line) => <span key={line} style={{ display: "block" }}>{line}</span>) ?? when(a.createdAt)}
                </span>
              </div>

              {/* Draft artifact (D5) — review the actual generated content before
                  deciding. Only present for content approvals; spend approvals
                  (amountUsd above) render without it. */}
              {ownContent(a.artifact) && <ArtifactCard artifact={a.artifact} t={t} />}
              <ApprovalReading approval={a} t={t} />

              {a.type === "INPUT" && !contentCut(a) && (
                <div className="mb-4">
                  <label htmlFor={`answer-${a.id}`} className="bv-caption" style={{ display: "block", marginBottom: 4 }}>{t("app.inbox.answerLabel")}</label>
                  <textarea
                    id={`answer-${a.id}`}
                    data-testid="approval-answer"
                    value={answers[a.id] ?? ""}
                    onChange={(e) => setAnswers((m) => ({ ...m, [a.id]: e.target.value }))}
                    maxLength={4000}
                    rows={3}
                    style={{ width: "100%", padding: "6px 10px", borderRadius: 10, fontSize: 16, background: "var(--color-surface)", color: "var(--color-on-surface)", border: "1px solid var(--color-surface-container-highest)" }}
                  />
                </div>
              )}

              {needsStopReason(a) && !contentCut(a) && (
                <div className="mb-4">
                  <label htmlFor={`stop-reason-${a.id}`} className="bv-caption" style={{ display: "block", marginBottom: 4 }}>{t("app.inbox.stopReason")}</label>
                  <textarea
                    id={`stop-reason-${a.id}`}
                    data-testid="approval-stop-reason"
                    value={answers[a.id] ?? ""}
                    onChange={(e) => setAnswers((m) => ({ ...m, [a.id]: e.target.value }))}
                    maxLength={500}
                    rows={2}
                    style={{ width: "100%", padding: "6px 10px", borderRadius: 10, fontSize: 16, background: "var(--color-surface)", color: "var(--color-on-surface)", border: "1px solid var(--color-surface-container-highest)" }}
                  />
                </div>
              )}

              {look?.id === a.id && <p role="alert" className="bv-caption mb-4" style={{ color: "var(--bv-status-failed)" }}>{look!.text}</p>}

              {/* Divider */}
              <div className="bv-divider mb-4" />

              {/* Actions */}
              <div className="flex flex-wrap items-center gap-3">
                {!contentCut(a) && <button
                  onClick={() => { noteRef.current = a.type === "INPUT" || needsStopReason(a) ? (answers[a.id] ?? "").trim() : undefined; return decide(a.id, "APPROVED"); }}
                  disabled={loading || ((a.type === "INPUT" || needsStopReason(a)) && !(answers[a.id] ?? "").trim())}
                  className="bv-btn bv-btn-primary bv-btn-sm whitespace-nowrap"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 15 }}>
                    check
                  </span>
                  {t("app.approvals.approve")}
                  {a.amountUsd != null && (
                    <span style={{ opacity: 0.85 }}>
                      &nbsp;{displayFormat.usd(a.amountUsd)}
                    </span>
                  )}
                </button>}
                <button
                  onClick={() => { noteRef.current = undefined; return decide(a.id, "REJECTED"); }}
                  disabled={loading}
                  className="bv-btn bv-btn-danger bv-btn-sm whitespace-nowrap"
                >
                  <span className="material-symbols-outlined" style={{ fontSize: 15 }}>
                    close
                  </span>
                  {t("app.approvals.reject")}
                </button>
                <span className="bv-micro ml-auto">
                  {t("app.approvals.runLabel")} {a.runId?.slice(0, 8)}
                </span>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/* ── Draft-artifact card (D5) ──────────────────────────────────────────────
 * Lindy's signature move: when an approval is about generated CONTENT, show the
 * real draft — subject bold, body in a scrollable mono block — so the operator
 * reviews the work, not just a one-line summary, before approving/rejecting. */
export interface ApprovalArtifact {
  kind: "email" | "social_post" | "message" | "content";
  title?: string;
  body: string;
  source: "draft" | "action";
  /** Only the latest draft of the company: it may belong to something else, so it is not shown as the content. */
  guessed?: boolean;
  cut?: boolean;
  shows?: string[];
}

const ARTIFACT_ICON: Record<ApprovalArtifact["kind"], string> = {
  email: "mail",
  social_post: "campaign",
  message: "forum",
  content: "draft",
};

export function ArtifactCard({
  artifact,
  t,
}: {
  artifact: ApprovalArtifact;
  t: ReturnType<typeof useTranslations>;
}) {
  const kindLabel = t(`app.approvals.artifactKind.${artifact.kind}`);
  return (
    <div
      className="my-4 rounded-xl overflow-hidden"
      style={{
        border: "1px solid rgba(96,165,250,0.18)",
        background: "rgba(59,130,246,0.04)",
      }}
    >
      {/* Header: kind + "AI-generated" honesty label */}
      <div
        className="flex items-center gap-2 px-3.5 py-2.5"
        style={{ borderBottom: "1px solid rgba(96,165,250,0.12)" }}
      >
        <span className="material-symbols-outlined" style={{ fontSize: 16, color: "var(--color-primary)" }}>
          {ARTIFACT_ICON[artifact.kind]}
        </span>
        <span className="bv-micro" style={{ color: "var(--color-primary)", letterSpacing: 0 }}>
          {kindLabel}
        </span>
        <span
          className="bv-pill bv-pill-muted ml-auto"
          style={{ fontSize: 9, textTransform: "uppercase", letterSpacing: "0.06em" }}
        >
          {t("app.approvals.artifactAiLabel")}
        </span>
      </div>

      {/* Subject / title — bold */}
      {artifact.title && (
        <div
          className="px-3.5 pt-3"
          style={{
            fontWeight: 600,
            fontSize: 14,
            color: "var(--color-on-surface)",
          }}
        >
          {artifact.title}
        </div>
      )}

      {/* Body — scrollable, monospace, preserves line breaks */}
      <pre
        className="bv-mono px-3.5 py-3 m-0"
        style={{
          fontSize: 12.5,
          lineHeight: 1.55,
          color: "var(--color-on-surface-variant)",
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          maxHeight: 260,
          overflowY: "auto",
        }}
      >
        {artifact.body}
      </pre>
    </div>
  );
}
