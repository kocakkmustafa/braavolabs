export type ApprovalType = "SPEND" | "INPUT" | "EXTERNAL_CONTROL" | "HANDOFF" | "SANDBOX_ESCAPE" | "OUTSIDE_ASK";
export type ApprovalStatus = "PENDING" | "APPROVED" | "REJECTED" | "EXPIRED";

export interface CreateApprovalInput {
  runId: string;
  type: ApprovalType;
  description: string;
  amountUsd?: number;
  metadata?: Record<string, unknown>;
  expiresAt?: Date;
}

export interface DecideApprovalInput {
  approvalId: string;
  decision: "APPROVED" | "REJECTED";
  decidedBy: string;
}

/**
 * BRA-UX-API-01 — GET /approvals yanıtındaki OPSİYONEL ek alan (eski istemciler kırılmaz).
 * Kapalı şema; kaynak olmayan alan null döner (bkz. DECISIONS.md ADR-0003 BRA-UX-API-01 notu).
 */
export type ApprovalRisk = "low" | "medium" | "high";

/** Yapılandırılmış veri aktarımı: yalnız araç/alan ADLARI ve ham yön değerleri; değer yok. */
export type ApprovalDataTransfer =
  /** `input_fields`: SPEND araç kapısının girdi alanı adları; INPUT (ask_user) onay tipiyle ilgisi YOK. */
  | { kind: "input_fields"; tool: string; fields: string[] }
  | { kind: "external_control"; action?: string; connectionId: string; targetId?: string }
  | { kind: "handoff"; provider: string; model?: string }
  /** SANDBOX_ESCAPE: metadata-derived (kind + masked target + policy code); never the free-text description. */
  | { kind: "sandbox_escape"; escapeKind: string; target: string; reasonCode: string };

export interface ApprovalDetails {
  risk: ApprovalRisk | null;
  /** İstenen yetki/araç kapsamı. */
  permissions: string[] | null;
  /** Hangi veri nereye (alan adları; değer yok). */
  dataTransfer: string[] | null;
  /**
   * BRA-UX-API-07 — `dataTransfer` ile AYNI bilgi, metinsiz (istemci yerelleştirir). Yalnız
   * `dataTransfer` üretilebilen durumda bulunur; yoksa alan hiç yer almaz (eski şekil birebir).
   */
  dataTransferStructured?: ApprovalDataTransfer;
  /** How many input fields of the pending call are named nowhere (too many, or a name that looks like a secret). Absent: none. */
  unlistedFields?: number;
  /** Geri alınabilirlik; bugün hiçbir kaynakta kayıtlı değil → her zaman null. */
  reversible: boolean | null;
}

export interface ApprovalListItemExtras {
  details?: ApprovalDetails;
}
