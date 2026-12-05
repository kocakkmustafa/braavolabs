/**
 * BRA-301 (A5): size bounds of the unauthenticated Apple notification endpoint.
 *
 * Apple's real `signedPayload` (a compact JWS with a three certificate chain) is a few KB. The global JSON
 * parser accepts 1 MB, which would let anybody make us read and parse 1 MB per request before any check, so the
 * route gets its own small parser (mounted before the global one in index.ts; the global one then skips the
 * already parsed body), and the handler refuses an oversized `signedPayload` before parsing or verifying it.
 */
import express, { type RequestHandler } from "express";

export const APPLE_NOTIFY_PATH = "/api/v1/billing/iap/apple/notify";
export const APPLE_NOTIFY_BODY_LIMIT = "64kb";
/** Characters of the `signedPayload` string; well above any real notification, far below the body limit. */
export const APPLE_SIGNED_PAYLOAD_MAX_CHARS = 32 * 1024;

export function appleNotifyBodyParser(): RequestHandler {
  return express.json({ limit: APPLE_NOTIFY_BODY_LIMIT });
}
