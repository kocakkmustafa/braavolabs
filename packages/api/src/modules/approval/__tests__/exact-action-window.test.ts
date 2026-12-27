/**
 * BRA-227 PR-4a — A3 (grant use window) and A4 (consume by approval id), pure level.
 * The numbers are written out here on purpose (30 minutes, 5 minutes), not read from the constants under test.
 *
 * A3: with EXACT_ACTION_APPROVAL on, EVERY exact-action grant may be used only within 30 minutes of its decision:
 *     decidedAt + 30:00 <= now → refused (exactly 30:00 is refused); decidedAt empty / unreadable → refused;
 *     decidedAt more than 5 minutes ahead of now → refused.
 * A4: a replay consumes ITS OWN approval (by id), never "the oldest eligible one"; id and hash must agree.
 */
import { describe, expect, it, vi } from "vitest";
import { computeActionHash, consumeGrant, evaluateGrant, type GrantRow } from "../exact-action";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../decider-right", async (original) => ({ ...await original<typeof import("../decider-right")>(), deciderStands: async () => true }));

const MIN = 60_000;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const action = { tenantId: "t1", runId: "r1", type: "SPEND", toolName: "paid_x", input: { q: "a" }, amountUsd: 0.25 };
const hash = computeActionHash(action);
const expected = { tenantId: "t1", runId: "r1", actionHash: hash };
const row = (over: Partial<GrantRow & { decidedAt: Date | null | string }> = {}): GrantRow => ({
  runId: "r1", tenantId: "t1", status: "APPROVED", nonce: "n", actionHash: hash,
  expiresAt: new Date(NOW.getTime() + 24 * 60 * MIN), consumedAt: null,
  decidedAt: new Date(NOW.getTime() - 10 * MIN),
  ...over,
} as GrantRow);

describe("A3: grant use window (30 minutes from the decision)", () => {
  it("29:59 after the decision → usable", () => {
    expect(evaluateGrant(row({ decidedAt: new Date(NOW.getTime() - (30 * MIN - 1000)) }), expected, NOW, { useWindow: true })).toEqual({ ok: true });
  });
  it("exactly 30:00 after the decision → refused (the boundary is `<=`)", () => {
    const v = evaluateGrant(row({ decidedAt: new Date(NOW.getTime() - 30 * MIN) }), expected, NOW, { useWindow: true });
    expect(v.ok).toBe(false);
  });
  it("31 minutes after the decision → refused", () => {
    expect(evaluateGrant(row({ decidedAt: new Date(NOW.getTime() - 31 * MIN) }), expected, NOW, { useWindow: true }).ok).toBe(false);
  });
  it("decision time empty (null / missing) → refused", () => {
    expect(evaluateGrant(row({ decidedAt: null }), expected, NOW, { useWindow: true }).ok).toBe(false);
    const noField = row();
    delete (noField as { decidedAt?: unknown }).decidedAt;
    expect(evaluateGrant(noField, expected, NOW, { useWindow: true }).ok).toBe(false);
  });
  it("decision time unreadable (invalid date, text) → refused", () => {
    expect(evaluateGrant(row({ decidedAt: new Date("nope") }), expected, NOW, { useWindow: true }).ok).toBe(false);
    expect(evaluateGrant(row({ decidedAt: "2026-12-06T11:55:00Z" as never }), expected, NOW, { useWindow: true }).ok).toBe(false);
  });
  it("decision time more than 5 minutes ahead of now → refused; 4:59 ahead is tolerated (clock skew)", () => {
    expect(evaluateGrant(row({ decidedAt: new Date(NOW.getTime() + 5 * MIN + 1000) }), expected, NOW, { useWindow: true }).ok).toBe(false);
    expect(evaluateGrant(row({ decidedAt: new Date(NOW.getTime() + 5 * MIN - 1000) }), expected, NOW, { useWindow: true })).toEqual({ ok: true });
  });
  it("the window also holds in consumeGrant: nothing is claimed for a 30:00-old decision", async () => {
    const client = { approval: { findMany: vi.fn().mockResolvedValue([{ id: "a1", ...row({ decidedAt: new Date(NOW.getTime() - 30 * MIN) }) }]), updateMany: vi.fn() } };
    const r = await consumeGrant(client as never, expected, NOW, { useWindow: true });
    expect(r.ok).toBe(false);
    expect(client.approval.updateMany).not.toHaveBeenCalled();
  });
});

describe("A4: consume by approval id", () => {
  const rows = () => [
    { id: "ap-old", ...row({ decidedAt: new Date(NOW.getTime() - 20 * MIN) }) },
    { id: "ap-new", ...row({ decidedAt: new Date(NOW.getTime() - 5 * MIN) }) },
  ];
  it("with an approval id the grant of THAT approval is spent, not the oldest eligible one", async () => {
    const client = { approval: { findMany: vi.fn().mockResolvedValue(rows()), updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
    const r = await (consumeGrant as unknown as (c: unknown, e: unknown, n: Date, o: unknown) => Promise<{ ok: boolean; approvalId?: string }>)(client, expected, NOW, { approvalId: "ap-new", useWindow: true });
    expect(r).toEqual({ ok: true, approvalId: "ap-new" });
    expect(client.approval.updateMany.mock.calls[0][0].where.id).toBe("ap-new");
  });
  it("without an approval id the oldest eligible one is still spent (model path unchanged)", async () => {
    const client = { approval: { findMany: vi.fn().mockResolvedValue(rows()), updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
    const r = await consumeGrant(client as never, expected, NOW, { useWindow: true });
    expect(r).toEqual({ ok: true, approvalId: "ap-old" });
  });
  it("an approval id whose own grant does not match the action hash → refused, nothing claimed (not even another eligible grant)", async () => {
    const other = [{ id: "ap-x", ...row({ actionHash: computeActionHash({ ...action, input: { q: "different" } }) }) }, ...rows()];
    const client = { approval: { findMany: vi.fn().mockResolvedValue(other), updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
    const r = await (consumeGrant as unknown as (c: unknown, e: unknown, n: Date, o: unknown) => Promise<{ ok: boolean }>)(client, expected, NOW, { approvalId: "ap-x", useWindow: true });
    expect(r.ok).toBe(false);
    expect(client.approval.updateMany).not.toHaveBeenCalled();
  });
  it("an unknown approval id → refused", async () => {
    const client = { approval: { findMany: vi.fn().mockResolvedValue(rows()), updateMany: vi.fn().mockResolvedValue({ count: 1 }) } };
    const r = await (consumeGrant as unknown as (c: unknown, e: unknown, n: Date, o: unknown) => Promise<{ ok: boolean }>)(client, expected, NOW, { approvalId: "ap-nope", useWindow: true });
    expect(r.ok).toBe(false);
    expect(client.approval.updateMany).not.toHaveBeenCalled();
  });
});
