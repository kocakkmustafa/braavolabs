// Server only. Amounts use the same 10^-6 USD scale as Run.costUsd.
export const scopes = ["tenant", "company", "project", "agent", "run", "job"] as const;
export type Scope = (typeof scopes)[number];
export type Balance = Readonly<{
  limit: bigint | null; // Explicitly unconfigured. Missing or malformed data must fail closed.
  spent: bigint;
  open: bigint;
}>;
export type Balances = Readonly<Record<Scope, Balance>>;

export type Call = Readonly<{
  tenantId: string;
  callId: string;
  // Server fingerprint of principal, company, pipeline, agent, run, model and exact request.
  binding: string;
}>;
export type Hold = Readonly<{
  binding: string;
  maximum: bigint;
  state: "open" | "cancelled" | "settled";
  actual?: bigint;
}>;

type Snapshot = {
  authorized: boolean;
  prior: Hold | null;
  balances: Balances | null;
  // Enforceable server bound including all chargeable components, never an estimate.
  maximum: bigint | null;
};
type Change<T> = { result: T; write?: Hold };

/**
 * Serialize on all affected scopes AND (tenantId, callId), even on first insert.
 * Reload authority (including approval), binding, limits, ledger and outstanding
 * holds under lock. Include crossing-period exposure. Reject stale identities.
 * Authorize reconciliation independently of dispatch. Audit in the transaction.
 * Apply write once, posting settled actual to existing accounting atomically.
 * Persist the halt on actual > maximum in that same transaction.
 * Return ONLY the committed result. No provider I/O or automatic dispatch retries.
 */
export interface SpendStore {
  transact<T>(call: Call, action: "reserve" | "resolve", transition: (snapshot: Snapshot) => Change<T>): Promise<T>;
}

type Outcome =
  | { decision: "allow"; reason: "reserved" }
  | { decision: "deny"; reason: Scope | "forbidden" | "duplicate" | "conflict" }
  | { decision: "unknown"; reason: "unbounded" | "incomplete" | "unavailable" };
export type Decision = Outcome & { version: "spend-cap.v1"; maxMicroUsd: string | null };

const reply = (outcome: Outcome, maximum?: bigint): Decision => ({
  version: "spend-cap.v1",
  ...outcome,
  maxMicroUsd: maximum?.toString() ?? null,
});

export function money(value: unknown): value is bigint {
  return typeof value === "bigint" && value >= 0n;
}

function valid(call: Call): boolean {
  return [call.tenantId, call.callId, call.binding].every((value) => typeof value === "string" && value.trim().length > 0);
}

export async function reserve(store: SpendStore, key: Call): Promise<Decision> {
  const call = Object.freeze({ ...key });
  if (!valid(call)) return reply({ decision: "deny", reason: "forbidden" });
  try {
    return await store.transact<Decision>(call, "reserve", ({ authorized, prior, balances, maximum }) => {
      if (authorized !== true) return { result: reply({ decision: "deny", reason: "forbidden" }) };
      if (prior !== null) {
        const reason = prior?.binding === call.binding ? "duplicate" : "conflict";
        return { result: reply({ decision: "deny", reason }) };
      }
      if (!money(maximum) || maximum === 0n) {
        return { result: reply({ decision: "unknown", reason: "unbounded" }) };
      }
      for (const scope of scopes) {
        const row = balances?.[scope];
        if (!row || !money(row.spent) || !money(row.open) || (row.limit !== null && !money(row.limit))) {
          return { result: reply({ decision: "unknown", reason: "incomplete" }) };
        }
        if (row.limit !== null && row.spent + row.open + maximum > row.limit) {
          return { result: reply({ decision: "deny", reason: scope }, maximum) };
        }
      }
      return {
        result: reply({ decision: "allow", reason: "reserved" }, maximum),
        write: { binding: call.binding, maximum, state: "open" },
      };
    });
  } catch {
    return reply({ decision: "unknown", reason: "unavailable" });
  }
}

type Receipt = { kind: "proven-no-charge" } | { kind: "final"; actual: bigint };
type Resolution = "cancelled" | "settled" | "overrun" | "duplicate" | "conflict" | "unknown";

// Trusted final evidence only. Stop, timeout, disconnect or ambiguous dispatch leave the hold open.
export async function resolveHold(store: SpendStore, key: Call, receipt: Receipt): Promise<Resolution> {
  const call = Object.freeze({ ...key });
  const actual = receipt?.kind === "final" ? receipt.actual : null;
  if (!valid(call) || (receipt?.kind !== "proven-no-charge" && !money(actual))) return "unknown";
  try {
    return await store.transact<Resolution>(call, "resolve", ({ authorized, prior }) => {
      if (authorized !== true || !prior || prior.binding !== call.binding || !money(prior.maximum)) {
        return { result: "conflict" };
      }
      const state = actual === null ? "cancelled" : "settled";
      const overrun = actual !== null && actual > prior.maximum;
      if (prior.state !== "open") {
        if (prior.state !== state || prior.actual !== (actual ?? undefined)) return { result: "conflict" };
        return { result: overrun ? "overrun" : "duplicate" };
      }
      // Never clip an anomalous bill. Surface the breach for immediate halt and investigation.
      return {
        result: overrun ? "overrun" : state,
        write: { ...prior, state, actual: actual ?? undefined },
      };
    });
  } catch {
    return "unknown";
  }
}
