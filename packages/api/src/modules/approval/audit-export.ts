import type { Request, Response } from "express";
import { z } from "zod";
import { pairedAudit } from "./paired-approval";
import { auditCsv, hash, hex } from "./audit-export-csv";
import { sessionDecisionCsv } from "./audit-session";
import { chainCsv, chainSelection } from "./audit-export-chain";

const selection = z.strictObject({ approvalId: z.string(), challenge: hex });
const download = z.union([selection, chainSelection]);
const verification = z.union([selection.extend({ sha256: hex }), chainSelection.extend({ sha256: hex })]);

async function single(req: Request, input: z.infer<typeof selection>) {
  // Only a phone's signed decision has this form of id; every other one has no receipt and says so in its file.
  if (!input.approvalId.startsWith("p16_")) return sessionDecisionCsv(req, input);
  const lookup = Object.create(req, { body: { value: { approvalId: input.approvalId } } });
  const receipt = await pairedAudit(lookup);
  return receipt && auditCsv(receipt, input.challenge);
}

export function auditHandler(mode: "download" | "verify") {
  return async (req: Request, res: Response) => {
    res.set("Cache-Control", "private, no-store");
    const unavailable = () => void res.status(404).json({ error: "Not found" });
    const input = (mode === "verify" ? verification : download).safeParse(req.body).data;
    if (!input || req.originalUrl.includes("?")) return unavailable();
    const csv = await ("approvalIds" in input ? chainCsv(req, input) : single(req, input)).catch(() => null);
    if (!csv) return unavailable();
    if (mode === "verify") {
      res.json({ matches: "sha256" in input && input.sha256 === hash(csv) });
      return;
    }
    res.set("X-Content-Type-Options", "nosniff");
    res.attachment("approvalIds" in input ? "decisions.csv" : "decision.csv").type("text/csv").send(csv);
  };
}
