/**
 * BRA-255: web does not sell subscriptions (store-only, 7a). API paywall errors (402) must not send the user to a
 * web pricing page; they point at the iOS app instead. One constant so the copy cannot drift between modules.
 */
export const SUBSCRIBE_IN_APP_COPY = "Subscriptions are available in the Braavolabs iOS app.";

/**
 * BRA-269: plan-limit errors used to end in "Upgrade ..." without saying where. A zero limit means the account has
 * no subscription at all (MANUAL_REVIEW), so the sentence that helps is where to subscribe. A non-zero limit is a
 * real cap on a subscribed plan: there is no higher tier to buy (one tier is sold, BRA-006), so no purchase hint is
 * given and the message states the limit only. Returns "" or a string with a leading space.
 */
export function planLimitHint(limit: number): string {
  return limit === 0 ? ` ${SUBSCRIBE_IN_APP_COPY}` : "";
}
