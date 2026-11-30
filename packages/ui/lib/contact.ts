/**
 * Shared Yula Lab support address for UI code. The SSR contract harness only
 * resolves relative imports, so pages cannot import @ai-company-os/core; this
 * constant mirrors packages/core/src/constants/contact.ts and
 * scripts/public-claims.test.mjs pins the two to the same value.
 */
export const SUPPORT_EMAIL = "support@yulalab.com";
