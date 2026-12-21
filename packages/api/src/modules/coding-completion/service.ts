import { randomBytes } from "node:crypto";
import { executorContractEnabled } from "../run/executor-dispatch";
import { fresh, verifyStatement } from "../run/executor-contract";
import {
  attestSchema, completedReceipt, completionStatement, deliverSchema, deliveredReceipt, lookupSchema,
  parseCompletionKey, receiptTtlMs, type Actor, type CompletedReceipt, type DeliveredReceipt, type Outcome,
} from "./contract";

// BRA-424 KOD-09 coding completion service. Internal and OFF: requires the
// executor contract (enrolled computers) and CODING_COMPLETION_RECEIPTS,
// each literally "true". See coding-completion.md.
export const codingCompletionEnabled = () =>
  executorContractEnabled() && process.env.CODING_COMPLETION_RECEIPTS === "true";

// One terminal attestation per tenant/account/run/attempt. The device is
// the enrolled computer whose key signed it; the receipt is server-made.
export type Attestation = {
  tenantId: string; account: string; run: string; attempt: string;
  computerId: string; keyId: string; outcome: Outcome; workHash: string;
  receipt: string; attestedAt: Date; expiresAt: Date;
  deliveredAt: Date | null; deliveredBy: string | null;
};

// The persistence boundary. The production store is the shared-schema
// request (KOD-09-schema-request.md): every method is one database
// transaction and the checks below are repeated there under row locks; the
// service never relies on a read it made earlier for a write.
export interface CodingCompletionStore {
  // Public key of a live (unrevoked) enrolled computer key of this actor.
  liveKey(actor: Actor, computerId: string, keyId: string): Promise<string | null>;
  // Insert once per (tenant, account, run, attempt), undelivered, with
  // attested_at and expires_at = attested_at + ttlMs from ONE database clock
  // reading. Returns the stored row (which may be an earlier one) and
  // whether this call created it. Writes activity_log
  // `coding.completion.attested` only when created.
  attest(actor: Actor, row: Omit<Attestation, "deliveredAt" | "deliveredBy" | "attestedAt" | "expiresAt">, ttlMs: number)
    : Promise<{ row: Attestation; created: boolean } | null>;
  // Read the attestation of this attempt for this actor (tenant + account).
  find(actor: Actor, account: string, run: string, attempt: string): Promise<Attestation | null>;
  // Atomic once-only delivery. Locks the attestation and the computer key;
  // stamps delivered_at/delivered_by only when: same tenant and account,
  // outcome completed, receipt equal, same attesting computer and key, key
  // still live, not delivered, not expired (database clock). Writes the
  // delivery ack and activity_log `coding.completion.delivered` in the same
  // transaction. Returns the stamped row, or null for every refusal.
  consume(actor: Actor, q: { account: string; run: string; attempt: string; receipt: string; computerId: string; keyId: string })
    : Promise<Attestation | null>;
}

let configured: CodingCompletionStore | null = null;
export function configureCodingCompletionStore(store: CodingCompletionStore | null) { configured = store; }
export const codingCompletionStore = () => configured;

const newReceipt = () => randomBytes(24).toString("base64url");

type Deps = { store: CodingCompletionStore; now?: () => number };

// Terminal attestation. The signer must be a live enrolled computer of the
// authenticated actor, the key must name that actor's account and that
// computer, and the signed statement must be fresh. Repeating the same
// statement content is idempotent (same receipt back, nothing new); any
// different terminal statement for an attempt already attested is refused,
// so a failed attempt can never later become a completion and a second
// device can never attest an attempt another device holds.
export async function attestCompletion(deps: Deps, actor: Actor, body: unknown):
  Promise<{ outcome: Outcome; receipt: CompletedReceipt | null } | null> {
  const input = attestSchema.safeParse(body);
  if (!input.success) return null;
  const b = input.data;
  const id = parseCompletionKey(b.key);
  if (!id || id.account !== actor.userId || id.device !== b.computerId) return null;
  const now = (deps.now ?? Date.now)();
  if (!fresh(b.issuedAtMs, now)) return null;
  const publicKey = await deps.store.liveKey(actor, b.computerId, b.keyId);
  if (!publicKey) return null;
  if (!(await verifyStatement(publicKey, b.signature, completionStatement.attest(actor, b)))) return null;
  const out = await deps.store.attest(actor, {
    tenantId: actor.tenantId, account: id.account, run: id.run, attempt: id.attempt,
    computerId: b.computerId, keyId: b.keyId, outcome: b.outcome, workHash: b.workHash,
    receipt: newReceipt(),
  }, receiptTtlMs);
  if (!out) return null;
  const r = out.row;
  if (r.tenantId !== actor.tenantId || r.account !== id.account || r.run !== id.run || r.attempt !== id.attempt ||
    r.computerId !== b.computerId || r.keyId !== b.keyId || r.outcome !== b.outcome || r.workHash !== b.workHash) return null;
  // The receipt goes out only while it can still be delivered.
  const open = r.outcome === "completed" && !r.deliveredAt && r.expiresAt.getTime() > now;
  return { outcome: r.outcome, receipt: open ? completedReceipt(b.key, r.receipt) : null };
}

