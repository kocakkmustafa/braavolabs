/**
 * BRA-240 — "Beni bekleyenler" saf mantığı (I/O yok). Kapsam (Yönetim onayı 2026-12-05): bekleyen onaylar + duraklayan koşular
 * + takılan/başarısız koşular (son 24 saat). Taslaklar sonra.
 * PR-B2'den beri kesin sayılar sunucudan gelir (`GET /inbox/waiting-count`, `waiting-count.ts`): PR-A'daki istemci tarafı
 * "N+" / "100+" alt sınır mantığı (sayfa kırpması, 100 satır tavanı) gereksiz kaldı ve kaldırıldı.
 */
import type { InboxBucket } from "@ai-company-os/core";

/** Sunucu "takılan" sayısının penceresi (saat). Etiket metni ("last 24 h") buna bağlıdır; sunucu başka pencere söylerse yanıt hata sayılır. */
export const WAITING_WINDOW_HOURS = 24;

export interface WaitingSummary { approvals: number; stuck: number }

export function waitingTotal(summary: WaitingSummary): number {
  return summary.approvals + summary.stuck;
}

/** "Hiçbir şey beklemiyor" yalnız her iki kesin sayı sıfırken söylenir. */
export function nothingWaiting(summary: WaitingSummary): boolean {
  return waitingTotal(summary) === 0;
}

/** Şeritteki bir sayıya basılınca ya da `/approvals` yönlenince açılacak sekme. */
export function jumpTab(kind: "approvals" | "stuck"): InboxBucket {
  return kind === "approvals" ? "needs_approval" : "stuck";
}

/** `?bucket=` değeri geçerli bir kova değilse null (varsayılan davranış korunur; dış girdi güvenli). */
export function bucketFromQuery(value: string | null | undefined, valid: readonly InboxBucket[]): InboxBucket | null {
  return value && (valid as readonly string[]).includes(value) ? (value as InboxBucket) : null;
}
