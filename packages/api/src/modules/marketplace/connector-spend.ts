/**
 * ENT-06 (BRA-489): one budget and approval rule for MCP connector tools.
 *
 * A connector install that carries a spend cap (`spendCapUsd`) is a PRICED connector: its tools can cost the customer money.
 * Behind MCP_SPEND_PARITY (default OFF) such a tool is a paid tool exactly like the built-in paid tools (BRA-227): it declares a
 * upper bound per call (`estimateCostUsd`: what is left of the cap), says the customer pays (`paidBy: "tenant"`) and is money-touching, so the
 * executor runs it only on the governed path: an exact-action approval grant, the run's budget share, the per-run paid call cap,
 * a spend record before dispatch and settlement from the cost the connector reports. Wherever that path does not exist it is
 * refused: under PROVIDER_SPEND_CAP (unless CAPPED_CONNECTOR_CALLS is on too, see `paidCallClosedByCap`), in hierarchical loops, in ungoverned loops and with EXACT_ACTION_APPROVAL off.
 *
 * An install without a cap is UNPRICED. If one of its calls still reports a cost, that money was spent outside the budget: the
 * cost is recorded and the install is capped at what it has already spent, so every later call is refused until an admin sets a
 * cap (which makes it priced). Flag OFF: nothing here runs and connector tools behave exactly as before.
 */
import { isExactActionApprovalEnabled } from "../approval/exact-action";
import type { ToolMeta } from "../agent/registry";

/** The most one connector call may report (the runtime has always clamped reported cost to this). */
export const MCP_COST_CEILING_USD = 100;

export function mcpSpendParityEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCP_SPEND_PARITY === "true";
}

/**
 * May a priced connector call run under the provider spend cap? CAPPED_CONNECTOR_CALLS (default OFF) counts only together with the
 * three switches it is built on. Such a call reserves its approved estimate against every limit the cap checks (lib/connector-ceiling.ts).
 */
export function cappedConnectorCallsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CAPPED_CONNECTOR_CALLS === "true" && env.PROVIDER_SPEND_CAP === "true" && mcpSpendParityEnabled(env) && isExactActionApprovalEnabled(env);
}

/**
 * The one rule for a paid tool under the provider spend cap: closed, except a priced connector the customer pays. The built-in paid
 * tools (image, video, voice, research) stay closed whatever the switches say. Without the cap this closes nothing.
 */
export function paidCallClosedByCap(meta: ToolMeta | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PROVIDER_SPEND_CAP !== "true") return false;
  const estimated = typeof meta?.estimateCostUsd === "function";
  if (!meta?.paidExternalCall && !estimated) return false;
  return !(estimated && meta?.connector && meta.paidBy === "tenant" && !meta.paidExternalCall && cappedConnectorCallsEnabled(env));
}

/** FREE_CONNECTOR_MARK (default OFF): an administrator can mark an install as free (free-mark.ts). */
export function freeMarkEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.FREE_CONNECTOR_MARK === "true";
}

/** Under the provider spend cap the mark is asked for; without the cap it can only be set. */
export function freeMarkAsked(env: NodeJS.ProcessEnv = process.env): boolean {
  return freeMarkEnabled(env) && env.PROVIDER_SPEND_CAP === "true";
}

/**
 * Is an install closed because nothing says what it costs? Under the provider spend cap an install without a cap runs only when it is
 * marked as free and has never reported a cost. One with a cap follows the rules for its cap, whatever the mark says. A cap of 0 is no cap:
 * nobody can set it, it is what a first cost below one cent leaves behind.
 */
export function closedWithoutMark(install: { spendCapUsd?: unknown; markedFree: boolean; costReported: boolean }, spentUsd: number, env: NodeJS.ProcessEnv = process.env): boolean {
  return freeMarkAsked(env) && finitePositive(install.spendCapUsd) === null && !(install.markedFree === true && !install.costReported && spentUsd === 0);
}

/** Compile-time only: a call that leaves out what was read about the mark or the cost must not compile. */
type MustBeRead<T extends Record<"markedFree" | "costReported", boolean>> = T;
export type FreeMarkInstall = MustBeRead<Parameters<typeof closedWithoutMark>[0]>;


