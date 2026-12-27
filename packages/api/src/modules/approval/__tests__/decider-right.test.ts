/** SH-RIGHTS2: the grant is not touched when its giver may not decide any more. The rules themselves: db/approver-right-lost.db.test.ts. */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { buildApprovalStamp, computeActionHash, consumeGrant } from "../exact-action";

const action = { tenantId: "t", runId: "r", type: "SPEND", toolName: "x", input: {}, amountUsd: null };
const now = new Date();
const yes = (over: object = {}) => ({ id: randomUUID(), runId: "r", ...buildApprovalStamp(action, now), status: "APPROVED", consumedAt: null, decidedBy: "u", decidedAt: now, ...over });
function client(rows: ReturnType<typeof yes>[], people: string[]) {
  const updateMany = vi.fn(async (_a: { where: { id: string }; data: object }) => ({ count: 1 }));
  const findFirst = vi.fn(async (a: { where: { id: string } }) => (people.includes(a.where.id) ? { id: a.where.id } : null));
  const none = { findFirst: async () => null };
  const db = { approval: { findMany: async () => rows, updateMany, findFirst: async () => ({ metadata: null }) }, user: { findFirst },
    deviceCredential: none, watchCredential: none, executorCredential: none, activityLog: { findMany: async () => [], create: async () => ({}) } };
  return { updateMany, findFirst, use: () => consumeGrant(db as never, { tenantId: "t", runId: "r", actionHash: computeActionHash(action) }, now, { useWindow: true }) };
}

describe("consumeGrant asks who said yes", () => {
  it("names a yes that fell and changes nothing", async () => {
    const row = yes();
    const c = client([row], []);
    expect(await c.use()).toEqual({ ok: false, reason: "decider_lost_right", lapsed: [row.id] });
    expect(c.updateMany).not.toHaveBeenCalled();
    expect(c.findFirst.mock.calls[0]![0].where).toMatchObject({ id: "u", tenantId: "t", role: { in: ["OWNER", "ADMIN"] } });
  });
  it("without a name nobody stands behind it, and an unknown channel is no key", async () => {
    for (const over of [{ decidedBy: null }, { decidedChannel: "fax", decidedClientId: "1" }, { decidedChannel: "phone", decidedClientId: "1" }, { decidedChannel: "phone", decidedClientId: null }]) {
      expect(await client([yes(over)], ["u"]).use(), JSON.stringify(over)).toMatchObject({ ok: false, reason: "decider_lost_right" });
    }
  });
  it("uses the good yes of somebody else and closes the fallen one", async () => {
    const fallen = yes({ decidedBy: "gone" }), good = yes();
    const c = client([fallen, good], ["u"]);
    expect(await c.use()).toEqual({ ok: true, approvalId: good.id });
    expect(c.updateMany.mock.calls.map(([a]) => [a.where.id, a.data])).toEqual([
      [good.id, { consumedAt: now }], [fallen.id, { status: "EXPIRED", metadata: { closedBy: "system:right_lost" } }]]);
  });
  it("an expired yes is expired, whoever gave it", async () => {
    const c = client([yes({ expiresAt: new Date(now.getTime() - 1) })], []);
    expect(await c.use()).toEqual({ ok: false, reason: "expired" });
  });
});
