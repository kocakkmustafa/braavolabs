/** Ownership failures must bypass both provider failover and replay fallback. */
export class ResumeClaimError extends Error {
  constructor(readonly lost: boolean) {
    super(lost ? "Resume claim was replaced" : "Could not verify resume claim");
  }
}

/** Drain already-started work before the step closes its cost ledger. */
export async function drainDispatches<T>(pending: Promise<T>[], drain: boolean): Promise<T[]> {
  if (!drain) return Promise.all(pending);
  const results = await Promise.allSettled(pending);
  for (const r of results) {
    if (r.status === "rejected" && r.reason instanceof ResumeClaimError) throw r.reason;
  }
  return results.map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
}
