/**
 * BRA-255: web does not sell subscriptions (store-only, 7a). API paywall errors (402) must not send the user to a
 * web pricing page; they point at the iOS app instead. One constant so the copy cannot drift between modules.
 */
export const SUBSCRIBE_IN_APP_COPY = "Subscriptions are available in the Braavolabs iOS app.";
