// EKP-03 c: what a loop on a member's own key may dial. No imports from the
// provider modules, so the transport (services/ai-client) can check it.
import { AsyncLocalStorage } from "node:async_hooks";

type Payer = Readonly<{ runId: string; userId: string }>;
const payer = new AsyncLocalStorage<Payer>();
const requester = new AsyncLocalStorage<string>();
const released = new WeakSet<object>();

/** Everything `work` awaits, tools included, may only dial with this member's released key. */
export function withMemberPayer<T>(who: Payer, work: () => T): T {
  return payer.run(Object.freeze({ ...who }), work);
}
export const currentMemberPayer = (): Payer | undefined => payer.getStore();

/** Mark a config that carries a key just released by the locked run-owner selection. */
export function releaseMemberConfig<T extends object>(config: T): T {
  released.add(config);
  return config;
}

/**
 * Transport check. Inside a member-key loop any other credential (a tool that
 * dials the company's link, a stale config) is refused before the wire.
 */
export function assertMemberPayerConfig(config: object): void {
  if (payer.getStore() && !released.has(config)) throw new Error("Provider spend blocked: member-key-only");
}

/** The authenticated person whose request acts on the run directly (a step rerun). */
export function withRunRequester<T>(userId: string, work: () => T): T {
  return requester.run(userId, work);
}
export const currentRunRequester = (): string | undefined => requester.getStore();
