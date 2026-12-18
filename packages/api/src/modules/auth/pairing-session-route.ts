import type { RequestHandler } from "express";
import { z } from "zod";
import { rateLimit } from "../../middleware/rateLimit";
import { startPairingSession } from "./pairing-sessions";

const input = z.strictObject({
  side: z.enum(["owner", "phone"]),
  password: z.string().min(1).max(72).refine(value => Buffer.byteLength(value) <= 72),
});

// This is an authenticated native-client endpoint, never a pre-auth system scope.
// The side selects a password-bound session type, not a tenant role.
export const pairingSessionGate: RequestHandler = (req, res, next) => {
  res.set("Cache-Control", "no-store");
  if (process.env.PAIRING_PASSWORD_SESSIONS !== "true") {
    res.status(404).json({ error: "Not found" });
    return;
  }
  if (!req.headers.authorization?.startsWith("Bearer ")) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
};

export const pairingSessionLimit = rateLimit({
  keyPrefix: "rl:auth:pairing-session",
  windowMs: 300_000,
  maxRequests: 10,
  identify: req => req.ip,
});

export const issuePairingSession: RequestHandler = async (req, res) => {
  if (!req.auth) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const parsed = input.safeParse(req.body);
  if (!req.is("application/json") || req.originalUrl.includes("?") || !parsed.success) {
    res.status(400).json({ error: "Invalid pairing request" });
    return;
  }
  try {
    // The issuer owns the per-account attempt budget and verified password
    // check. Only return the secret once its transaction and audit commit.
    const { userId, tenantId } = req.auth;
    const handle = await startPairingSession({ userId, tenantId }, parsed.data.side, parsed.data.password);
    if (!handle) {
      res.status(403).json({ error: "Denied" });
      return;
    }
    res.status(201).json({ handle });
  } catch {
    // Never forward raw authority/credential errors to the shared logger.
    res.status(503).json({ error: "Pairing unavailable" });
  }
};
