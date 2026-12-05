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

/** Sekme görünürlüğü (tarayıcıda `document.visibilityState`); testte sahte verilir. */
export interface Visibility { isVisible(): boolean; subscribe(onChange: () => void): () => void }

/** Yoklama yalnız bayrak AÇIK ve oturum VARKEN başlar; bayrak KAPALIyken HİÇ istek atılmaz (uç sunucuda bayrakla kapalı değildir). */
export function shouldPoll(enabled: boolean, token: string | null): boolean {
  return enabled && Boolean(token);
}

/** Tarayıcı görünürlüğü; `document` yoksa (SSR) hep görünür sayılır. */
export function documentVisibility(): Visibility {
  return {
    isVisible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
    subscribe: (onChange) => {
      if (typeof document === "undefined") return () => {};
      document.addEventListener("visibilitychange", onChange);
      return () => document.removeEventListener("visibilitychange", onChange);
    },
  };
}

/**
 * Hemen yükler, her `intervalMs`'de yeniler. Sıklık sınırı (uç sunucuda kapatılamaz, istemci kısar):
 *  - sekme GİZLİyken aralık tikleri istek atmaz; görünür olunca, son istekten en az `minGapMs` geçtiyse bir kez yeniler;
 *  - görünürlük olayları (odak fırtınası) `minGapMs`'den sık istek üretmez;
 *  - elle `refresh()` (Try again) sınırsız çalışır (kullanıcı eylemi).
 * Eski yanıt yeni yanıtı ezmez (sıra numarası); `stop()` sonrası gelen yanıt yok sayılır.
 * Durum `onState(prev => next)` ile verilir (React `setState` ile doğrudan uyumlu).
 */
export function startWaitingPoll(deps: {
  fetchCounts: (signal: AbortSignal) => Promise<unknown>;
  onState: (update: (prev: WaitingState) => WaitingState) => void;
  intervalMs: number;
  minGapMs?: number;
  /** Tek isteğin üst süresi; aşılırsa istek iptal edilir ve durum "hata" olur ("yükleniyor"da takılma yok). */
  timeoutMs?: number;
  visibility?: Visibility;
  now?: () => number;
}): WaitingPoll {
  const minGapMs = deps.minGapMs ?? 0;
  const visibility = deps.visibility;
  const now = deps.now ?? Date.now;
  let seq = 0;
  let stopped = false;
  let lastAt = Number.NEGATIVE_INFINITY;
  const inflight = new Map<AbortController, ReturnType<typeof setTimeout> | null>();
  const request = () => {
    if (stopped) return;
    lastAt = now();
    const mine = ++seq;
    const controller = new AbortController();
    const fail = () => {
      if (stopped || mine !== seq) return;
      deps.onState((prev) => nextWaitingState(prev, { ok: false }));
    };
    const timer = deps.timeoutMs && deps.timeoutMs > 0
      ? setTimeout(() => { controller.abort(); fail(); }, deps.timeoutMs)
      : null;
    inflight.set(controller, timer);
    const settle = () => { if (timer) clearTimeout(timer); inflight.delete(controller); };
    deps.fetchCounts(controller.signal).then(
      (raw) => {
        settle();
        if (stopped || mine !== seq) return;
        const summary = parseWaitingCount(raw);
        deps.onState((prev) => nextWaitingState(prev, summary ? { ok: true, summary } : { ok: false }));
      },
      () => { settle(); fail(); },
    );
  };
  const guarded = () => {
    if (visibility && !visibility.isVisible()) return;
    if (now() - lastAt < minGapMs) return;
    request();
  };
  request();
  const timer = setInterval(guarded, deps.intervalMs);
  const unsubscribe = visibility ? visibility.subscribe(guarded) : () => {};
  return { refresh: request, stop: () => { stopped = true; seq++; clearInterval(timer); unsubscribe(); for (const [c, t] of inflight) { if (t) clearTimeout(t); c.abort(); } inflight.clear(); } };
}

/**
 * Oturum için yoklamayı başlatan TEK karar noktası (sağlayıcı bunu çağırır). Bayrak KAPALI ya da oturum yokken `null`:
 * hiç istek atılmaz, zamanlayıcı/dinleyici kurulmaz (uç sunucuda bayrakla kapalı değildir; kilit davranış testindedir).
 */
export function startForSession(deps: {
  enabled: boolean; token: string | null;
  fetchCounts: (token: string, signal: AbortSignal) => Promise<unknown>;
  onState: (update: (prev: WaitingState) => WaitingState) => void;
  intervalMs: number; minGapMs: number; timeoutMs: number; visibility?: Visibility; now?: () => number;
}): WaitingPoll | null {
  if (!shouldPoll(deps.enabled, deps.token)) return null;
  const token = deps.token as string;
  return startWaitingPoll({
    fetchCounts: (signal) => deps.fetchCounts(token, signal), onState: deps.onState,
    intervalMs: deps.intervalMs, minGapMs: deps.minGapMs, timeoutMs: deps.timeoutMs, visibility: deps.visibility, now: deps.now,
  });
}
