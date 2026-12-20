// BRA-474 ONY-06 supervised client binding. The decide route stamps the
// channel and client of a decision only from a proof signed by an enrolled,
// unrevoked executor key (desktop or CLI daemon) of the deciding user, bound
// to this approval, its action hash and the decision. Nothing in the request
// body is stamped as is; without a valid proof the channel stays NULL and no
// scoped permission can be claimed from the decision.
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { fresh, signatureSchema, uuidSchema, verifyStatement } from "../run/executor-contract";
import { executorContractEnabled } from "../run/executor-dispatch";

type Tx = Prisma.TransactionClient;

export const decisionClientDomain = "braavo.decision-client";
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);

export const decisionClientSchema = z.strictObject({
  // Declared by the enrolled key. The server-verified fact is "an enrolled
  // computer of this user", never phone: both may hold standing permissions.
  channel: z.enum(["desktop", "cli"]),
  computerId: uuidSchema,
  keyId: id,
  issuedAtMs: z.number().int().positive().max(8_640_000_000_000_000),
  signature: signatureSchema,
});
export type DecisionClientProof = z.infer<typeof decisionClientSchema>;

export function decisionClientStatement(
  actor: { tenantId: string; userId: string },
  approval: { id: string; actionHash: string | null },
  decision: "APPROVED" | "REJECTED",
  p: Omit<DecisionClientProof, "signature">,
) {
  return JSON.stringify([decisionClientDomain, 1, "ES256", "decide", actor.tenantId, actor.userId,
    approval.id, approval.actionHash, decision, p.channel, p.computerId, p.keyId, p.issuedAtMs]);
}

/**
 * Inside the decide transaction, against the database clock. Locks the
 * credential row so a concurrent revocation cannot commit underneath.
 * Returns null on any mismatch (fail closed).
 */
export async function verifyDecisionClient(tx: Tx, actor: { tenantId: string; userId: string },
  approval: { id: string; actionHash: string | null }, decision: "APPROVED" | "REJECTED",
  input: unknown, nowMs: number): Promise<{ channel: "desktop" | "cli"; clientId: string } | null> {
  // Same gate as enrollment: while the executor contract is off, no
  // credential may stamp a decision.
  if (!executorContractEnabled()) return null;
  const parsed = decisionClientSchema.safeParse(input);
  if (!parsed.success || !fresh(parsed.data.issuedAtMs, nowMs)) return null;
  const p = parsed.data;
  // The owner must still meet the enrollment eligibility (verified email,
  // ADMIN or OWNER): a demoted user's computer no longer stamps.
  const [row] = await tx.$queryRaw<Array<{ public_key: string }>>`
    SELECT e.public_key FROM executor_credentials e
    JOIN users u ON u.id = e.user_id AND u.tenant_id = e.tenant_id
    WHERE e.computer_id = ${p.computerId}::uuid AND e.key_id = ${p.keyId} AND e.tenant_id = ${actor.tenantId}
      AND e.user_id = ${actor.userId} AND e.revoked_at IS NULL
      AND u.email_verified_at IS NOT NULL AND u.role IN ('ADMIN','OWNER')
    FOR SHARE OF e, u`;
  if (!row || !await verifyStatement(row.public_key, p.signature,
    decisionClientStatement(actor, approval, decision, p))) return null;
  return { channel: p.channel, clientId: p.computerId };
}
