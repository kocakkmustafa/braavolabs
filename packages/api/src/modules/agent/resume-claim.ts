/** Ownership failures must bypass both provider failover and replay fallback. */
export class ResumeClaimError extends Error {
  constructor(readonly lost: boolean) {
    super(lost ? "Resume claim was replaced" : "The work could not be saved, so the run stopped. Look whether its last action happened before you start it again.");
  }
}

/** Retry a failed read once. A persistent outage is not evidence of takeover.
 * Use the ownership-guarded failure exit in that case. Parallel siblings share
 * the first stop so an older successful read cannot restart dispatch. */
export function createResumeGuard(isOwner: () => Promise<boolean>): () => Promise<void> {
  let stopped: ResumeClaimError | undefined;
  return async () => {
    if (stopped) throw stopped;
    let owned: boolean;
    try {
      owned = await isOwner().catch(isOwner);
    } catch {
      stopped ??= new ResumeClaimError(false);
      throw stopped;
    }
    if (!owned) stopped ??= new ResumeClaimError(true);
    if (stopped) throw stopped;
  };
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
