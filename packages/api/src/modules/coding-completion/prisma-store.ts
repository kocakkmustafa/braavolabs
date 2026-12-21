import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { runWithTenant } from "../../lib/tenant-context";
import { uuidSchema } from "../run/executor-contract";
import type { Actor, Outcome } from "./contract";
import type { Attestation, CodingCompletionStore } from "./service";

// BRA-424 KOD-09 production store over the schema batch 2 objects
// (migration 20261221100000_coding_completion_receipts): the runtime role
// reads coding_completion_attestations under the tenant policy and writes it
// only through the two SECURITY DEFINER functions, which repeat every
// identity, once-only and expiry check under row locks and take both dates
// from the database clock. Every method is one tenant-bound transaction;
// a refusal is null, never an exception.
type Row = {
  tenant_id: string; account: string; run: string; attempt: string; computer_id: string; key_id: string;
  outcome: string; work_hash: string; receipt: string; attested_at: Date; expires_at: Date;
  delivered_at: Date | null; delivered_by: string | null;
};

const outcomes: readonly string[] = ["completed", "failed", "abandoned"];

function toAttestation(r: Row): Attestation | null {
  if (!outcomes.includes(r.outcome)) return null;
  return {
    tenantId: r.tenant_id, account: r.account, run: r.run, attempt: r.attempt,
    computerId: r.computer_id, keyId: r.key_id, outcome: r.outcome as Outcome, workHash: r.work_hash,
    receipt: r.receipt, attestedAt: r.attested_at, expiresAt: r.expires_at,
    deliveredAt: r.delivered_at, deliveredBy: r.delivered_by,
  };
}

// The definers take a uuid; a malformed computer id would raise a cast
// error instead of a refusal, so it is refused here first.
const uuid = (v: string) => uuidSchema.safeParse(v).success;

const inTenant = <T>(a: Actor, work: (tx: Prisma.TransactionClient) => Promise<T>) =>
  runWithTenant(a.tenantId, () => tenantTx(work));

export const prismaCodingCompletionStore: CodingCompletionStore = {
  async liveKey(a, computerId, keyId) {
    if (!uuid(computerId)) return null;
    return inTenant(a, async tx => {
      const k = await tx.executorCredential.findFirst({
        where: { computerId, keyId, tenantId: a.tenantId, userId: a.userId, revokedAt: null },
        select: { publicKey: true },
      });
      return k?.publicKey ?? null;
    });
  },

  async attest(a, row, ttlMs) {
    if (row.tenantId !== a.tenantId || row.account !== a.userId || !uuid(row.computerId)) return null;
    if (!Number.isInteger(ttlMs) || ttlMs < 1 || ttlMs > 86_400_000) return null;
    return inTenant(a, async tx => {
      const [r] = await tx.$queryRaw<(Row & { created: boolean })[]>`
        SELECT * FROM public.attest_coding_completion(${a.tenantId}, ${a.userId}, ${row.run}, ${row.attempt},
          ${row.computerId}::uuid, ${row.keyId}, ${row.outcome}, ${row.workHash}, ${row.receipt}, ${ttlMs}::int)`;
      const stored = r ? toAttestation(r) : null;
      return stored ? { row: stored, created: r.created === true } : null;
    });
  },

  async find(a, account, run, attempt) {
    if (account !== a.userId) return null;
    return inTenant(a, async tx => {
      const r = await tx.codingCompletionAttestation.findUnique({
        where: { tenantId_account_run_attempt: { tenantId: a.tenantId, account, run, attempt } },
      });
      if (!r) return null;
      return toAttestation({
        tenant_id: r.tenantId, account: r.account, run: r.run, attempt: r.attempt, computer_id: r.computerId,
        key_id: r.keyId, outcome: r.outcome, work_hash: r.workHash, receipt: r.receipt, attested_at: r.attestedAt,
        expires_at: r.expiresAt, delivered_at: r.deliveredAt, delivered_by: r.deliveredBy,
      });
    });
  },

  async consume(a, q) {
    if (q.account !== a.userId || !uuid(q.computerId)) return null;
    return inTenant(a, async tx => {
      const [r] = await tx.$queryRaw<Row[]>`
        SELECT * FROM public.consume_coding_completion(${a.tenantId}, ${a.userId}, ${q.run}, ${q.attempt},
          ${q.receipt}, ${q.computerId}::uuid, ${q.keyId})`;
      return r ? toAttestation(r) : null;
    });
  },
};
