"use client";
/**
 * BRA-240 — "Waiting on you" şeridi (bayrak `NEXT_PUBLIC_UX_INBOX`; yalnız `JobsInbox waitingStrip` ile). Yeni karar arayüzü YOK:
 * bekleyen onay sayısı ve son 24 saatte takılan/başarısız iş sayısı, ilgili sekmeye geçen düğmelerdir; kararlar var olan onay
 * kovasında verilir. PR-B2'den beri sayılar zil ve kenar çubuğuyla AYNI kaynaktan gelir (`WaitingCountProvider`, sunucu
 * `GET /inbox/waiting-count`: kesin sayı, "N+" yok). Hata asla boş görünmez.
 * Veri (sağlayıcı) ve görünüm (`WaitingView`, saf) ayrıdır; görünüm statik işaretlemeyle sınanır.
 */
import { useTranslations } from "next-intl";
import type { InboxBucket } from "@ai-company-os/core";
import { jumpTab, nothingWaiting } from "../../lib/ux-inbox/waiting";
import type { WaitingState } from "../../lib/ux-inbox/waiting-count";
import { useWaiting } from "./WaitingCountProvider";
import type { T } from "./InboxParts";

export type { WaitingState };
const pill: React.CSSProperties = {
  minHeight: 44, padding: "8px 16px", borderRadius: 999, fontWeight: 600, cursor: "pointer",
  background: "var(--color-surface-container-high)", color: "var(--color-on-surface)", border: "1px solid var(--color-surface-container-highest)",
};

export function WaitingView({ state, t, onJump, onRetry }: { state: WaitingState; t: T; onJump: (bucket: InboxBucket) => void; onRetry: () => void }) {
  const summary = state.status === "ready" ? state.summary : state.status === "error" ? state.last : null;
  return (
    <section data-testid="waiting-strip" aria-labelledby="waiting-strip-h" style={{ marginBottom: 16 }}>
      <h2 id="waiting-strip-h" style={{ fontWeight: 700, marginBottom: 8, color: "var(--color-on-surface)" }}>{t("app.inbox.waitingTitle")}</h2>
      <div role="status" aria-live="polite" style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        {state.status === "loading" && <span style={{ color: "var(--color-on-surface-variant)", fontSize: 13 }}>{t("app.inbox.loading")}</span>}
        {state.status === "ready" && nothingWaiting(state.summary) && <span style={{ color: "var(--color-on-surface-variant)", fontSize: 14 }}>{t("app.inbox.waitingNone")}</span>}
        {summary && summary.approvals > 0 && (
          <button type="button" data-testid="waiting-approvals" style={pill} onClick={() => onJump(jumpTab("approvals"))}>
            {t("app.inbox.waitingApprovals", { count: summary.approvals })}
          </button>
        )}
        {summary && summary.stuck > 0 && (
          <button type="button" data-testid="waiting-stuck" style={pill} onClick={() => onJump(jumpTab("stuck"))}>
            {t("app.inbox.waitingStuck", { count: summary.stuck })}
          </button>
        )}
      </div>
      {state.status === "error" && (
        <p role="alert" style={{ marginTop: 8, color: "var(--color-error)", fontSize: 13 }}>
          {t("app.inbox.waitingError")}{" "}
          <button type="button" data-testid="waiting-retry" onClick={onRetry} style={{ ...pill, minHeight: 32, padding: "2px 10px" }}>{t("app.inbox.retryLoad")}</button>
        </p>
      )}
    </section>
  );
}

export default function WaitingStrip({ onJump }: { onJump: (bucket: InboxBucket) => void }) {
  const t = useTranslations() as unknown as T;
  const waiting = useWaiting();
  // Sağlayıcı yoksa "yükleniyor" göster: sessiz boş yok (bayrak AÇIKken sağlayıcı AuthLayout'tadır).
  return <WaitingView state={waiting?.state ?? { status: "loading" }} t={t} onJump={onJump} onRetry={waiting?.refresh ?? (() => {})} />;
}
