import { z } from "zod";
import { signatureSchema, uuidSchema } from "../run/executor-contract";

// BRA-424 KOD-09 coding completion receipt v1. The server side of the CLI
// seam `CompletionAuthority` (cli src/daemon/code-completion.ts). Domain
// separated from executor statements ("braavo.executor"), device pairing,
// paired reviews and approval receipts: none of those can verify here, and
// a completion statement never verifies as one of them.
export const completionDomain = "braavo.coding-completion";
export const completionVersion = 1;
export const completedKind = "coding.completed.v1";
export const deliveredKind = "coding.delivered.v1";
export const keyDomain = "coding-completion.v1";

// The CLI accepts only these characters for every identity part and receipt.
const part = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const receiptSchema = part;
const ms = z.number().int().positive().max(8_640_000_000_000_000);
const hex64 = z.string().regex(/^[0-9a-f]{64}$/);

export type CompletionIdentity = { account: string; device: string; run: string; attempt: string };

// Exactly the CLI's completionKey(): JSON.stringify(["coding-completion.v1",
// account, device, run, attempt]). Parsed strictly; any other text is no key.
export function completionKey(i: CompletionIdentity): string {
  return JSON.stringify([keyDomain, i.account, i.device, i.run, i.attempt]);
}

export function parseCompletionKey(key: unknown): CompletionIdentity | null {
  if (typeof key !== "string" || key.length > 1024) return null;
  let value: unknown;
  try { value = JSON.parse(key); } catch { return null; }
  if (!Array.isArray(value) || value.length !== 5 || value[0] !== keyDomain) return null;
  const [, account, device, run, attempt] = value as unknown[];
  if (![account, device, run, attempt].every(v => part.safeParse(v).success)) return null;
  const identity = { account, device, run, attempt } as CompletionIdentity;
  // Only the canonical spelling is a key: no whitespace or escape variants.
  return completionKey(identity) === key ? identity : null;
}

// The CLI reads a receipt only from a plain object with exactly these three
// own data properties. Built fresh here, never from stored JSON.
export type CompletedReceipt = { kind: typeof completedKind; key: string; receipt: string };
export type DeliveredReceipt = { kind: typeof deliveredKind; key: string; receipt: string };
export const completedReceipt = (key: string, receipt: string): CompletedReceipt => ({ kind: completedKind, key, receipt });
export const deliveredReceipt = (key: string, receipt: string): DeliveredReceipt => ({ kind: deliveredKind, key, receipt });

// Terminal outcome of one coding attempt. Only "completed" issues a receipt
// that lookup returns; "failed" and "abandoned" are still terminal and still
// take the attempt's single slot, so no later statement can turn them into a
// completion.
export const outcomeSchema = z.enum(["completed", "failed", "abandoned"]);
export type Outcome = z.infer<typeof outcomeSchema>;

const signer = { computerId: uuidSchema, keyId: z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/) };
const proof = { issuedAtMs: ms, signature: signatureSchema };

// Body of the attestation. Tenant and user come from the access token, the
// device is the enrolled computer that signs; the body only names the
// attempt and its terminal outcome. `workHash` is opaque to the server
// (sha256 of the CLI's durable local closure record); it is stored and
// bound, never interpreted.
export const attestSchema = z.strictObject({
  key: z.string().max(1024), outcome: outcomeSchema, workHash: hex64, ...signer, ...proof,
});
// Lookup is signed too: only the attesting computer itself may read its
// receipt, not any client holding the account's access token.
export const lookupSchema = z.strictObject({ key: z.string().max(1024), ...signer, ...proof });
export const deliverSchema = z.strictObject({ key: z.string().max(1024), receipt: receiptSchema, ...signer, ...proof });
export type AttestInput = z.infer<typeof attestSchema>;
export type LookupInput = z.infer<typeof lookupSchema>;
export type DeliverInput = z.infer<typeof deliverSchema>;

export type Actor = { tenantId: string; userId: string };

// Canonical signing inputs. Tenant and user are from server state.
export const completionStatement = {
  attest: (a: Actor, b: { computerId: string; keyId: string; key: string; outcome: Outcome; workHash: string; issuedAtMs: number }) =>
    JSON.stringify([completionDomain, completionVersion, "ES256", "attest", a.tenantId, a.userId,
      b.computerId, b.keyId, b.key, b.outcome, b.workHash, b.issuedAtMs]),
  lookup: (a: Actor, b: { computerId: string; keyId: string; key: string; issuedAtMs: number }) =>
    JSON.stringify([completionDomain, completionVersion, "ES256", "lookup", a.tenantId, a.userId,
      b.computerId, b.keyId, b.key, b.issuedAtMs]),
  deliver: (a: Actor, b: { computerId: string; keyId: string; key: string; receipt: string; issuedAtMs: number }) =>
    JSON.stringify([completionDomain, completionVersion, "ES256", "deliver", a.tenantId, a.userId,
      b.computerId, b.keyId, b.key, b.receipt, b.issuedAtMs]),
};

// A receipt is good for this long after the attestation. Past it the
// attempt can no longer be delivered (the CLI reports "unknown").
export const receiptTtlMs = 24 * 60 * 60 * 1000;
