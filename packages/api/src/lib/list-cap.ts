import type { Response } from "express";

/**
 * Hard ceiling for list endpoints that are not paginated (BRA-121, PERF-01):
 * no request may load an unbounded number of rows into the API process.
 *
 * Usage: `findMany({ ..., take: LIST_TAKE })`, then `res.json(capRows(res, rows))`.
 * One extra row is requested so a cut list can be told apart from one that has
 * exactly MAX_LIST_ROWS rows; a cut list carries `X-Result-Truncated: true`.
 * Endpoints that already page (limit/cursor) keep their own contract.
 */
export const MAX_LIST_ROWS = 100;
export const LIST_TAKE = MAX_LIST_ROWS + 1;

export function capRows<T>(res: Pick<Response, "setHeader">, rows: T[]): T[] {
  if (rows.length <= MAX_LIST_ROWS) return rows;
  res.setHeader("X-Result-Truncated", "true");
  return rows.slice(0, MAX_LIST_ROWS);
}
