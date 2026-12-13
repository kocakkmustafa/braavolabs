/** Cookie-mode helpers shared by the store and the API client (BRA-018). */
export const isCookieMode = () => process.env.NEXT_PUBLIC_AUTH_COOKIE_MODE === "true";

/**
 * Cookie mode keeps no JWT in JS. The in-memory `token` is then only a
 * non-secret "a session exists" marker (the real credential is the httpOnly
 * cookie), so route guards keep working. It is never sent as a bearer.
 */
export const COOKIE_SESSION_MARKER = "cookie-session";
