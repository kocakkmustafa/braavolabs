/**
 * BRA-253 — which store environment a mobile purchase came from.
 *
 * Fixed dictionary stored in `mobile_subscriptions.store_environment` and
 * `entitlement_events.store_environment`: production | sandbox | test | other.
 * The four words are enforced HERE, by this type and its tests; there is NO
 * database CHECK (the deploy gate refuses CHECK / ADD CONSTRAINT in a
 * migration; a CHECK would be a later, separately reviewed delta). NULL means "environment
 * unknown" (every row written before this change, and any event whose store
 * response carried no usable information): it is never guessed or backfilled.
 *
 * The environment is a MARK only. It never changes the plan decision
 * (Orchestration decision b: a sandbox event still grants the plan, but is
 * marked so counts and revenue can exclude it).
 */

export const STORE_ENVIRONMENTS = ["production", "sandbox", "test", "other"] as const;
export type StoreEnvironment = (typeof STORE_ENVIRONMENTS)[number];

/**
 * Apple: the signed transaction's `environment` first, else the Server API base
 * that answered. Apple's own values: Production, Sandbox, Xcode, LocalTesting.
 * Xcode and LocalTesting are not real payments, so they count as sandbox
 * (Yönetim decision 2026-12-05). Any other string is "other" (never echoed);
 * a missing or non-string value falls back to the answering base, and when
 * there is none either the result is undefined (stored as NULL).
 */
export function appleStoreEnvironment(
  payloadEnvironment: unknown,
  answeringBase?: "production" | "sandbox",
): StoreEnvironment | undefined {
  if (typeof payloadEnvironment === "string" && payloadEnvironment !== "") {
    switch (payloadEnvironment) {
      case "Production":
        return "production";
      case "Sandbox":
      case "Xcode":
      case "LocalTesting":
        return "sandbox";
      default:
        return "other";
    }
  }
  return answeringBase;
}

/**
 * Google `purchases.subscriptionsv2`: `testPurchase` is "only present if this
 * subscription purchase is a test purchase" (an empty object), so a present
 * object means test and an absent (or null) field means a normal purchase.
 * Anything else in that field is not trusted: "other".
 */
export function googleStoreEnvironment(subscription: { testPurchase?: unknown }): StoreEnvironment {
  const t = subscription.testPurchase;
  if (t === undefined || t === null) return "production";
  if (typeof t === "object" && !Array.isArray(t)) return "test";
  return "other";
}
