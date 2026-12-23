/**
 * EK4-04: the settings of Team seats. TEAM_SEATS is off unless it is exactly "true"; while it is off no seat row
 * is read or written, no store seat call is made and every seat route answers 404.
 * TEAM_SEAT_MONTHLY_USD has no default: without it no price is shown anywhere. It never charges anything.
 * TEAM_SINGLE_SEAT_SINCE (a date, no default): a store purchase without a seat number that became Team on or after
 * it is one seat. Earlier ones, and all of them while it is unset, keep an unknown number: nobody loses a seat.
 */
export function teamSeatsEnabled(): boolean {
  return process.env.TEAM_SEATS === "true";
}

export function isSingleSeatPurchase(teamSince: Date | null): boolean {
  const since = Date.parse(process.env.TEAM_SINGLE_SEAT_SINCE?.trim() || "none");
  return !!teamSince && teamSince.getTime() >= since; // false for an unset date (NaN)
}

export function seatPriceUsd(): number | null {
  const raw = process.env.TEAM_SEAT_MONTHLY_USD?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
