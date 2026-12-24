import { ApiRequestError } from "./api";

/** The reset link ended or was used. The text is what a server before the code answers. */
export const isDeadResetLink = (error: unknown): boolean =>
  error instanceof ApiRequestError && error.status === 400 &&
  (error.code === "RESET_LINK_INVALID" || error.serverError === "Invalid or expired reset token");

/** Public auth forms expose localized categories, never raw server messages. */
export function authErrorKey(error: unknown, options: { credentials?: boolean } = {}) {
  if (error instanceof ApiRequestError) {
    if (error.status === 401 && options.credentials) return "auth.errors.invalidCredentials";
    if (error.status === 429) return "auth.errors.rateLimited";
    if (error.status >= 500 && error.status < 600) return "auth.errors.unavailable";
  }
  return "auth.errors.generic";
}
