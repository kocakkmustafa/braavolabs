import { describe, expect, it, vi } from "vitest";
import { LIST_TAKE, MAX_LIST_ROWS, capRows } from "./list-cap";

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i }));

describe("list cap", () => {
  it("asks the database for one row more than the cap, never an unbounded list", () => {
    expect(MAX_LIST_ROWS).toBe(100);
    expect(LIST_TAKE).toBe(101);
  });

  it("returns a list at or under the cap untouched and sets no header", () => {
    const res = { setHeader: vi.fn() };
    const exact = rows(MAX_LIST_ROWS);
    expect(capRows(res, exact)).toBe(exact);
    expect(capRows(res, [])).toEqual([]);
    expect(res.setHeader).not.toHaveBeenCalled();
  });

  it("cuts a longer list to the cap and marks it truncated", () => {
    const res = { setHeader: vi.fn() };
    const out = capRows(res, rows(LIST_TAKE));
    expect(out).toHaveLength(MAX_LIST_ROWS);
    expect(out[MAX_LIST_ROWS - 1]).toEqual({ id: MAX_LIST_ROWS - 1 });
    expect(res.setHeader).toHaveBeenCalledWith("X-Result-Truncated", "true");
  });
});
