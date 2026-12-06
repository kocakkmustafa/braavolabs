/**
 * BRA-227 PR-4b (B7): the use-window option of evaluateGrant / consumeGrant has NO default. A caller that does not say whether the window
 * applies fails loudly (the type already requires it; test files are outside tsc, so the runtime refuses too). Behaviour with an explicit
 * option is unchanged: `useWindow: true` judges the 30-minute window, `useWindow: false` skips it.
 */
import { describe, expect, it } from "vitest";
import { computeActionHash, consumeGrant, evaluateGrant, type GrantRow } from "../exact-action";

const NOW = new Date("2026-12-06T12:00:00Z");
const expected = { tenantId: "t", runId: "r", actionHash: computeActionHash({ tenantId: "t", runId: "r", type: "SPEND", toolName: "x", input: {}, amountUsd: 1 }) };
const row = (over: Partial<GrantRow> = {}): GrantRow => ({
  runId: "r", tenantId: "t", status: "APPROVED", nonce: "n", actionHash: expected.actionHash,
  expiresAt: new Date(NOW.getTime() + 3_600_000), consumedAt: null, decidedAt: new Date(NOW.getTime() - 60_000), ...over,
});

describe("B7 the window option is required", () => {
  it("evaluateGrant without the option throws", () => {
    expect(() => (evaluateGrant as (...a: unknown[]) => unknown)(row(), expected, NOW)).toThrow(/useWindow/);
  });
  it("consumeGrant without the option throws (before touching the database)", async () => {
    let touched = false;
    const client = { approval: { findMany: async () => { touched = true; return []; }, updateMany: async () => ({ count: 0 }) } };
    await expect((consumeGrant as (...a: unknown[]) => Promise<unknown>)(client, expected, NOW)).rejects.toThrow(/useWindow/);
    expect(touched).toBe(false);
  });
  it("an option object without a boolean useWindow throws as well", () => {
    expect(() => (evaluateGrant as (...a: unknown[]) => unknown)(row(), expected, NOW, {})).toThrow(/useWindow/);
  });
  it("explicit true / false keep their meaning", () => {
    const old = row({ decidedAt: new Date(NOW.getTime() - 31 * 60_000) });
    expect(evaluateGrant(old, expected, NOW, { useWindow: true })).toEqual({ ok: false, reason: "expired_use_window" });
    expect(evaluateGrant(old, expected, NOW, { useWindow: false })).toEqual({ ok: true });
  });
});