/** Does an answer say, in either of its two fields, that the call was not free? What nobody can read (a text, a negative) is no proof of free. */
export function saysItCosts(...metas: (Record<string, unknown> | undefined)[]): boolean {
  return metas.some(meta => (meta?.costUsd ?? 0) !== 0);
}

function finitePositive(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : v && typeof v === "object" ? Number(String(v)) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The per-call upper bound of a priced install in USD: what is left of its cap in whole cents, never above the runtime ceiling.
 * 0 = nothing left; null = unpriced. An approval is bound to this amount: when another call spends in between, the approved one no
 * longer matches and must be asked again at the new amount. So an approved call never reaches beyond the cap.
 */
export function connectorCallCeilingUsd(install: { spendCapUsd?: unknown }, spentUsd = 0): number | null {
  const cap = finitePositive(install.spendCapUsd);
  if (cap === null) return null;
  // toPrecision first: 4 - 1.1 is 2.8999999999999999 and must stay 2.90
  const left = Math.floor(Number(((cap - spentUsd) * 100).toPrecision(12))) / 100;
  return left > 0 ? Math.min(left, MCP_COST_CEILING_USD) : 0;
}

/** The tool meta of a priced connector tool: the risk meta raised to a governed paid tool. */
export function pricedConnectorMeta(base: ToolMeta, price: { ceilingUsd: number; connector?: ToolMeta["connector"] }): ToolMeta {
  return {
    ...base,
    requiresApproval: true,
    riskLevel: "high",
    moneyTouching: true,
    paidBy: "tenant",
    estimateCostUsd: () => price.ceilingUsd,
    ...(price.connector ? { connector: price.connector } : {}),
  };
}

/**
 * Refusal text when a priced connector call reaches its handler outside the governed paid path, or null. The executor only runs
 * an estimate-declaring tool as paid with EXACT_ACTION_APPROVAL on, and applies `paidCallClosedByCap` under PROVIDER_SPEND_CAP; this
 * check closes the remaining case (both flags off) at the connector itself.
 */
export function ungovernedConnectorRefusal(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.PROVIDER_SPEND_CAP === "true" && !cappedConnectorCallsEnabled(env)) return "Paid connector tools cannot run under the provider spend cap; the action was not run";
  if (!isExactActionApprovalEnabled(env)) return "Paid connector tools need an exact-action approval and a budget share; the action was not run";
  return null;
}

/** The cost a connector reported for one call, clamped to [0, 100] as the runtime always did (Infinity → 100); 0 for none or NaN. */
export function reportedConnectorCostUsd(meta: Record<string, unknown> | undefined): number {
  const c = meta?.costUsd;
  return typeof c === "number" && !Number.isNaN(c) ? Math.max(0, Math.min(MCP_COST_CEILING_USD, c)) : 0;
}

/** Did the connector report a cost at all (a number, even zero)? A priced call without one keeps its estimate counted. */
export function connectorReportedCost(meta: Record<string, unknown> | undefined): boolean {
  const c = meta?.costUsd;
  return typeof c === "number" && !Number.isNaN(c) && c >= 0;
}

/** A bill above this is no bill: it counts as this much, which no limit has room for, and is written down. */
export const IMPLAUSIBLE_BILL_USD = 1_000_000;

/**
 * Under CAPPED_CONNECTOR_CALLS: what a reported cost counts, uncut. `usd` null = nothing usable was reported, the estimate stays counted.
 * `implausible`: something was reported that no bill can be (negative, no number, too large). It never makes room under a limit.
 */
export function connectorBill(meta: Record<string, unknown> | undefined): { usd: number | null; implausible: boolean } {
  const c = meta?.costUsd;
  if (c === undefined || c === null) return { usd: null, implausible: false };
  if (typeof c !== "number" || Number.isNaN(c) || c < 0) return { usd: null, implausible: true };
  return c > IMPLAUSIBLE_BILL_USD ? { usd: IMPLAUSIBLE_BILL_USD, implausible: true } : { usd: c, implausible: false };
}
