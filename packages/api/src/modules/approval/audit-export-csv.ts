import { createHash } from "node:crypto";
import { z } from "zod";
import { auditedDecision } from "../device-pairing/decision-receipt";

export const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const hash = (bytes: string) => createHash("sha256").update(bytes, "utf8").digest("hex");

// No arbitrary text or raw IDs. Prefix refs to prevent spreadsheet numeric conversion.
const header = "format,selection,receipt,tenant,actor,device,session,phone,run,approval,action,time_ms,decision,previous,chain\r\n";

/** MOB-12: a Watch decision says so in the first column; a phone decision's row is unchanged. */
export const csvFormat = (version: "braavo_v1" | "braavo_v2", protocol: string) =>
  protocol === "braavo.watch-decision-audit" ? version + "_watch" : version;

export function auditCsv(value: unknown, challenge: string) {
  const r = auditedDecision.parse(value);
  const s = r.scope;
  const seed = hash("braavo.audit.csv.v1\n" + hex.parse(challenge) + "\n" + header);
  const refs = [r.receiptRef, s.tenantRef, r.actorRef, r.deviceRef, r.sessionRef,
    r.phoneSessionRef, s.runRef, s.approvalRef, s.actionRef].map(ref => "ref_" + ref);
  const row = [csvFormat("braavo_v1", r.protocol), "single", ...refs, "ms_" + r.decidedAtMs, r.decision, "sha256_" + seed].join(",");
  return header + row + ",sha256_" + hash(row) + "\r\n";
}
