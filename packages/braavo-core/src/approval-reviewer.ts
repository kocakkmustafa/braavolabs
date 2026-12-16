/**
 * BRA-503. Automatic triage for pending exact-action approvals. Local
 * warnings are deterministic. An optional, separately provisioned reviewer
 * can only add a warning. This module supplies no tools, prompts, credentials,
 * network transport, decision or grant. Never feed its output to /decide.
 */
import { z } from "zod";

const facts = z.strictObject({
  // INPUT requires an actual answer and is never reviewed here.
  type: z.enum(["SPEND", "EXTERNAL_CONTROL", "HANDOFF", "SANDBOX_ESCAPE"]),
  risk: z.enum(["low", "medium", "high"]),
  transfer: z.enum(["none", "external", "unknown"]),
  restriction: z.enum(["inherit", "require-approval", "deny"]),
});
const id = z.string().regex(/^[A-Za-z0-9_:-]{1,200}$/);
const pending = z.strictObject({
  tenantId: id, agentId: id, runId: id, approvalId: id,
  status: z.literal("PENDING"),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{32}$/),
  actionHash: z.string().regex(/^v1:[0-9a-f]{64}$/),
  expiresAtMs: z.number().int().positive().max(8_640_000_000_000_000),
  policyRevision: z.number().int().positive(),
  facts,
});
const finding = z.strictObject({
  flag: z.enum(["CHECK_SCOPE", "CHECK_DESTINATION", "CHECK_COST", "CHECK_PERMISSIONS"]),
});

export type Snapshot = z.infer<typeof pending>;
export type Reviewer = (input: Readonly<Snapshot["facts"]>, signal: AbortSignal) => Promise<unknown>;
type Flag = Snapshot["facts"]["type"] | "HIGH_RISK" | "EXTERNAL_TRANSFER" | "UNKNOWN_TRANSFER"
  | "APPROVAL_REQUIRED" | "POLICY_DENIED" | z.infer<typeof finding>["flag"];
export interface Advisory {
  kind: "advisory";
  source: "local" | "assisted" | "unavailable";
  flags: readonly Flag[];
}

async function consult(agent: Reviewer, input: Snapshot["facts"], timeLeft: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const controller = new AbortController();
    const limit = Math.min(timeLeft, 5000);
    const started = Date.now();
    const monotonic = performance.now();
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, limit);
    });
    const reply = await Promise.race([deadline, agent(Object.freeze(input), controller.signal)]);
    const result = finding.safeParse(reply);
    // A busy event loop can resolve a late reply before firing the timer.
    // Check elapsed time independently, including at the exact deadline.
    const elapsed = Date.now() - started;
    if (elapsed < 0 || elapsed >= limit || performance.now() - monotonic >= limit) return null;
    return result.success ? result.data.flag : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * readCurrent must return the trusted, active record for the same screen
 * and identity at each call. Never use a snapshot supplied by the reviewer.
 * A changed or expired record discards even successful advice. The caller
 * must still recheck authority and freshness before displaying or acting.
 */
export async function review(readCurrent: () => unknown, agent?: Reviewer): Promise<Advisory | null> {
  try {
    const before = pending.safeParse(readCurrent());
    if (!before.success) return null;
    const { facts: input, expiresAtMs } = before.data;
    const timeLeft = expiresAtMs - Date.now();
    if (timeLeft <= 0) return null;

    const flags: Flag[] = [input.type];
    if (input.risk === "high") flags.push("HIGH_RISK");
    if (input.transfer === "external") flags.push("EXTERNAL_TRANSFER");
    if (input.transfer === "unknown") flags.push("UNKNOWN_TRANSFER");
    if (input.restriction === "require-approval") flags.push("APPROVAL_REQUIRED");
    if (input.restriction === "deny") flags.push("POLICY_DENIED");

    let source: Advisory["source"] = "local";
    if (agent && input.restriction !== "deny") {
      const extra = await consult(agent, input, timeLeft);
      if (extra) flags.push(extra);
      source = extra ? "assisted" : "unavailable";
    }
    const after = pending.safeParse(readCurrent());
    // Both snapshots are flat primitives plus the same fixed-order facts schema.
    if (!after.success || Date.now() >= expiresAtMs || JSON.stringify(before.data) !== JSON.stringify(after.data)) return null;
    return { kind: "advisory", source, flags };
  } catch {
    return null;
  }
}
