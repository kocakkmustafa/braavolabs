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
