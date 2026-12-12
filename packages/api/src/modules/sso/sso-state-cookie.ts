/**
 * Browser binding for the SSO login `state` (login-CSRF defence).
 *
 * The server-side Redis state proves we issued a value and that it is
 * single-use, but it is not tied to a browser: an attacker could start
 * their own flow and make a victim's browser open the callback URL. The
 * init route therefore also sets the state in a short-lived httpOnly
 * cookie, and the callback only proceeds when the cookie matches the
 * `state` query parameter. The PKCE verifier and nonce live server-side
 * keyed by that state, so they are bound to the same browser transitively.
 */

import crypto from "node:crypto";
import type { Request, Response } from "express";

export const SSO_STATE_COOKIE = "bv_sso_state";
// Scoped to the SSO flow only; must match the mount in index.ts.
export const SSO_STATE_COOKIE_PATH = "/api/v1/auth/sso";
const SSO_STATE_COOKIE_MAX_AGE_MS = 10 * 60 * 1000; // matches the Redis state TTL

export function setSsoStateCookie(res: Response, state: string): void {
  res.cookie(SSO_STATE_COOKIE, state, {
    httpOnly: true,
    secure: true,
    sameSite: "lax", // the IdP returns via top-level GET navigation
    maxAge: SSO_STATE_COOKIE_MAX_AGE_MS,
    path: SSO_STATE_COOKIE_PATH,
  });
}

/**
 * Returns the cookie value, or null when absent, malformed, or present more
 * than once under this name (a sibling-subdomain could plant a second copy;
 * an ambiguous jar is refused rather than guessed).
 */
function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  let found: string | null = null;
  let count = 0;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      count++;
      try {
        found = decodeURIComponent(part.slice(eq + 1).trim());
      } catch {
        found = null;
      }
    }
  }
  return count === 1 ? found : null;
}

/**
 * One-time check. The cookie is always cleared (success or failure) so it
 * can never be replayed. True only when the cookie exists and equals `state`.
 */
export function consumeSsoStateCookie(req: Request, res: Response, state: string): boolean {
  const cookieState = readCookie(req, SSO_STATE_COOKIE);
  res.clearCookie(SSO_STATE_COOKIE, {
    path: SSO_STATE_COOKIE_PATH,
    httpOnly: true,
    secure: true,
    sameSite: "lax",
  });
  if (!cookieState) return false;
  const a = Buffer.from(cookieState);
  const b = Buffer.from(state);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

