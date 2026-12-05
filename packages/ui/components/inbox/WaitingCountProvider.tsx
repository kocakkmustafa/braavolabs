"use client";
/**
 * BRA-240 PR-B2 — "beni bekleyenler" sayısının tek kaynağı (bayrak `NEXT_PUBLIC_UX_INBOX`). Zil, kenar çubuğu rozeti ve gelen
 * kutusu şeridi aynı yoklamayı paylaşır: tek istek (`GET /inbox/waiting-count`, 30 sn), tek sayı. Bayrak KAPALIyken (`enabled`
 * false) hiç istek atılmaz ve bağlam `null` kalır; tüketiciler eski davranışlarını korur.
 * Oturum (token, revizyon, kiracı) değişince yoklama yeniden başlar ve durum "yükleniyor"a döner: eski oturumun sayısı sızmaz.
 */
import { createContext, useContext, useEffect, useMemo, useState } from "react";
import { api } from "../../lib/api";
import { useAppStore } from "../../lib/store";
import { documentVisibility, shouldPoll, startWaitingPoll, type WaitingState } from "../../lib/ux-inbox/waiting-count";

const REFRESH_MS = 30_000;
/** İstekler arası alt sınır (odak/görünürlük olayları dâhil). */
const MIN_GAP_MS = 10_000;

export interface WaitingContextValue { state: WaitingState; refresh: () => void }
const WaitingContext = createContext<WaitingContextValue | null>(null);

/** Bayrak KAPALI ya da sağlayıcı yoksa `null` (tüketici eski davranışını sürdürür). */
export function useWaiting(): WaitingContextValue | null {
  return useContext(WaitingContext);
}

export default function WaitingCountProvider({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const token = useAppStore((s) => s.token);
  const revision = useAppStore((s) => s.sessionRevision);
  const tenantId = useAppStore((s) => s.tenantId);
  const [state, setState] = useState<WaitingState>({ status: "loading" });
  const [poll, setPoll] = useState<{ refresh: () => void } | null>(null);

  useEffect(() => {
    setState({ status: "loading" });
    setPoll(null);
    if (!shouldPoll(enabled, token)) return;
    const controller = new AbortController();
    const started = startWaitingPoll({
      fetchCounts: () => api.waitingCount(token!, controller.signal),
      onState: setState,
      intervalMs: REFRESH_MS,
      minGapMs: MIN_GAP_MS,
      visibility: documentVisibility(),
    });
    setPoll({ refresh: started.refresh });
    return () => { started.stop(); controller.abort(); };
  }, [enabled, token, revision, tenantId]);

  const value = useMemo<WaitingContextValue | null>(
    () => (enabled && token ? { state, refresh: poll?.refresh ?? (() => {}) } : null),
    [enabled, token, state, poll],
  );
  return <WaitingContext.Provider value={value}>{children}</WaitingContext.Provider>;
}
