/** BRA-P0-04e — onay kararı / makbuz / gönderim sonuçlarının saf sınıflandırması. */
import type { ApprovalDecision, ApprovalDecisionOutcome } from "./approvalDecision";
import type { YesOutcome } from "./approvalOpen";

/**
 * ENT-10: the review the list pins to a waiting n8n or Make control. The server accepts an approval only with exactly these
 * values back; it leaves them out for everybody but the person whose authority the control runs on.
 */
export interface ControlReview {
  approvalId: string; runId: string; userId: string; connectionId: string; targetId: string;
  action: "PAUSE" | "RESUME" | "RETRY" | "STOP"; revision: string;
}
type Card = { type?: string | null; controlReview?: ControlReview | null };

/** Only an approval carries the review: the server refuses a rejection that has one. */
export const reviewToSend = (a: Card | undefined, decision: ApprovalDecision): ControlReview | undefined =>
  decision === "APPROVED" && a?.type === "EXTERNAL_CONTROL" ? a.controlReview ?? undefined : undefined;

/** Stopping a live execution needs a written reason (OTO-03). */
export const needsStopReason = (a: Card): boolean => reviewToSend(a, "APPROVED")?.action === "STOP";

/** Make repeats an old execution on the scenario as it is today; the person has to know that before saying yes (OTO-03). */
export const isMakeReplay = (a: Card & { description?: string | null }): boolean =>
  reviewToSend(a, "APPROVED")?.action === "RETRY" && !!a.description?.startsWith("RETRY MAKE ");

/** 409 on deciding a control that nobody else decided: it expired, changed or is not this person's to approve. */
export function controlRefused(a: Card | undefined, err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown } | null;
  return a?.type === "EXTERNAL_CONTROL" && e?.status === 409 && e.code === "CONTROL_REFUSED";
}

export type DecisionResult =
  | { kind: "ok" }
  | { kind: "controlRefused" } // 409: this control's approval was not accepted; nobody decided it
  | { kind: "claimFailed" }   // karar KAYDEDİLDİ ama devir alınamadı: koşu FAILED kalabilir
  | { kind: "forbidden" }     // approval:decide yok (403)
  | { kind: "seat" }          // 403: a yes to a takeover needs a Team seat (EK4-04); the card stays open
  | { kind: "takenBack" }     // 409: the outside program withdrew its ask; nobody decided it
  | { kind: "stale" }         // 404/409: başkası karar verdi / değişti → liste yenilenmeli
  | { kind: "error" };

/** Karar hatasını sınıflar (403 yetki, 404/409 bayat, diğer genel). Paylaşımlı: inbox ve onay sayfaları. */
export function decisionErrorKind(err: unknown): "forbidden" | "seat" | "takenBack" | "stale" | "error" {
  const { status, code } = (err ?? {}) as { status?: unknown; code?: unknown };
  if (status === 409 && (code === "RUN_NOT_READY" || code === "RUN_BUDGET_UNREADABLE")) return "error"; // not saved, nobody decided: send it again
  if (status === 409 && code === "APPROVAL_TAKEN_BACK") return "takenBack";
  if (status === 403) return code === "SEAT_REQUIRED" ? "seat" : "forbidden";
  if (status === 404 || status === 409) return "stale";
  return "error";
}

/** `look` (`lib/approvalOpen.ts`): nothing was sent, the card is to be read again. */
export async function decideResult<C extends Card = Card>(
  send: () => Promise<ApprovalDecisionOutcome | YesOutcome<C, ApprovalDecisionOutcome>>, a?: Card,
): Promise<DecisionResult | Extract<YesOutcome<C, never>, { kind: "look" }>> {
  try {
    const answer = await send();
    if ("kind" in answer && answer.kind === "look") return answer;
    const r = "kind" in answer ? answer.result : answer;
    return r.claimFailed === true ? { kind: "claimFailed" } : { kind: "ok" };
  } catch (err) {
    return { kind: controlRefused(a, err) ? "controlRefused" : decisionErrorKind(err) };
  }
}

export function decisionMessageKey(k: DecisionResult["kind"] | "look"): string | null {
  switch (k) {
    case "forbidden": return "app.inbox.approvalForbidden";
    case "seat": return "surface.error.seat";
    case "takenBack": return "app.inbox.takenBack";
    case "stale": return "app.inbox.approvalConflict";
    case "controlRefused": return "app.inbox.controlRefused";
    case "error": return "app.inbox.approvalFailed";
    default: return null;
  }
}

/** Karar sonrası listeler yenilenmeli mi? (403/genel hatada kart olduğu gibi kalır.) */
export const refreshesLists = (k: DecisionResult["kind"] | "look") => k === "ok" || k === "claimFailed" || k === "stale" || k === "takenBack" || k === "controlRefused";

/** Makbuz: yalnız sunucunun `receipt_not_found` 404'ü "makbuz yok"; koşu bulunamadı vb. hata. */
export function receiptFailureKind(err: unknown): "none" | "error" {
  const e = err as { status?: unknown; message?: unknown } | null;
  return e && e.status === 404 && e.message === "receipt_not_found" ? "none" : "error";
}

/** Gönderim: başarıda ok (çağıran metni siler), hatada err (metin korunur). */
export async function trySend(fn: () => Promise<unknown>): Promise<{ ok: true; value?: unknown } | { ok: false; err: unknown }> {
  try { return { ok: true, value: await fn() }; } catch (err) { return { ok: false, err }; }
}

/** ENT-10: a stop names the approved controls it came too late for (`alreadySent`); a request that may have left is not recalled. */
export function actionOkKey(answer: unknown): string {
  const sent = (answer as { alreadySent?: unknown } | null | undefined)?.alreadySent;
  return Array.isArray(sent) && sent.length > 0 ? "app.inbox.stopAlreadySent" : "app.inbox.actionOk";
}
