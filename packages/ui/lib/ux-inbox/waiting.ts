/**
 * BRA-240 — "Beni bekleyenler" saf mantığı (I/O yok). Kapsam (Yönetim onayı 2026-12-05): bekleyen onaylar + duraklayan koşular
 * + takılan/başarısız koşular (son 24 saat). Taslaklar sonra. Kova hesabı sunucudadır (`GET /runs?bucket=stuck`); burada yalnız
 * "son 24 saat" süzgeci ve hangi sekmenin açılacağı kararı var.
 */
import type { InboxBucket } from "@ai-company-os/core";
import type { InboxRun } from "../inbox";

export const STUCK_WINDOW_MS = 24 * 60 * 60 * 1000;

/** `stuckMore`: takılan kovasının sonraki sayfası var → `stuck` kesin sayı değil, "en az" (alt sınır). Sunucudan kesin sayı PR-B'de. */
export interface WaitingSummary { approvals: number; stuck: number; stuckMore?: boolean; approvalsMore?: boolean }

/** Sunucunun sayfasız onay listesi en çok bu kadar satır döner (`api/src/lib/list-cap.ts` MAX_LIST_ROWS; kesilirse `X-Result-Truncated`). */
export const APPROVALS_LIST_CAP = 100;

/** Liste uzunluğu üst sınıra ulaştıysa gerçek sayı daha büyük olabilir: alt sınırdır ("100+"). */
export function approvalsTruncated(listLength: number): boolean {
  return listLength >= APPROVALS_LIST_CAP;
}

/** Onay sayısı etiketi: kesin ise "3", alt sınır ise "100+" (takılanla aynı biçim). */
export function approvalsCountLabel(summary: WaitingSummary): string {
  return summary.approvalsMore ? `${summary.approvals}+` : String(summary.approvals);
}

/** `stuck` kovasındaki koşulardan son 24 saatte güncellenenler (geçersiz/eksik tarih = dışarıda; uydurma yok). */
export function recentStuck(runs: readonly InboxRun[], now: number): InboxRun[] {
  return runs.filter((run) => {
    const at = Date.parse(run.updatedAt);
    return Number.isFinite(at) && now - at <= STUCK_WINDOW_MS && now - at >= -60_000;
  });
}

export function waitingTotal(summary: WaitingSummary): number {
  return summary.approvals + summary.stuck;
}

/** "Hiçbir şey beklemiyor" yalnız sayı sıfır VE sonraki sayfa yokken söylenir; sonraki sayfa varsa bilinmeyen kalan olabilir. */
export function nothingWaiting(summary: WaitingSummary): boolean {
  return waitingTotal(summary) === 0 && !summary.stuckMore;
}

/** Sayı etiketinin değeri: kesin ise "3", alt sınır ise "3+" (yeni metin gerekmez; mevcut `{count}` anahtarı kullanılır). */
export function stuckCountLabel(summary: WaitingSummary): string {
  return summary.stuckMore ? `${summary.stuck}+` : String(summary.stuck);
}

/** Şeritteki bir sayıya basılınca ya da `/approvals` yönlenince açılacak sekme. */
export function jumpTab(kind: "approvals" | "stuck"): InboxBucket {
  return kind === "approvals" ? "needs_approval" : "stuck";
}

/** `?bucket=` değeri geçerli bir kova değilse null (varsayılan davranış korunur; dış girdi güvenli). */
export function bucketFromQuery(value: string | null | undefined, valid: readonly InboxBucket[]): InboxBucket | null {
  return value && (valid as readonly string[]).includes(value) ? (value as InboxBucket) : null;
}
