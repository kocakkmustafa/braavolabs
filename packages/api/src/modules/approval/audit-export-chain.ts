import { isDeepStrictEqual } from "node:util";
import type { Request } from "express";
import { z } from "zod";
import { pairedAudit, pairedTaskSource } from "./paired-approval";
import { pairedLink, verifyPairedChain } from "./paired-chain";
import { csvFormat, hash, hex } from "./audit-export-csv";

export const chainSelection = z.strictObject({
  approvalIds: z.array(z.string().regex(/^p16_[a-f0-9-]{36}$/)).min(2).max(64),
  challenge: hex,
});

async function read(req: Request, approvalId: string) {
  const actor = req.auth;
  const source = pairedTaskSource();
  if (!actor || !source) return null;
  // Reuse every single-receipt gate. The link function repeats access checks
  // in its own restricted transaction and must return that same receipt.
  const lookup = Object.create(req, { body: { value: { approvalId } } });
  const receipt = await pairedAudit(lookup);
  if (!receipt) return null;
  const rows = await source.transaction(tx => tx.$queryRaw<{ link: unknown }[]>`
    SELECT public.read_paired_link(${actor.tenantId}, ${approvalId}, ${actor.userId}) AS link`);
  const link = rows.length === 1 && pairedLink.safeParse(rows[0]?.link).data;
  return link && isDeepStrictEqual(link.receipt, receipt) ? link : null;
}

const header = "format,position,utc_day,day_count,recorded_ms,receipt,approval,time_ms,decision,previous,chain\r\n";

export async function chainCsv(req: Request, { approvalIds, challenge }: z.infer<typeof chainSelection>) {
  if (new Set(approvalIds).size !== approvalIds.length) return null;
  const links = [];
  for (const id of approvalIds) {
    const link = await read(req, id);
    if (!link || link.position !== links.length + 1 || link.head.position !== approvalIds.length) return null;
    links.push(link);
  }
  const anchor = await read(req, approvalIds[approvalIds.length - 1]!);
  if (!anchor || !verifyPairedChain(links, anchor.head)) return null;

  // Keep private stream identifiers and database digests out of the file.
  let previous = hash("braavo.audit.csv.v2\n" + challenge + "\n" + header);
  let csv = header;
  for (const { position, day, count, recordedMs, receipt: r } of links) {
    const row = [csvFormat("braavo_v2", r.protocol), position, day, count, "ms_" + recordedMs, "ref_" + r.receiptRef,
      "ref_" + r.scope.approvalRef, "ms_" + r.decidedAtMs, r.decision, "sha256_" + previous].join(",");
    previous = hash(row);
    csv += row + ",sha256_" + previous + "\r\n";
  }
  return csv;
}
