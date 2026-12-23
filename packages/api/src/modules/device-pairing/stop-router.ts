import { Router, type Request, type Response } from "express";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { currentTenantId } from "../../lib/tenant-context";
import { authMiddleware } from "../../middleware/auth";
import { rateLimit } from "../../middleware/rateLimit";
import { pairedTaskSource } from "../approval/paired-approval";
import { bindPairingRequest } from "../auth/pairing-sessions";
import type { Scope } from "./contract";
import { takePairingHandle } from "./handle";
import { commitPairedStop, readPairedStop, rereadPairedStop, stopAuditEnabled } from "./stop-claim";

// BRA-408, mounted at /api/v1/paired-stops/v1. Phone side only: the owner's
// access token plus the phone's pairing handle. The body names a delivery this
// phone session received; identity, run, relay and key never come from it.
// Records who asked for Stop. It never stops a run: the ordinary Stop does, and
// must never wait for this. One generic 404 for OFF and for every refusal.
const approvalId = z.string().regex(/^p16_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const reviewSchema = z.strictObject({ approvalId });
const receiptSchema = z.strictObject({ approvalId, nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/) });
const recordSchema = z.strictObject({
  approvalId, confirmed: z.literal(true), envelope: z.record(z.string(), z.unknown()),
});

type Op<T> = (tx: Prisma.TransactionClient, phone: Scope, input: T) => Promise<object | null>;

const notFound = (res: Response) => res.status(404).json({ error: "Not found" });

export function pairedStopRouter() {
  const r = Router();
  r.use((_req, res, next) => (stopAuditEnabled() && process.env.PAIRED_APPROVAL_OUTBOX === "true" ? next() : notFound(res)));
  r.use(authMiddleware, (_req, res, next) => { res.set("Cache-Control", "private, no-store"); next(); },
    rateLimit({ keyPrefix: "rl:paired-stops", windowMs: 60_000, maxRequests: 60,
      identify: req => req.auth?.userId ?? req.ip ?? "anonymous" }));

  const route = <T>(path: string, schema: z.ZodType<T>, op: Op<T>) => r.post(path, (req: Request, res: Response) => {
    (async () => {
      const transaction = pairedTaskSource()?.transaction;
      const secret = takePairingHandle(req);
      if (!transaction || !secret || !req.auth || currentTenantId() !== req.auth.tenantId ||
          !req.is("application/json")) return null;
      const input = schema.safeParse(req.body);
      if (!input.success) return null;
      const verified = new WeakMap<Request, Scope>();
      if (!await bindPairingRequest(verified, req, "phone", secret)) return null;
      const phone = verified.get(req);
      if (!phone || phone.userId !== req.auth.userId || phone.tenantId !== req.auth.tenantId) return null;
      return transaction(tx => op(tx, phone, input.data));
    })().then(
      out => (out ? res.status(200).json(out) : notFound(res)),
      // Rolled back, or the commit outcome is unknown. Not a refusal.
      () => res.status(503).json({ error: "Unavailable" }),
    );
  });

  route("/review", reviewSchema, async (tx, phone, input) => {
    const fields = await readPairedStop(tx, phone, input.approvalId);
    return fields && { fields };
  });
  route("/record", recordSchema, async (tx, phone, input) => {
    const stop = await commitPairedStop(tx, phone, input.approvalId, input.envelope);
    return stop && { recorded: true, receipt: stop.receipt, attempt: stop.attempt };
  });
  // The same answer again for the phone that lost it. Never a second record.
  route("/receipt", receiptSchema, async (tx, phone, input) => {
    const stop = await rereadPairedStop(tx, phone, input.approvalId, input.nonce);
    return stop && { recorded: true, receipt: stop.receipt, attempt: stop.attempt };
  });
  return r;
}
