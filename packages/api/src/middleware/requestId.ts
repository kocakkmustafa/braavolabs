import type { Request, Response, NextFunction } from "express";
import crypto from "crypto";

// Accept UUIDs and compact 128-bit proxy IDs, never arbitrary header text.
// Correlation only: a caller can reuse an ID across multiple requests.
export function isRequestId(value: unknown): value is string {
  return typeof value === "string" &&
    /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(value);
}

export function requestId(req: Request, res: Response, next: NextFunction) {
  const incoming = req.headers["x-request-id"];
  // Sentry reads req.id before pino-http, which reuses an existing ID.
  req.id = isRequestId(incoming) ? incoming : crypto.randomUUID();
  res.setHeader("X-Request-Id", req.id);
  next();
}
