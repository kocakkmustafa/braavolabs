import type { Request, Response } from "express";
import { z } from "zod";
import { pairedAudit } from "./paired-approval";
import { auditCsv, hash, hex } from "./audit-export-csv";

const selection = z.strictObject({ approvalId: z.string(), challenge: hex });
const verification = selection.extend({ sha256: hex });

export function auditHandler(mode: "download" | "verify") {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    const unavailable = () => void res.status(404).json({ error: "Not found" });
    const input = (mode === "verify" ? verification : selection).safeParse(req.body).data;
    if (!input || req.originalUrl.includes("?")) return unavailable();
    // Preserve server auth, content type and query checks without mutating the request.
    const lookup: Request = Object.create(req, { body: { value: { approvalId: input.approvalId } } });
    const receipt = await pairedAudit(lookup).catch(() => null);
    if (!receipt) return unavailable();
    const csv = auditCsv(receipt, input.challenge);
    if (mode === "verify") {
      res.json({ matches: "sha256" in input && input.sha256 === hash(csv) });
      return;
    }
    res.set("X-Content-Type-Options", "nosniff");
    res.attachment("decision.csv").type("text/csv").send(csv);
  };
}
