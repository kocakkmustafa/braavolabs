/**
 * EK4-04: a purchase made with a store's test account (TestFlight, App Review, a licence tester) is free. Everywhere else
 * its environment is only a mark (store-environment.ts); with TEAM_SEATS on it gives no Team plan, except to the
 * workspaces named in TEAM_SEATS_REVIEW_TENANTS (the one App Review signs in with).
 */
import { normalizePlanForEntitlement } from "@ai-company-os/core";
import { mayUseTestPurchases, teamSeatsEnabled } from "../team-seats/settings";

interface Row { source: string; streamId: string; planTier: string | null; storeEnvironment?: string | null }

/** `null` is an old row whose environment nobody recorded: not known to be a test, so it keeps counting. */
const isTest = (environment: string | null | undefined) => !!environment && environment !== "production";

export function refusesTestTeam(tenantId: string, environment: string | null | undefined): boolean {
  return teamSeatsEnabled() && isTest(environment) && !mayUseTestPurchases(tenantId);
}

/** The ledger rows that may decide a plan. Same array while the switch is off or the workspace is excepted. */
export function countedRows<T extends Row>(tenantId: string, rows: readonly T[]): readonly T[] {
  const key = (r: Row) => `${r.source}\0${r.streamId}`;
  const tests = new Set(rows.filter(r => refusesTestTeam(tenantId, r.storeEnvironment)).map(key));
  if (!tests.size) return rows;
  const left = rows.filter(r => !tests.has(key(r)) || r.storeEnvironment === "production" || !r.planTier || normalizePlanForEntitlement(r.planTier) !== "TEAM");
  // Cancellations alone say nothing about a plan.
  const named = new Set(left.filter(r => r.planTier).map(key));
  return left.filter(r => !tests.has(key(r)) || named.has(key(r)));
}
