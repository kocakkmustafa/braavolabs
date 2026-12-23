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
 * message it relays came from anyone. So signed-webhook evidence is never
 * stretched to email: a pipeline classified as email-sourced is refused here,
 * fail closed. The one way for mail to start something is email-origin.ts
 * (EMAIL_TRIGGER, default OFF), which checks the message's own DKIM signature
 * and a recorded consent for the author, and is decided before this gate.
 * The classification comes from the pipeline's installed
 * template or its own `webhookSource` label, both tenant-written config: this is
 * a platform default that stops an email pipeline from running on relay
 * evidence, not a detector of email inside arbitrary payloads.
 *
 * Gate rules (ON):
 *  1. A pipeline runs only for events it declared: its installed template's
 *     eventType, or `config.webhookEvents` (string[]). Undeclared → refused.
 *  2. A pipeline whose source is email or email-capable (installed template from
 *     an email provider or an email-capable channel, or
 *     `config.webhookSource === "email"`) → refused.
 *  3. The router fails closed when replay dedup cannot be checked (Redis down).
 */
import { getWebhookTemplateById } from "./templates";

export const triggerOriginGateEnabled = (): boolean => process.env.TRIGGER_ORIGIN_GATE === "true";

/** Providers whose webhook events carry email-originated content. */
export const EMAIL_SOURCE_PROVIDERS: ReadonlySet<string> = new Set(["sendgrid", "mailchimp"]);

/**
 * Catalog templates whose channel can carry inbound email even though the provider is not an
 * email provider: an Intercom conversation can open from a mail, a HubSpot ticket from the
 * shared inbox, a Zapier catch hook can relay a Gmail/IMAP trigger.
 */
export const EMAIL_CAPABLE_TEMPLATE_IDS: ReadonlySet<string> = new Set([
  "intercom-conversation-started",
  "hubspot-ticket-created",
  "zapier-catch-hook",
]);

export type TriggerRefusal = "event_not_declared" | "event_not_bound" | "email_origin_unverified";

export type TriggerDecision =
  | { allow: true; source: "signed_webhook" }
  | { allow: false; reason: TriggerRefusal };

/** Evidence recorded for gated deliveries that reach the pipeline decision. `emailAuthenticated` is always false here: mail that was authenticated is recorded apart (`authenticatedMail`). */
export type TriggerOriginEvidence = {
  kind: "signed_webhook";
  scheme: "hmac-sha256" | "ecdsa-p256-sha256";
  signedAtMs: number;
  event: string;
  /** OTO-09 b: set when the provider's own signature verified the delivery (provider-signature.ts). */
  provider?: string;
  emailAuthenticated: false;
};

export function originEvidence(event: string, signedAtMs: number, provider?: string): TriggerOriginEvidence {
  return {
    kind: "signed_webhook",
    scheme: provider === "sendgrid" ? "ecdsa-p256-sha256" : "hmac-sha256",
    signedAtMs, event, ...(provider ? { provider } : {}), emailAuthenticated: false,
  };
}

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

function isEmailSource(config: Record<string, unknown>): boolean {
  const label = typeof config.webhookSource === "string" ? config.webhookSource.trim().toLowerCase() : "";
  if (label === "email" || label === "sendgrid") return true;
  const tpl = asRecord(config.webhookTemplate);
  if (!tpl) return false;
  // Either the catalog entry or the stored copy naming an email provider is enough: a tampered
  // templateId must not launder a stored email provider, nor the other way round.
  const templateId = typeof tpl.templateId === "string" ? tpl.templateId : undefined;
  if (templateId && EMAIL_CAPABLE_TEMPLATE_IDS.has(templateId)) return true;
  const catalog = templateId ? getWebhookTemplateById(templateId) : undefined;
  const providers = [catalog?.provider, typeof tpl.provider === "string" ? tpl.provider : undefined];
  return providers.some((p) => p !== undefined && EMAIL_SOURCE_PROVIDERS.has(p.toLowerCase()));
}

/**
 * Canonical event form. The route only accepts `^[a-z0-9_.]+$`, while catalog eventTypes use
 * `orders/create`, `jira:issue_created`, `deal.propertyChange`: those are reached as
 * `orders_create`, `jira_issue_created`, `deal.propertychange`.
 */
export const canonicalEvent = (e: string): string => e.toLowerCase().replace(/[^a-z0-9_.]/g, "_");

function declaredEvents(config: Record<string, unknown>): Set<string> | undefined {
  const out = new Set<string>();
  const add = (e: unknown) => {
    if (typeof e === "string" && e) out.add(canonicalEvent(e));
  };
  const tpl = asRecord(config.webhookTemplate);
  if (tpl) {
    add(tpl.eventType);
    if (typeof tpl.templateId === "string") add(getWebhookTemplateById(tpl.templateId)?.eventType);
  }
  if (Array.isArray(config.webhookEvents)) for (const e of config.webhookEvents) add(e);
  return out.size > 0 ? out : undefined;
}

/** Decide whether a verified webhook delivery of `event` may trigger a pipeline with this config. */
export function decideTrigger(pipelineConfig: unknown, event: string): TriggerDecision {
  const config = asRecord(pipelineConfig) ?? {};
  // Email first: a declared email event is still email.
  if (isEmailSource(config)) return { allow: false, reason: "email_origin_unverified" };
  const events = declaredEvents(config);
  if (!events) return { allow: false, reason: "event_not_declared" };
  if (!events.has(canonicalEvent(event))) return { allow: false, reason: "event_not_bound" };
  return { allow: true, source: "signed_webhook" };
}
