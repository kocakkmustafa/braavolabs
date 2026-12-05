/**
 * BRA-240 PR-B2 — sunucudan gelen "beni bekleyenler" sayısı (`GET /inbox/waiting-count`; tüm şirketler, kiracı çapında).
 * Zil, kenar çubuğu rozeti ve gelen kutusu şeridi AYNI sayıyı bu modülün yoklayıcısından okur (tek istek). Saf mantık + yoklama
 * denetleyicisi (React yok); bağlam sağlayıcısı `components/inbox/WaitingCountProvider.tsx`.
 */
import { WAITING_WINDOW_HOURS, type WaitingSummary } from "./waiting";

export type WaitingState = { status: "loading" } | { status: "error"; last: WaitingSummary | null } | { status: "ready"; summary: WaitingSummary };
export type WaitingOutcome = { ok: true; summary: WaitingSummary } | { ok: false };

/** Makul üst sınır: bunun üstü bozuk gövde sayılır (yanlış büyük sayı göstermektense hata göster). */
const MAX_COUNT = 1_000_000_000;

function count(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_COUNT ? v : null;
}

/**
 * Yanıt gövdesini savunmacı ayrıştırır. Bozuk/eksik → null (çağıran HATA gösterir, asla sessiz sıfır).
 * `stuckWindowHours` 24 değilse null: "son 24 saat" etiketi yalan söylemesin.
 */
export function parseWaitingCount(raw: unknown): WaitingSummary | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const approvals = count(o.approvals);
  const stuck = count(o.stuck);
  if (approvals === null || stuck === null || o.stuckWindowHours !== WAITING_WINDOW_HOURS) return null;
  return { approvals, stuck };
}

/** Rozet metni: 0 → rozet yok (null); 1..9 düz; 10 ve üstü "9+" (zilin eski üst sınırı). Sayı biçimi çağıranda yerelleştirilir. */
export function badgeText(total: number, locale: string, format: (n: number, locale: string) => string = (n) => String(n)): string | null {
  if (!(total > 0)) return null;
  return total > 9 ? `${format(9, locale)}+` : format(total, locale);
}

export function nextWaitingState(prev: WaitingState, outcome: WaitingOutcome): WaitingState {
  if (outcome.ok) return { status: "ready", summary: outcome.summary };
  return { status: "error", last: prev.status === "ready" ? prev.summary : prev.status === "error" ? prev.last : null };
}

export interface WaitingPoll { refresh(): void; stop(): void }

/**
 * Hemen yükler, her `intervalMs`'de yeniler. Eski yanıt yeni yanıtı ezmez (sıra numarası); `stop()` sonrası gelen yanıt yok sayılır.
 * Durum `onState(prev => next)` ile verilir (React `setState` ile doğrudan uyumlu).
 */
export function startWaitingPoll(deps: {
  fetchCounts: () => Promise<unknown>;
  onState: (update: (prev: WaitingState) => WaitingState) => void;
  intervalMs: number;
}): WaitingPoll {
  let seq = 0;
  let stopped = false;
  const refresh = () => {
    if (stopped) return;
    const mine = ++seq;
    deps.fetchCounts().then(
      (raw) => {
        if (stopped || mine !== seq) return;
        const summary = parseWaitingCount(raw);
        deps.onState((prev) => nextWaitingState(prev, summary ? { ok: true, summary } : { ok: false }));
      },
      () => {
        if (stopped || mine !== seq) return;
        deps.onState((prev) => nextWaitingState(prev, { ok: false }));
      },
    );
  };
  refresh();
  const timer = setInterval(refresh, deps.intervalMs);
  return { refresh, stop: () => { stopped = true; seq++; clearInterval(timer); } };
}
