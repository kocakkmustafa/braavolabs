import { LEGACY_PLAN_MIGRATION, PLAN_LABEL, normalizePlanForEntitlement } from "@ai-company-os/core";

/**
 * BRA-006: the "Subscribe in the app" box on the signed-in /billing and /settings pages.
 *
 * It is offered only when the usage response has actually arrived AND the tenant's plan is
 * genuinely unsubscribed ("FREE" or "MANUAL_REVIEW"). While usage is loading, when the request
 * failed (usage is null), and for any other plan (INDIVIDUAL, TEAM, or a legacy BUSINESS /
 * ENTERPRISE / CREATOR / PRO tenant) the box stays hidden, so a subscriber is never told to
 * subscribe. UI affordance only; the API stays authoritative for entitlements.
 */
export function showAppSubscribeBox(usageLoaded: boolean, plan: unknown): boolean {
  return usageLoaded && (plan === "FREE" || plan === "MANUAL_REVIEW");
}

/**
 * BRA-273: how the account's plan is shown. `MANUAL_REVIEW` (and the raw `FREE`) are internal entitlement codes, never
 * reader copy: an unsubscribed account is `none` (the page says "No subscription", no ACTIVE badge, no price line).
 * `pending` claims nothing: usage not loaded yet / failed, or a value we do not know. `named` is a subscribed account
 * (legacy Creator/Pro are shown as Individual/Team, as the API normalises them).
 */
export type PlanLabelView = { kind: "pending" } | { kind: "none" } | { kind: "named"; name: string };

export function planLabelView(usageLoaded: boolean, plan: unknown): PlanLabelView {
  if (!usageLoaded || typeof plan !== "string") return { kind: "pending" };
  const normalized = normalizePlanForEntitlement(plan);
  if (normalized !== "MANUAL_REVIEW") return { kind: "named", name: PLAN_LABEL[normalized] };
  const knownUnsubscribed = plan === "MANUAL_REVIEW" || LEGACY_PLAN_MIGRATION[plan as keyof typeof LEGACY_PLAN_MIGRATION] === "MANUAL_REVIEW";
  return knownUnsubscribed ? { kind: "none" } : { kind: "pending" };
}
