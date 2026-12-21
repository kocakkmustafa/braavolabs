import type { Actor } from "../contract";
import type { Attestation, CodingCompletionStore } from "../service";

// Test-only reference store. Mirrors the requested database semantics
// (KOD-09-schema-request.md) with JavaScript's single thread standing in
// for the row locks: every method runs its checks and write without an
// await in between, so concurrent calls serialize exactly like the
// once-only UPDATE ... WHERE delivered_at IS NULL in the function.
export function memoryStore(clock: () => number) {
  const keys = new Map<string, { publicKey: string; revoked: boolean }>();
  const rows = new Map<string, Attestation>();
  const audit: { action: string; tenantId: string; run: string; attempt: string }[] = [];
  const keyOf = (a: Actor, computerId: string, keyId: string) => JSON.stringify([a.tenantId, a.userId, computerId, keyId]);
  const rowOf = (tenantId: string, account: string, run: string, attempt: string) => JSON.stringify([tenantId, account, run, attempt]);
  const live = (a: Actor, computerId: string, keyId: string) => {
    const k = keys.get(keyOf(a, computerId, keyId));
    return k && !k.revoked ? k.publicKey : null;
  };
  const store: CodingCompletionStore = {
    async liveKey(a, computerId, keyId) { return live(a, computerId, keyId); },
    async attest(a, row, ttlMs) {
      if (row.tenantId !== a.tenantId || row.account !== a.userId || !live(a, row.computerId, row.keyId)) return null;
      if (ttlMs <= 0 || ttlMs > 24 * 60 * 60 * 1000) return null;
      const id = rowOf(a.tenantId, row.account, row.run, row.attempt);
      const existing = rows.get(id);
      if (existing) return { row: { ...existing }, created: false };
      const at = clock(); // one store clock reading for both dates
      const stored: Attestation = { ...row, attestedAt: new Date(at), expiresAt: new Date(at + ttlMs), deliveredAt: null, deliveredBy: null };
      rows.set(id, stored);
      audit.push({ action: "coding.completion.attested", tenantId: a.tenantId, run: row.run, attempt: row.attempt });
      return { row: { ...stored }, created: true };
    },
    async find(a, account, run, attempt) {
      if (account !== a.userId) return null;
      const r = rows.get(rowOf(a.tenantId, account, run, attempt));
      return r ? { ...r } : null;
    },
    async consume(a, q) {
      if (q.account !== a.userId) return null;
      const r = rows.get(rowOf(a.tenantId, q.account, q.run, q.attempt));
      if (!r || r.outcome !== "completed" || r.receipt !== q.receipt || r.deliveredAt) return null;
      if (r.computerId !== q.computerId || r.keyId !== q.keyId || !live(a, q.computerId, q.keyId)) return null;
      if (r.expiresAt.getTime() <= clock()) return null;
      r.deliveredAt = new Date(clock());
      r.deliveredBy = q.computerId;
      audit.push({ action: "coding.completion.delivered", tenantId: a.tenantId, run: q.run, attempt: q.attempt });
      return { ...r };
    },
  };
  return {
    store, rows, audit,
    enroll(a: Actor, computerId: string, keyId: string, publicKey: string) { keys.set(keyOf(a, computerId, keyId), { publicKey, revoked: false }); },
    revoke(a: Actor, computerId: string, keyId: string) { const k = keys.get(keyOf(a, computerId, keyId)); if (k) k.revoked = true; },
  };
}
