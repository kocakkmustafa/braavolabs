import { createHash } from "node:crypto";
import { z } from "zod";
import { receiptV1, watchReceiptV1 } from "../device-pairing/decision-receipt";
import { stopReceiptV1 } from "../device-pairing/stop-authority";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.number().int().positive().safe();
const checkpoint = z.strictObject({
  stream: z.string().regex(/^[a-f0-9]{32}$/),
  position: positive,
  digest: hash,
});
export const pairedLink = checkpoint.extend({
  recordedMs: positive.max(8_640_000_000_000_000),
  day: z.number().int().nonnegative(),
  count: positive,
  previousDay: hash,
  // A Stop is a distinct, separately signed event kind. Stops chain in their
  // own stream (chain-stop-v1), Watch decisions in theirs (chain-watch-v1); one
  // stream never mixes protocols.
  receipt: z.union([receiptV1, watchReceiptV1, stopReceiptV1]),
  head: checkpoint,
});

type Link = z.infer<typeof pairedLink>;
const genesis = "0".repeat(64);

// Mirrors paired_audit.link_receipt. All components have a restricted
// alphabet, integers are safe decimal and no component can contain '|'.
function digest(link: Link, previous: string) {
  const r = link.receipt;
  const s = r.scope;
  return createHash("sha256").update([
    "braavo.daily.v1", link.stream, link.position, link.recordedMs,
    link.day, link.count, link.previousDay, previous,
    r.protocol, r.version, r.receiptRef, r.actorRef, r.deviceRef,
    r.sessionRef, r.phoneSessionRef, r.decision, r.decidedAtMs,
    s.tenantRef, s.runRef, s.approvalRef, s.actionRef,
  ].join("|")).digest("hex");
}

// trustedHead must come independently from a fresh authorized database read.
// Never trust an uploaded checkpoint. Require one consistent snapshot.
export function verifyPairedChain(input: unknown, trustedHead: unknown): boolean {
  const head = checkpoint.safeParse(trustedHead).data;
  if (!head || !Array.isArray(input) || input.length !== head.position) return false;
  let prior: Link | undefined;
  const receipts = new Set<string>();
  const approvals = new Set<string>();
  for (const item of input) {
    const link = pairedLink.safeParse(item).data;
    if (!link || link.stream !== head.stream || link.head.stream !== head.stream ||
        link.head.position !== head.position || link.head.digest !== head.digest ||
        link.position !== receipts.size + 1 || link.day !== Math.floor(link.recordedMs / 86_400_000) ||
        link.recordedMs < (prior?.recordedMs ?? 0)) return false;
    const r = link.receipt;
    if (receipts.has(r.receiptRef) || approvals.has(r.scope.approvalRef) ||
        (prior && (prior.receipt.actorRef !== r.actorRef || prior.receipt.protocol !== r.protocol ||
          prior.receipt.scope.tenantRef !== r.scope.tenantRef))) return false;
    const previous = prior?.digest ?? genesis;
    const sameDay = prior?.day === link.day ? prior : undefined;
    if (link.count !== (sameDay ? sameDay.count + 1 : 1) ||
        link.previousDay !== (sameDay ? sameDay.previousDay : previous) ||
        link.digest !== digest(link, previous)) return false;
    receipts.add(r.receiptRef);
    approvals.add(r.scope.approvalRef);
    prior = link;
  }
  return prior?.digest === head.digest;
}
