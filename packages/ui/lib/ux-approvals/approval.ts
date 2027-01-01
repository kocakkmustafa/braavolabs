/** BRA-UX-05i — onay merkezi saf yardımcıları (jsdom'suz test edilir). Kaynak yoksa (null) "Bilgi yok"; ASLA uydurulmaz. */

import { ownContent } from "../approvalReading";
import type { ControlReview } from "../inboxActions";

export type ApprovalRisk = "low" | "medium" | "high";

export interface CenterDetails {
  risk: ApprovalRisk | null;
  permissions: string[] | null;
  dataTransfer: string[] | null;
  reversible: boolean | null;
}

export interface CenterApproval {
  id: string;
  runId?: string;
  type?: string | null;
  description: string;
  /** Prisma Decimal(10,2) JSON'da METİN ("12.50") gelebilir; her kullanım `parseAmount` ile okunur. */
  amountUsd?: number | string | null;
  createdAt?: string;
  metadata?: { toolName?: unknown } | null;
  details?: Partial<CenterDetails> | null;
  artifact?: { kind: "email" | "social_post" | "message" | "content"; title?: string; body: string; source: "draft" | "action"; guessed?: boolean; cut?: boolean; shows?: string[]; mediaId?: string } | null;
  /** `lib/approvalReading.ts`: the agent's words of a sandbox escape; a question that is longer than what was sent. */
  additionalText?: string | null;
  descriptionCut?: boolean;
  /** OTO-02: an outside program asks, no agent. */
  outsideAsk?: { program: string; platform: string; text: string } | null;
  /** ENT-10: a pinned n8n or Make control; sent back unchanged with the approval. */
  controlReview?: ControlReview | null;
  /** OTO-02 (`lib/approvalOpen.ts`): waits until a person decides; the value of the card as shown; why only a no is possible. */
  openEnded?: boolean;
  shown?: string;
  onlyNo?: string;
  expiresAt?: string | null;
  run?: { pipeline?: { name?: string | null; company?: { name?: string | null } | null } | null } | null;
}

const RISKS: readonly string[] = ["low", "medium", "high"];

/** API `details`'ı (eski onayda yok/null) kapalı şemaya indirir; beklenmeyen şekil null olur. */
export function readDetails(a: Pick<CenterApproval, "details">): CenterDetails {
  const d = a.details && typeof a.details === "object" ? a.details : {};
  const list = (v: unknown): string[] | null => {
    if (!Array.isArray(v)) return null;
    const out = v.filter((x): x is string => typeof x === "string" && x.trim() !== "");
    return out.length ? out : null;
  };
  // The server's sentence has words of one language: the fields behind it say the same to everybody.
  const s = (d as { dataTransferStructured?: unknown }).dataTransferStructured as Record<string, unknown> | null | undefined;
  const pair = (a: unknown, b: unknown, between: string) => typeof a === "string" && a ? [typeof b === "string" && b ? a + between + b : a] : null;
  const fields = s?.kind === "input_fields" ? list(s.fields) : null;
  const structured = fields ? [fields.join(", ")] : s?.kind === "external_control" ? pair(s.connectionId, s.targetId, " · ")
    : s?.kind === "handoff" ? pair(s.provider, s.model, " / ") : null;
  return {
    risk: typeof d.risk === "string" && RISKS.includes(d.risk) ? (d.risk as ApprovalRisk) : null,
    permissions: list(d.permissions),
    dataTransfer: structured ?? list(d.dataTransfer),
    reversible: typeof d.reversible === "boolean" ? d.reversible : null,
  };
}

export function toolName(a: Pick<CenterApproval, "metadata">): string | null {
  const n = a.metadata?.toolName;
  return typeof n === "string" && n.trim() ? n.trim() : null;
}

/** Tutar: sonlu ≥0 sayı ya da yalnız rakam[.rakam] metni ("12.50"); diğer her şey null (uydurma yok). */
export function parseAmount(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) && v >= 0 ? v : null;
  if (typeof v !== "string" || !/^\s*\d+(\.\d+)?\s*$/.test(v)) return null; // "0x10", "1e3", "-1", "12,50", "" → null
  const n = Number(v.trim());
  return Number.isFinite(n) ? n : null;
}

/** Tehlikeli = para (`amountUsd > 0`) VEYA yüksek risk VEYA geri alınamaz (`reversible === false`). null "tehlikesiz" demek DEĞİL ama uydurma da yok. */
export function isDangerous(a: Pick<CenterApproval, "amountUsd" | "details">): boolean {
  const d = readDetails(a);
  // Fail-closed: tutar VAR (null/undefined değil) ama okunamıyorsa ("12,50", nesne, "abc") bilinmeyen para riski → tehlikeli.
  const present = a.amountUsd !== null && a.amountUsd !== undefined;
  const amount = parseAmount(a.amountUsd);
  return (present && amount === null) || (amount ?? 0) > 0 || d.risk === "high" || d.reversible === false;
}

/** Onay cümlesi eşleşmesi: büyük/küçük harf ve baştaki/sondaki boşluk duyarsız (iç boşluklar tek boşluğa indirilir). */
export function phraseMatches(input: string, phrase: string, locale?: string): boolean {
  // A keyboard may write the other apostrophe.
  const norm = (s: string) => s.normalize("NFC").replace(/[\u2018\u2019]/g, "'").trim().replace(/\s+/g, " ").toLocaleLowerCase(locale).normalize("NFC");
  const want = norm(phrase);
  return want !== "" && norm(input) === want;
}

/** What a person types as the yes: "sending" only where the message to be sent is on the card. Checked here alone, never sent. */
export const phraseKey = (a: Pick<CenterApproval, "artifact">): string => {
  const kind = ownContent(a.artifact)?.kind;
  return `app.approvalCenter.danger.${kind === "email" || kind === "message" || kind === "social_post" ? "phrase" : "phraseAction"}`;
};

/** "Onayla" açık mı: tehlikesizde her zaman; tehlikelide cümle eşleşince. */
export function canApprove(dangerous: boolean, typed: string, phrase: string, locale?: string): boolean {
  return !dangerous || phraseMatches(typed, phrase, locale);
}

/** Geri alma etiketi için i18n anahtarı (`app.approvalCenter.*` altı). */
export function reversibleKey(reversible: boolean | null): "reversibleYes" | "reversibleNo" | "unknown" {
  return reversible === true ? "reversibleYes" : reversible === false ? "reversibleNo" : "unknown";
}

/** Boş/yok değer "Bilgi yok" anahtarına düşer; dolu metin aynen döner. */
export function textOrUnknown(value: string | string[] | null | undefined): { text: string } | { unknown: true } {
  const v = Array.isArray(value) ? value.join(", ") : value;
  return typeof v === "string" && v.trim() ? { text: v.trim() } : { unknown: true };
}

/** `decide` notu: boşsa hiç gönderilmez (mevcut `note` alanı; uydurma alan yok). */
export function decisionNote(reason: string): string | undefined {
  const r = reason.trim();
  return r ? r : undefined;
}
