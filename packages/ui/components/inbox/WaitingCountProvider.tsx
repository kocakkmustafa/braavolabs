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
import { documentVisibility, startForSession, type WaitingState } from "../../lib/ux-inbox/waiting-count";

const REFRESH_MS = 30_000;
/** İstekler arası alt sınır (odak/görünürlük olayları dâhil). */
const MIN_GAP_MS = 10_000;
/** Tek isteğin üst süresi: yavaş sunucuda "yükleniyor"da takılmak yerine hata + "Try again" gösterilir. */
const TIMEOUT_MS = 15_000;
const LOADING: WaitingState = { status: "loading" };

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
  // Durum oturum anahtarıyla etiketlenir: anahtar değişince (kiracı/oturum) eski sayı İLK render'dan itibaren görünmez,
  // efekt çalışmasını beklemez (bayat sayı bir kare bile sızmaz).
  const sessionKey = `${token ?? ""}|${revision}|${tenantId ?? ""}`;
  const [slot, setSlot] = useState<{ key: string; state: WaitingState }>({ key: sessionKey, state: LOADING });
  const [poll, setPoll] = useState<{ key: string; refresh: () => void } | null>(null);
  const state = slot.key === sessionKey ? slot.state : LOADING;

  useEffect(() => {
    setPoll(null);
    const started = startForSession({
      enabled, token,
      fetchCounts: (t, signal) => api.waitingCount(t, signal),
      onState: (update) => setSlot((prev) => ({ key: sessionKey, state: update(prev.key === sessionKey ? prev.state : LOADING) })),
      intervalMs: REFRESH_MS, minGapMs: MIN_GAP_MS, timeoutMs: TIMEOUT_MS, visibility: documentVisibility(),
    });
    if (!started) return;
    setPoll({ key: sessionKey, refresh: started.refresh });
    return () => started.stop();
  }, [enabled, token, sessionKey]);

  const value = useMemo<WaitingContextValue | null>(
    () => (enabled && token ? { state, refresh: poll && poll.key === sessionKey ? poll.refresh : () => {} } : null),
    [enabled, token, state, poll, sessionKey],
  );
  return <WaitingContext.Provider value={value}>{children}</WaitingContext.Provider>;
}
