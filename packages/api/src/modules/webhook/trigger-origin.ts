/**
 * OTO-09 (BRA-518) — trigger origin gate for external events and email.
 *
 * Behind TRIGGER_ORIGIN_GATE (default OFF). When OFF the webhook router keeps
 * its legacy behaviour byte for byte.
 *
 * What a verified delivery on POST /hooks/:companySlug/:event proves: the HTTP
 * sender held this company's webhook secret and signed `${timestamp}.${raw body}`
 * within the 5-minute window (HMAC-SHA256). It proves NOTHING about who wrote
 * the content carried inside. For email that difference is the whole point: a
 * relay (SendGrid, Mailchimp, a forwarding rule) can sign perfectly while the
 * message it relays came from anyone. There is no email authentication
 * (DKIM/SPF/DMARC verdict bound to a sender) and no per-sender consent record
 * on the platform, so signed-webhook evidence is never stretched to email:
 * an email-sourced trigger is refused, fail closed, until such a contract exists.
 *
 * Gate rules (ON):
 *  1. A pipeline runs only for events it declared: its installed template's
 *     eventType, or `config.webhookEvents` (string[]). Undeclared → refused.
 *  2. A pipeline whose source is email (installed template from an email
 *     provider, or `config.webhookSource === "email"`) → refused.
 *  3. The router fails closed when replay dedup cannot be checked (Redis down).
 */
import { getWebhookTemplateById } from "./templates";

export const triggerOriginGateEnabled = (): boolean => process.env.TRIGGER_ORIGIN_GATE === "true";

/** Providers whose webhook events carry email-originated content. */
export const EMAIL_SOURCE_PROVIDERS: ReadonlySet<string> = new Set(["sendgrid", "mailchimp"]);

export type TriggerRefusal = "event_not_declared" | "event_not_bound" | "email_origin_unverified";

export type TriggerDecision =
  | { allow: true; source: "signed_webhook" }
  | { allow: false; reason: TriggerRefusal };

/** Evidence recorded for every gated delivery. `emailAuthenticated` is always false: nothing on the platform verifies it. */
export interface TriggerOriginEvidence {
  kind: "signed_webhook";
  scheme: "hmac-sha256";
  signedAtMs: number;
  event: string;
  emailAuthenticated: false;
}

export function originEvidence(event: string, signedAtMs: number): TriggerOriginEvidence {
  return { kind: "signed_webhook", scheme: "hmac-sha256", signedAtMs, event, emailAuthenticated: false };
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function isEmailSource(config: Record<string, unknown>): boolean {
  if (config.webhookSource === "email") return true;
  const tpl = asRecord(config.webhookTemplate);
  if (!tpl) return false;
  // Trust the catalog entry over the copy stored on the pipeline; fall back to the stored provider.
  const templateId = typeof tpl.templateId === "string" ? tpl.templateId : undefined;
  const catalog = templateId ? getWebhookTemplateById(templateId) : undefined;
  const provider = catalog?.provider ?? (typeof tpl.provider === "string" ? tpl.provider : undefined);
  return provider !== undefined && EMAIL_SOURCE_PROVIDERS.has(provider.toLowerCase());
}

function declaredEvents(config: Record<string, unknown>): Set<string> | undefined {
  const out = new Set<string>();
  const tpl = asRecord(config.webhookTemplate);
  if (tpl && typeof tpl.eventType === "string" && tpl.eventType) out.add(tpl.eventType);
  if (Array.isArray(config.webhookEvents)) {
    for (const e of config.webhookEvents) if (typeof e === "string" && e) out.add(e);
  }
  return out.size > 0 ? out : undefined;
}

/** Decide whether a verified webhook delivery of `event` may trigger a pipeline with this config. */
export function decideTrigger(pipelineConfig: unknown, event: string): TriggerDecision {
  const config = asRecord(pipelineConfig) ?? {};
  // Email first: a declared email event is still email.
  if (isEmailSource(config)) return { allow: false, reason: "email_origin_unverified" };
  const events = declaredEvents(config);
  if (!events) return { allow: false, reason: "event_not_declared" };
  if (!events.has(event)) return { allow: false, reason: "event_not_bound" };
  return { allow: true, source: "signed_webhook" };
}
