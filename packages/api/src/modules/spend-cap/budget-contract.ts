// Metadata-only budget contract (founder spending policy 2026-12-20, point 6).
//
// A budget decision needs the route, model, a worst-case cost and the scope
// ids. It never needs a prompt, a reply or a credential, so an executor on the
// customer's own machine (CLI, desktop) can be held to the same budget without
// sending content or keys to Braavolabs. The schemas are strict: an extra field
// (for example "messages" or "apiKey") is rejected, not ignored.
import { z } from "zod";
import type { SpendRoute } from "./route-policy";

const id = z.string().min(1).max(200);
const micros = z.string().regex(/^(0|[1-9]\d{0,18})$/);

export const BudgetQuerySchema = z.object({
  version: z.literal("budget-query.v1"),
  callId: id,
  route: z.enum(["platform", "tenant-key", "subscription", "local"]),
  provider: z.string().min(1).max(40),
  model: z.string().min(1).max(200),
  /** Pre-call worst case in micro-USD. null = price unknown (never zero). */
  worstCaseMicros: micros.nullable(),
  scope: z.object({ companyId: id, projectId: id.optional(), agentId: id.optional(), taskId: id.optional() }).strict(),
}).strict();
export type BudgetQuery = z.infer<typeof BudgetQuerySchema>;

export const UsageReportSchema = z.object({
  version: z.literal("usage-report.v1"),
  callId: id,
  inputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  outputTokens: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** Settled cost in micro-USD. null = unknown (recorded as unknown, never zero). */
  costMicros: micros.nullable(),
}).strict();
export type UsageReport = z.infer<typeof UsageReportSchema>;

export const budgetScopes = ["company", "project", "agent", "task"] as const;
export type BudgetScope = (typeof budgetScopes)[number];
/** A customer budget on the customer's own API spend. limit null = not set. */
export type ScopeBudget = Readonly<{ scope: BudgetScope; limit: bigint | null; spent: bigint; open: bigint }>;

export type BudgetDecision = Readonly<
  | { version: "budget-decision.v1"; decision: "allow"; reason: "local-exempt" | "subscription" | "no-budget" | "within-budget";
      holdMicros: string | null }
  // Our budget: stop, there is no approval path.
  | { version: "budget-decision.v1"; decision: "stop"; reason: "platform-off"; approval: "none" }
  // A customer budget: the operation stops; the phone may offer raise-limit or terminate (MAL-04 / AJS-03).
  | { version: "budget-decision.v1"; decision: "stop"; reason: `${BudgetScope}-budget` | "price-unknown" | "invalid";
      approval: "raise-or-terminate" | "none"; scope?: BudgetScope }
>;

const allow = (reason: Extract<BudgetDecision, { decision: "allow" }>["reason"], hold: bigint | null): BudgetDecision =>
  ({ version: "budget-decision.v1", decision: "allow", reason, holdMicros: hold === null ? null : hold.toString() });

function validBudget(b: ScopeBudget | undefined): b is ScopeBudget {
  return !!b && budgetScopes.includes(b.scope) && typeof b.spent === "bigint" && b.spent >= 0n &&
    typeof b.open === "bigint" && b.open >= 0n && (b.limit === null || (typeof b.limit === "bigint" && b.limit >= 0n));
}

/**
 * Pure decision. `budgets` are the customer's budgets for the query's scope
 * ids, read where the call is made. Missing or malformed budget data fails
 * closed. A customer budget of 0 allows no paid call (0 is never unlimited).
 */
