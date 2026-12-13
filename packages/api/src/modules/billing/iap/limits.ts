/**
 * BRA-301 (A4, A5): bounds of the unauthenticated Apple notification endpoint.
 *
 * Apple's real `signedPayload` (an outer compact JWS plus two nested ones, each with its own three certificate
 * chain) measures about 18 500 characters typically and about 26 000 at the extreme end (built with Apple's real
 * intermediate and root and a stand-in leaf, see the K3 test in __tests__/apple-notify-poison.test.ts). The global JSON parser accepts 1 MB, which
 * would let anybody make us read and parse 1 MB per request before any check, so the route gets its own parser
 * (mounted before the global one in index.ts; the global one then skips the already parsed body), and the handler
 * refuses an oversized `signedPayload` before parsing or verifying it. The signedPayload cap leaves about 2.5x headroom
 * over the largest measured real notification.
 */
import express, { type NextFunction, type Request, type RequestHandler, type Response } from "express";
import { logger } from "../../../lib/logger";
import { appleNotifyRejectedCounter } from "../../../lib/telemetry";

export const APPLE_NOTIFY_PATH = "/api/v1/billing/iap/apple/notify";
export const APPLE_NOTIFY_BODY_LIMIT = "128kb";
/** Characters of the `signedPayload` string. */
export const APPLE_SIGNED_PAYLOAD_MAX_CHARS = 64 * 1024;
/**
 * A genuine Apple chain that is outside its validity window now is retried (503) only if the signed `signedDate`
 * (Apple's clock) is within this window of our clock and the chain was valid at signedDate: then OUR clock may be
 * wrong or the certificate lapsed between Apple's retries. Anything else is an old JWS being replayed (200, warn).
 * Apple retries a refused notification for about three days; four days leave a margin.
 */
export const APPLE_CERT_RETRY_WINDOW_MS = 4 * 24 * 60 * 60 * 1000;

/**
 * ES256 signatures are 64 bytes: exactly 86 base64url characters, no padding. jose reads the signature segment
 * loosely (spaces, "=", spare bits of the last character), so anything that is not exactly this is refused as
 * unsigned BEFORE verification (BRA-301 r2, K1).
 */
const SIGNATURE_SEGMENT = /^[A-Za-z0-9_-]{86}$/;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

/**
 * The bytes the signature covers (`header.payload`) when the compact JWS is strictly shaped; otherwise null
 * (answer as unsigned, write nothing). The poison row key is derived from THIS, never from the signature segment.
 */
export function appleSignedInput(signedPayload: string): string | null {
  const parts = signedPayload.split(".");
  if (parts.length !== 3) return null;
  const [header, payload, signature] = parts as [string, string, string];
  if (!BASE64URL_SEGMENT.test(header) || !BASE64URL_SEGMENT.test(payload) || !SIGNATURE_SEGMENT.test(signature)) {
    return null;
  }
  return `${header}.${payload}`;
}

/** Whatever spelling Express would still route to the notify handler: doubled slashes, trailing slash, letter case. */
export function isAppleNotifyPath(path: string): boolean {
  const normal = path.replace(/\/{2,}/g, "/").replace(/\/+$/, "").toLowerCase();
  return normal === APPLE_NOTIFY_PATH;
}

export function countAppleNotifyRejection(reason: "payload_too_large" | "body_too_large" | "internal" | "stale_certificate" | "source_ip_outside_range" | "source_ip_logged"): void {
  try {
    appleNotifyRejectedCounter.add(1, { reason });
  } catch {
    // metrics must never change the answer
  }
}

/**
 * The route's own JSON parser. Mounted at app level (not under the exact path) so that every spelling the router
 * still accepts meets the same bound; it only acts on POSTs to that endpoint. An oversized body is answered here,
 * with the endpoint's own message (the shared error handler says "max 1MB", which is not true for this route).
 */
export function appleNotifyBodyParser(): RequestHandler {
  const parse = express.json({ limit: APPLE_NOTIFY_BODY_LIMIT });
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== "POST" || !isAppleNotifyPath(req.path)) {
      next();
      return;
    }
    parse(req, res, (err?: unknown) => {
      const e = (err ?? {}) as { type?: string; statusCode?: number };
      if (err && (e.type === "entity.too.large" || e.statusCode === 413)) {
        logger.warn({ provider: "apple", code: "APPLE_BODY_TOO_LARGE" }, "Apple notification body above the route limit");
        countAppleNotifyRejection("body_too_large");
        res.status(413).json({ ok: false, reason: "payload-too-large" });
        return;
      }
      next(err);
    });
  };
}
