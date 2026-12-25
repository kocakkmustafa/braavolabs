// GUV-03: which run this code is working on, and under which owner number. No imports: transition.ts and heartbeat.ts read it.
import { AsyncLocalStorage } from "node:async_hooks";

export interface RunOwner {
  tenantId: string;
  runId: string;
  /** runs.owner_fence as this worker took the run. A higher number in the database = another worker took it since. */
  fence: number;
  /** The worker before this one never gave the run back. */
  takenOver: boolean;
}

const store = new AsyncLocalStorage<RunOwner>();

export const runAsOwner = <T>(owner: RunOwner, fn: () => T): T => store.run(owner, fn);

/** The owner this call works for, only if it is the owner of exactly this run. Always undefined while RUN_SINGLE_OWNER is off. */
export function currentRunOwner(runId: string | null | undefined): RunOwner | undefined {
  const owner = store.getStore();
  return owner && owner.runId === runId ? owner : undefined;
}

/** For the `where` of a write to `runs`: a worker that lost the run changes no row. Empty without an owner. */
export function ownerWhere(runId: string): { ownerFence?: number } {
  const owner = currentRunOwner(runId);
  return owner ? { ownerFence: owner.fence } : {};
}
