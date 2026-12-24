// ONY-09: approved outbound destinations (GET/POST/DELETE /egress-rules).
export const EGRESS_PURPOSES = ["llm", "sso", "external", "connector", "voice", "integration"] as const;
export type EgressPurpose = typeof EGRESS_PURPOSES[number];

export interface EgressRule { id: string; purpose: EgressPurpose; origin: string; pathPrefix: string; methods: string[] }
export interface EgressPending { purpose: EgressPurpose; source: string; url: string; methods: string[]; approvable: boolean }
export interface EgressRulesView { enforced: boolean; canApprove: boolean; rules: EgressRule[]; pending: EgressPending[] }
export interface EgressApproval { purpose: EgressPurpose; url: string; methods?: string[] }

/** The card lives inside the settings page: an answer of another shape must fail this card, not take the page down. */
export function parseEgressView(value: unknown): EgressRulesView {
  const v = value as Partial<EgressRulesView> | null | undefined;
  const lists = Array.isArray(v?.rules) && v.rules.every(r => typeof r?.id === "string" && typeof r.origin === "string" && Array.isArray(r.methods))
    && Array.isArray(v.pending) && v.pending.every(d => typeof d?.url === "string" && Array.isArray(d.methods));
  if (!lists || typeof v?.enforced !== "boolean" || typeof v.canApprove !== "boolean") throw new Error("Unexpected egress rules answer");
  return v as EgressRulesView;
}

/** What failed, as a message key; undefined = use the general failure text. */
export function egressErrorKey(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  switch (code) {
    case "EGRESS_DESTINATION_INVALID": return "errInvalid";
    case "EGRESS_RULE_EXISTS": return "errExists";
    case "EGRESS_RULE_LIMIT": return "errLimit";
    case "EGRESS_RULE_CONFLICT": return "errConflict";
    default: return undefined;
  }
}

/** 404: switched off on this server. 403: not for this role. Either way there is nothing to show. */
export function egressHidden(error: unknown): boolean {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return status === 404 || status === 403;
}
