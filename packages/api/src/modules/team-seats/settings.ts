/**
 * EK4-04: the settings of Team seats. TEAM_SEATS is off unless it is exactly "true"; while it is off no seat row
 * is read or written, no store seat call is made and every seat route answers 404. The one exception: a seat the App
 * Store took back (applyAppleUnclaim) is written down, because Apple does not say it again.
 * TEAM_SEAT_MONTHLY_USD has no default: without it no price is shown anywhere. It never charges anything.
 * TEAM_SINGLE_SEAT_SINCE (a date, no default): a store purchase without a seat number that became Team on or after
 * it is one seat. Earlier ones keep an unknown number: nobody loses a seat. config/env.ts refuses to start with
 * TEAM_SEATS on and this date empty, because then an ordinary purchase would let everybody in.
 * TEAM_SEATS_REVIEW_TENANTS (ids, comma separated, no default): the workspaces where a free test purchase of a store
 * gives Team, for App Review. Everywhere else it gives nothing (billing/test-purchases.ts).
 */
export function teamSeatsEnabled(): boolean {
  return process.env.TEAM_SEATS === "true";
}

export function isSingleSeatPurchase(teamSince: Date | null): boolean {
  const since = Date.parse(process.env.TEAM_SINGLE_SEAT_SINCE?.trim() || "none");
  return !!teamSince && teamSince.getTime() >= since; // false for an unset date (NaN)
}

export function mayUseTestPurchases(tenantId: string): boolean {
  return (process.env.TEAM_SEATS_REVIEW_TENANTS ?? "").split(",").some(id => id.trim() === tenantId);
}

export function seatPriceUsd(): number | null {
  const raw = process.env.TEAM_SEAT_MONTHLY_USD?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
