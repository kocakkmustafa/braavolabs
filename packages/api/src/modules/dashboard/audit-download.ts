import type { RequestHandler } from "express";
import { pairedAudit } from "../approval/paired-approval";
import { auditedDecision } from "../device-pairing/decision-receipt";

// A single committed decision (phone or Watch), never a complete log or a device signature.
// Reauthorize on every download, including retries. No activity-log fallback.
export const downloadDecision: RequestHandler = async (req, res) => {
  res.set({ "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" });
  const result = auditedDecision.safeParse(await pairedAudit(req).catch(() => null));
  if (!result.success) return void res.status(404).json({ error: "Not found" });

  const { receiptRef, decision, decidedAtMs } = result.data;
  res.set("Content-Disposition", 'attachment; filename="braavo-decision.json"');
  res.json({ protocol: "braavo.decision-download", version: 1, receiptRef, decision, decidedAtMs });
};
