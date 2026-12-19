import { createHash } from "node:crypto";
import { z } from "zod";
import { receiptV1 } from "../device-pairing/decision-receipt";

export const hex = z.string().regex(/^[0-9a-f]{64}$/);
export const hash = (bytes: string) => createHash("sha256").update(bytes, "utf8").digest("hex");

// No arbitrary text or raw IDs. Prefix refs to prevent spreadsheet numeric conversion.
const header = "format,selection,receipt,tenant,actor,device,session,phone,run,approval,action,time_ms,decision,previous,chain\r\n";

export function auditCsv(value: unknown, challenge: string) {
  const r = receiptV1.parse(value);
  const s = r.scope;
  const seed = hash("braavo.audit.csv.v1\n" + hex.parse(challenge) + "\n" + header);
  const refs = [r.receiptRef, s.tenantRef, r.actorRef, r.deviceRef, r.sessionRef,
    r.phoneSessionRef, s.runRef, s.approvalRef, s.actionRef].map(ref => "ref_" + ref);
  const row = ["braavo_v1", "single", ...refs, "ms_" + r.decidedAtMs, r.decision, "sha256_" + seed].join(",");
  return header + row + ",sha256_" + hash(row) + "\r\n";
}
