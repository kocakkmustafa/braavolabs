import { createHash } from "node:crypto";
import { z } from "zod";
import type { Scope } from "./contract";

// AJS-08. Where a phone finds the receipt of its own signed Stop again after a
// lost answer. Only a short-lived pointer: the database stays the one source of
// the receipt and of the authority to read it. The pointer is written before
// the commit, so a rolled back Stop leaves one that leads nowhere, and a commit
// whose answer never arrived can still be found.
const ttlSeconds = 15 * 60; // longer than any phone session, which must still be live to read
const waitMs = 1000;
const pointer = z.strictObject({ receiptId: z.uuid(), runId: z.string().min(1).max(200) });
export type StopPointer = z.infer<typeof pointer>;

// The attempt is named by what only this phone session knows about it. Hashed,
// so neither the nonce nor an id stands in a key.
function key(phone: Scope, approvalId: string, nonce: string) {
  return "paired-stop:" + createHash("sha256")
    .update(JSON.stringify([phone.tenantId, phone.userId, phone.sessionId, approvalId, nonce])).digest("hex");
}

// Redis must never hold the pairing transaction open or fail the record.
async function bounded<T>(work: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work(), new Promise<null>(done => { timer = setTimeout(() => done(null), waitMs); })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function keepStopPointer(phone: Scope, approvalId: string, nonce: string, value: StopPointer) {
  await bounded(async () => {
    const { redis } = await import("../../lib/redis");
    await redis.set(key(phone, approvalId, nonce), JSON.stringify(value), "EX", ttlSeconds);
  });
}

export async function findStopPointer(phone: Scope, approvalId: string, nonce: string): Promise<StopPointer | null> {
  const raw = await bounded(async () => {
    const { redis } = await import("../../lib/redis");
    return redis.get(key(phone, approvalId, nonce));
  });
  if (!raw) return null;
  try { return pointer.parse(JSON.parse(raw)); } catch { return null; }
}
