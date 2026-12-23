/**
 * EK4-04: both settings of Team seats. TEAM_SEATS is off unless it is exactly "true"; while it is off no seat row
 * is read or written, no store seat call is made and every seat route answers 404.
 * TEAM_SEAT_MONTHLY_USD has no default: without it no price is shown anywhere. It never charges anything.
 */
export function teamSeatsEnabled(): boolean {
  return process.env.TEAM_SEATS === "true";
}

export function seatPriceUsd(): number | null {
  const raw = process.env.TEAM_SEAT_MONTHLY_USD?.trim();
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}