export function decideBudget(raw: unknown, budgets: readonly ScopeBudget[]): BudgetDecision {
  const parsed = BudgetQuerySchema.safeParse(raw);
  const invalid: BudgetDecision = { version: "budget-decision.v1", decision: "stop", reason: "invalid", approval: "none" };
  if (!parsed.success) return invalid;
  const query = parsed.data;
  const route: SpendRoute = query.route;
  // Platform keys: the cap is the constant 0, which means OFF (never unlimited).
  // No approval path. platformRouteAllows(worst) is false for every amount.
  if (route === "platform") {
    return { version: "budget-decision.v1", decision: "stop", reason: "platform-off", approval: "none" };
  }
  // Local models: no artificial token or task limits.
  if (route === "local") return allow("local-exempt", null);
  // A permitted subscription is a flat fee on the customer's own account, not metered API spend.
  if (route === "subscription") return allow("subscription", null);
  if (!budgets.every(validBudget)) return invalid;
  const set = budgets.filter(b => b.limit !== null);
  const worst = query.worstCaseMicros === null ? null : BigInt(query.worstCaseMicros);
  // No customer budget set: no platform-imposed limit on the customer's own key.
  if (set.length === 0) return allow("no-budget", worst);
  if (worst === null || worst === 0n) {
    return { version: "budget-decision.v1", decision: "stop", reason: "price-unknown", approval: "raise-or-terminate" };
  }
  for (const scope of budgetScopes) {
    for (const b of set) {
      if (b.scope === scope && b.limit !== null && b.spent + b.open + worst > b.limit) {
        return { version: "budget-decision.v1", decision: "stop", reason: `${scope}-budget`, approval: "raise-or-terminate", scope };
      }
    }
  }
  return allow("within-budget", worst);
}

// ── Accept-once metadata ledger ─────────────────────────────────────────

export type LedgerEntry = Readonly<{
  callId: string; binding: string; holdMicros: bigint | null;
  state: "open" | "settled"; costMicros: bigint | null; inputTokens?: number; outputTokens?: number;
}>;
export type LedgerResult =
  | { status: "reserved" | "duplicate" | "settled" | "already-settled"; entry: LedgerEntry }
  | { status: "conflict" | "unknown-call" | "invalid" };

/**
 * Accepts each callId once. A redelivered identical request is a duplicate
 * (no second hold); a different request under the same callId is a conflict.
 * Settlement is accepted once; an identical resend is idempotent, a different
 * report is a conflict. Unknown cost stays null, never zero.
 */
export class MetadataLedger {
  private readonly rows = new Map<string, LedgerEntry>();

  reserve(callId: string, binding: string, decision: BudgetDecision): LedgerResult {
    if (!callId || !binding || decision.decision !== "allow") return { status: "invalid" };
    const prior = this.rows.get(callId);
    if (prior) return prior.binding === binding ? { status: "duplicate", entry: prior } : { status: "conflict" };
    const entry: LedgerEntry = Object.freeze({ callId, binding, state: "open",
      holdMicros: decision.holdMicros === null ? null : BigInt(decision.holdMicros), costMicros: null });
    this.rows.set(callId, entry);
    return { status: "reserved", entry };
  }

  /** `binding` is the request fingerprint the call was reserved under. */
  settle(raw: unknown, binding: string): LedgerResult {
    const parsed = UsageReportSchema.safeParse(raw);
    if (!parsed.success) return { status: "invalid" };
    const report = parsed.data;
    const prior = this.rows.get(report.callId);
    if (!prior) return { status: "unknown-call" };
    if (prior.binding !== binding) return { status: "conflict" };
    const cost = report.costMicros === null ? null : BigInt(report.costMicros);
    if (prior.state === "settled") {
      const same = prior.costMicros === cost && prior.inputTokens === report.inputTokens && prior.outputTokens === report.outputTokens;
      return same ? { status: "already-settled", entry: prior } : { status: "conflict" };
    }
    const entry: LedgerEntry = Object.freeze({ ...prior, state: "settled", costMicros: cost,
      inputTokens: report.inputTokens, outputTokens: report.outputTokens });
    this.rows.set(report.callId, entry);
    return { status: "settled", entry };
  }

  /** Settled known cost, open worst-case holds, and calls whose cost is unknown. */
  totals() {
    let settled = 0n, open = 0n, unknownCost = 0, unknownOpen = 0;
    for (const row of this.rows.values()) {
      if (row.state === "open") {
        if (row.holdMicros === null) unknownOpen++;
        else open += row.holdMicros;
      } else if (row.costMicros === null) unknownCost++;
      else settled += row.costMicros;
    }
    return { settledMicros: settled, openMicros: open, unknownCostCalls: unknownCost, unknownOpenCalls: unknownOpen };
  }
}
