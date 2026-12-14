/**
 * BRA-240 — Tek gelen kutusu bayrağı. `/inbox` yalnız `NEXT_PUBLIC_UX_INBOX=1|true` iken "Waiting on you" şeridini sunar ve
 * `/approvals` `/inbox?bucket=needs_approval`a yönlenir; varsayılan KAPALI ve kapalıyken `/inbox` ile `/approvals` bu bilet
 * ÖNCEKİ hâlleriyle (UX_JOBS ve UX_APPROVALS bayraklarına göre) birebir sunulur. Bayrak SUNUCUDA, istek anında okunur:
 * `process.env` nesnesi bütün olarak geçirilir (sabit `process.env.NEXT_PUBLIC_…` erişimi derleme anında gömülür).
 */
export const UX_INBOX_ENV = "NEXT_PUBLIC_UX_INBOX";

export function uxInboxEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env[UX_INBOX_ENV]?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** `/approvals`: bayrak açık VE `?view=classic` yok → `/inbox` onay sekmesine yönlen (eski sayfaya kaçış yolu korunur). */
export function approvalsRedirectsToInbox(enabled: boolean, view: string | string[] | undefined): boolean {
  const v = Array.isArray(view) ? view[0] : view;
  return enabled && v !== "classic";
}
