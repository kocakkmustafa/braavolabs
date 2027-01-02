import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { scopeSchema, type Scope, type Binding } from "./contract";
import { deviceProof } from "./proof";
import type { PublicKey } from "./service";

const ref = z.string().regex(/^[0-9a-f]{32}$/);
const subjects = z.strictObject({
  actorRef: ref,
  deviceRef: ref,
  sessionRef: ref,
  phoneSessionRef: ref,
  scope: z.strictObject({ tenantRef: ref, runRef: ref, approvalRef: ref, actionRef: ref }),
});
const claim = z.strictObject({
  receiptRef: ref,
  decidedAtMs: z.number().int().positive().max(8_640_000_000_000_000),
});
export const receiptV1 = subjects.extend({
  ...claim.shape,
  protocol: z.literal("braavo.decision-audit"),
  version: z.literal(1),
  decision: z.enum(["APPROVED", "REJECTED"]),
}).refine(r => r.sessionRef !== r.phoneSessionRef);

// The receipt of a rejection with words (signed approval version 2): the same fields and the digest that was signed.
export const receiptV2 = subjects.extend({
  ...claim.shape,
  protocol: z.literal("braavo.decision-audit"),
  version: z.literal(2),
  decision: z.literal("REJECTED"),
  wordsDigest: z.string().regex(/^[0-9a-f]{64}$/),
}).refine(r => r.sessionRef !== r.phoneSessionRef);

// MOB-12: the same fields under a name of its own; deviceRef names the Watch. A phone claim
// (decisionReceipt below) never yields it, and it never stands in for a phone's receipt.
export const watchReceiptV1 = subjects.extend({
  ...claim.shape,
  protocol: z.literal("braavo.watch-decision-audit"),
  version: z.literal(1),
  decision: z.enum(["APPROVED", "REJECTED"]),
}).refine(r => r.sessionRef !== r.phoneSessionRef);
export const auditedDecision = z.union([receiptV1, watchReceiptV1]);

type BoundDecision = Readonly<Scope & Binding & {
  decision: "APPROVED" | "REJECTED";
  expiresAtMs: number;
  wordsDigest?: string;
}>;

// Supply #584 signedApproval directly. No alternate encoder or signature format.
interface SignedApproval<D extends BoundDecision> {
  signingInput(value: unknown): string | null;
  verifySignature(value: unknown, expected: D, key: PublicKey, now: number): Promise<D | null>;
}

// Backend-owned, authorized server context only. Map the pending action and
// enrolled key to private references independently of the submitted envelope.
export interface DecisionAuthority<D extends BoundDecision> {
  origin: Scope;
  phone: Scope;
  expected: D;
  references: z.infer<typeof subjects>;
  activeKey(origin: Scope, binding: Binding, phone: Scope): Promise<PublicKey | null>;
  // Recheck both sessions, membership, exact pending action, nonce, expiry,
  // active key and refs under lock. Atomically claim once and append immutable
  // audit. Return only the newly committed row, never a replay or preflight.
  claimOnce(verified: D, phone: Scope, key: PublicKey): Promise<{
    status: "committed";
    decision: D;
    phoneSessionId: string;
    references: z.infer<typeof subjects>;
    receiptRef: string;
    decidedAtMs: number;
  } | null>;
}

// A missing receipt is not permission to retry, execute or fall back to unsigned.
export async function decisionReceipt<D extends BoundDecision>(
  protocol: SignedApproval<D>, authority: DecisionAuthority<D>, envelope: unknown,
): Promise<z.infer<typeof receiptV1> | z.infer<typeof receiptV2> | null> {
  try {
    const origin = Object.freeze(scopeSchema.parse(authority.origin));
    const phone = Object.freeze(scopeSchema.parse(authority.phone));
    if (origin.tenantId !== phone.tenantId || origin.userId !== phone.userId ||
        origin.sessionId === phone.sessionId) return null;
    const refs = subjects.parse(authority.references);
    if (refs.sessionRef === refs.phoneSessionRef) return null;
    const expected = Object.freeze({ ...authority.expected });
    const input = protocol.signingInput(expected);
    if (!input) return null;
    let key: PublicKey | null = null;
    const verify = deviceProof<D>(protocol.verifySignature, async (scope, binding) => {
      key = await authority.activeKey(scope, binding, phone);
      return key;
    });
    const verified = await verify(origin, expected, envelope);
    if (!key || !verified || protocol.signingInput(verified) !== input) return null;

    const row = await authority.claimOnce(verified, phone, key);
    if (row?.status !== "committed" || row.phoneSessionId !== phone.sessionId || protocol.signingInput(row.decision) !== input ||
        row.decidedAtMs >= verified.expiresAtMs) return null;
    const stored = subjects.parse(row.references);
    if (!isDeepStrictEqual(stored, refs)) return null;
    const receipt = { protocol: "braavo.decision-audit", decision: verified.decision,
      receiptRef: row.receiptRef, decidedAtMs: row.decidedAtMs, ...stored };
    return verified.wordsDigest === undefined ? receiptV1.parse({ ...receipt, version: 1 })
      : receiptV2.parse({ ...receipt, version: 2, wordsDigest: verified.wordsDigest });
  } catch {
    return null;
  }
}
