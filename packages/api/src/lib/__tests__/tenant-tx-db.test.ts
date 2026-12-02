/**
 * BRA-204 F2/F3: tenantTxDb is a `db`-shaped adapter whose `$transaction` runs the unit in tenantTx
 * (one tenant/system-bound connection) and nothing else.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const tenantTxMock = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({ tenantTx: (...a: unknown[]) => tenantTxMock(...a) }));

import { tenantTxDb } from "../tenant-tx-db";

beforeEach(() => {
  // braces on purpose: a returned function would be run by vitest as a cleanup hook
  tenantTxMock.mockReset();
});

describe("tenantTxDb", () => {
  it("$transaction delegates the callback to tenantTx and returns its result", async () => {
    const tx = { tag: "bound-tx" };
    tenantTxMock.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn(tx));
    const seen: unknown[] = [];
    const out = await tenantTxDb.$transaction(async (t) => { seen.push(t); return "ok"; });
    expect(out).toBe("ok");
    expect(seen).toEqual([tx]);
    expect(tenantTxMock).toHaveBeenCalledTimes(1);
  });

  it("propagates a rejection (the unit rolls back with it)", async () => {
    tenantTxMock.mockImplementation(async (fn: (t: unknown) => Promise<unknown>) => fn({}));
    await expect(tenantTxDb.$transaction(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
  });

  it("exposes only $transaction (no model delegates or raw SQL on an unbound client)", () => {
    expect(Object.keys(tenantTxDb)).toEqual(["$transaction"]);
  });
});
