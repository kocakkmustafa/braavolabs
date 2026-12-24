import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { currentTenantId } from "../../lib/tenant-context";
import { grantClockIn } from "../approval/grant-clock";
import { pairedLink } from "../approval/paired-chain";
import type { Scope } from "./contract";
import { stopReceipt, type Stop } from "./stop-authority";
import { findStopPointer, keepStopPointer } from "./stop-readback";

type Tx = Prisma.TransactionClient;

// BRA-408. OFF. stop-router.ts is the only HTTP caller. Runs only on the isolated pairing executor
// (aicos_pairing) inside its tenant transaction. Records who asked for Stop;
// it never cancels, retires or resumes a run and never gates the legacy kill.
export function stopAuditEnabled() {
  return process.env.PAIRED_PHONE_STOP === "true";
}

const envelopeHead = z.object({
  payload: z.object({ nonce: z.string(), expiresAtMs: z.number() }),
});

// The run and relay session come from a server-created paired delivery the
// authenticated phone already received, never from the envelope or body.
// An execution grant hangs on its own approval run; what a person stops is the
// executing run its reviewed bytes name, so that run is the one signed for.
// A review that is no jsonb (an escaped NUL) names none: the approval run stands.
// A delivery retired only because its host was seen to end still counts for
// 120 s, as in commit_signed_paired_stop: an ordinary Stop is what ends the
// host. Every other revocation is final. The database clock decides.
async function delivered(tx: Tx, phone: Scope, approvalId: string) {
  const [b] = await tx.$queryRaw<{
    ownerSessionId: string; runId: string; relaySessionId: string; publicKey: string; deviceId: string; keyId: string;
  }[]>`
    SELECT b.owner_session_id AS "ownerSessionId",
      CASE WHEN CASE WHEN pg_input_is_valid(b.review_json, 'jsonb') THEN b.review_json::jsonb->>'toolName' END = 'run.executor.effect.v1'
        THEN b.review_json::jsonb#>>'{input,effect,runId}' ELSE b.run_id END AS "runId", b.relay_session_id AS "relaySessionId",
      b.public_key AS "publicKey", q.device_id AS "deviceId", q.key_id AS "keyId"
    FROM paired_approvals b
    JOIN paired_outbox q ON q.approval_id = b.approval_id AND q.tenant_id = b.tenant_id
    JOIN device_credentials d ON d.public_key = b.public_key AND d.device_id = q.device_id AND d.key_id = q.key_id
    WHERE b.approval_id = ${approvalId} AND b.tenant_id = ${phone.tenantId}
      AND b.recipient_user_id = ${phone.userId} AND b.phone_session_id = ${phone.sessionId}
      AND (b.revoked_at IS NULL OR
        (b.host_ended_at = b.revoked_at AND b.revoked_at > clock_timestamp() - interval '120 seconds'))
      AND d.revoked_at IS NULL AND d.enrolled_at IS NOT NULL`;
  return b ?? null;
}

// What the phone signs, except its own nonce and expiry. Read only: it proves
// a live delivery and key, not that the record will be accepted (the claim
// rechecks role, both sessions, company and run end under lock).
export async function readPairedStop(tx: Tx, phone: Scope, approvalId: string): Promise<Omit<Stop, "nonce" | "expiresAtMs"> | null> {
  if (!stopAuditEnabled() || phone.tenantId !== currentTenantId()) return null;
  const b = await delivered(tx, phone, approvalId);
  return b && { tenantId: phone.tenantId, userId: phone.userId, deviceId: b.deviceId, keyId: b.keyId,
    sessionId: b.ownerSessionId, runId: b.runId, relaySessionId: b.relaySessionId };
}

// Same authority as the decision receipt: the actor, still an active ADMIN or
// OWNER of the company. Null for anything else, a rolled back id included.
async function readLink(tx: Tx, phone: Scope, receiptId: string) {
  const [read] = await tx.$queryRaw<{ value: unknown }[]>`
    SELECT public.read_paired_stop_link(${phone.tenantId},${receiptId}::uuid,${phone.userId}) AS value`;
  if (!read?.value) return null;
  const link = pairedLink.parse(read.value);
  return link.receipt.receiptRef === receiptId.replace(/-/g, "") ? link : null;
}

// Reads the receipt of this phone session's own attempt again. It writes nothing
// and says nothing about why there is none: a refused, foreign, rolled back,
// unfinished or forgotten attempt are all null, which never means "not recorded".
export async function rereadPairedStop(tx: Tx, phone: Scope, approvalId: string, nonce: string) {
  if (!stopAuditEnabled() || phone.tenantId !== currentTenantId()) return null;
  const found = await findStopPointer(phone, approvalId, nonce);
  const link = found && await readLink(tx, phone, found.receiptId);
  return found && link && link.receipt.decision === "STOPPED"
    ? { receipt: link.receipt, attempt: { runId: found.runId, nonce } } : null;
}

export async function commitPairedStop(tx: Tx, phone: Scope, approvalId: string, envelope: unknown) {
  if (!stopAuditEnabled() || phone.tenantId !== currentTenantId()) return null;
  const head = envelopeHead.safeParse(envelope);
  if (!head.success) return null;
  const b = await delivered(tx, phone, approvalId);
  if (!b) return null;
  const origin = { tenantId: phone.tenantId, userId: phone.userId, sessionId: b.ownerSessionId };
  const expected: Stop = {
    ...origin, deviceId: b.deviceId, keyId: b.keyId, runId: b.runId, relaySessionId: b.relaySessionId,
    nonce: head.data.payload.nonce, expiresAtMs: head.data.payload.expiresAtMs,
  };
  const key = await crypto.subtle.importKey("raw", new Uint8Array(Buffer.from(b.publicKey, "hex")),
    { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
  const now = (await grantClockIn(tx)).getTime();
  // Closure-assigned state in a box so TypeScript does not narrow it to null.
  const box: { link?: z.infer<typeof pairedLink>; attempted?: boolean } = {};
  const receipt = await stopReceipt({
    origin, phone, expected,
    activeKey: async (scope, binding) =>
      scope.sessionId === b.ownerSessionId && binding.deviceId === b.deviceId && binding.keyId === b.keyId ? key : null,
    claimOnce: async verified => {
      box.attempted = true;
      const [claimed] = await tx.$queryRaw<{ id: string | null }[]>`
        SELECT public.commit_signed_paired_stop(${phone.tenantId},${phone.userId},${verified.sessionId},${phone.sessionId},
          ${b.publicKey},${verified.deviceId},${verified.keyId},${verified.runId},${verified.relaySessionId},
          ${verified.nonce},${BigInt(verified.expiresAtMs)})::text AS id`;
      if (!claimed?.id) { box.attempted = false; return null; } // replay or no authority: nothing written
      const link = await readLink(tx, phone, claimed.id);
      if (!link) return null;
      await keepStopPointer(phone, approvalId, verified.nonce, { receiptId: claimed.id, runId: verified.runId });
      box.link = link;
      return { status: "committed", stop: verified, phoneSessionId: phone.sessionId, receipt: link.receipt };
    },
  }, envelope, () => now);
  // A database error, or a committed row whose readback does not match, must
  // surface: throw so the caller's transaction rolls back instead of a silent
  // null over an aborted transaction or an unverified Stop row.
  if (box.attempted && !(receipt && box.link)) throw new Error("Paired Stop audit failed");
  return receipt && box.link
    ? { receipt, link: box.link, attempt: { runId: expected.runId, nonce: expected.nonce } } : null;
}