// CompletionAuthority.lookup(key). Only the attesting computer itself,
// proven by a fresh signature of its live enrolled key over the key, for
// the actor's own account, while the completed receipt is undelivered and
// unexpired. Everything else is null (the CLI reports "unknown").
export async function lookupCompletion(deps: Deps, actor: Actor, body: unknown): Promise<CompletedReceipt | null> {
  const input = lookupSchema.safeParse(body);
  if (!input.success) return null;
  const b = input.data;
  const id = parseCompletionKey(b.key);
  if (!id || id.account !== actor.userId || id.device !== b.computerId) return null;
  const now = (deps.now ?? Date.now)();
  if (!fresh(b.issuedAtMs, now)) return null;
  const publicKey = await deps.store.liveKey(actor, b.computerId, b.keyId);
  if (!publicKey) return null;
  if (!(await verifyStatement(publicKey, b.signature, completionStatement.lookup(actor, b)))) return null;
  const row = await deps.store.find(actor, id.account, id.run, id.attempt);
  if (!row || row.tenantId !== actor.tenantId || row.account !== id.account || row.run !== id.run ||
    row.attempt !== id.attempt || row.computerId !== b.computerId || row.keyId !== b.keyId) return null;
  if (row.outcome !== "completed" || row.deliveredAt) return null;
  // Application clock here; the store's consume decides expiry on the
  // database clock, so a skew only ever turns into "unknown".
  if (row.expiresAt.getTime() <= now) return null;
  return completedReceipt(b.key, row.receipt);
}

// CompletionAuthority.consumeOnce(key, receipt). The authorized sender is
// the live enrolled computer that attested, proven by a fresh signature
// over the key and receipt. The store stamps the delivery once per
// account/run/attempt across every device; a replay, a second device, a
// lost-reply retry or an expired receipt gets null, never a second ack.
export async function deliverCompletion(deps: Deps, actor: Actor, body: unknown): Promise<DeliveredReceipt | null> {
  const input = deliverSchema.safeParse(body);
  if (!input.success) return null;
  const b = input.data;
  const id = parseCompletionKey(b.key);
  if (!id || id.account !== actor.userId || id.device !== b.computerId) return null;
  if (!fresh(b.issuedAtMs, (deps.now ?? Date.now)())) return null;
  const publicKey = await deps.store.liveKey(actor, b.computerId, b.keyId);
  if (!publicKey) return null;
  if (!(await verifyStatement(publicKey, b.signature, completionStatement.deliver(actor, b)))) return null;
  const row = await deps.store.consume(actor, {
    account: id.account, run: id.run, attempt: id.attempt, receipt: b.receipt, computerId: b.computerId, keyId: b.keyId,
  });
  // Defence in depth: only a row this call stamped for exactly this attempt,
  // receipt and signer counts as an acknowledgement.
  if (!row || row.tenantId !== actor.tenantId || row.receipt !== b.receipt || row.computerId !== b.computerId ||
    row.keyId !== b.keyId || row.account !== id.account || row.run !== id.run || row.attempt !== id.attempt ||
    row.outcome !== "completed" || !row.deliveredAt || row.deliveredBy !== b.computerId) return null;
  return deliveredReceipt(b.key, b.receipt);
}
