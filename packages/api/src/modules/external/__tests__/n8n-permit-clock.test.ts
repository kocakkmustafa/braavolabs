import { afterEach, beforeEach, expect, it, vi } from "vitest";

// OTO-02: the single-use n8n permit is timed by the database clock.
const m = vi.hoisted(() => ({ clock: [] as Date[], row: null as any, conn: null as any }));
vi.mock("../n8n-authority", () => ({ currentN8nAuthority: async () => ({ userId: "owner", revision: "one" }), authorityIn: async () => ({ userId: "owner", revision: "one" }) }));
vi.mock("../../../lib/db", () => {
  const tx = {
    $queryRaw: async (sql: TemplateStringsArray) => sql.join("").includes("clock_timestamp") ? [{ now: m.clock.shift() }] : [],
    externalConnection: { findFirst: async () => m.conn },
    run: { findFirst: async () => ({ id: "run1" }) },
    // One key per control until its outcome is clear (lib/task-effects.ts).
    taskEffect: { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 1 }) },
    approval: {
      updateMany: async ({ where, data }: any) => {
        const r = m.row;
        if (r.status !== where.status || r.consumedAt !== null || !(r.expiresAt > where.expiresAt.gt)) return { count: 0 };
        r.consumedAt = data.consumedAt;
        return { count: 1 };
      },
      findFirst: async ({ where }: any) => m.row.consumedAt === where.consumedAt ? { expiresAt: m.row.expiresAt } : null,
      findMany: async () => [],
    },
  };
  return {
    prisma: { externalConnection: { findFirst: async () => m.conn } },
    tenantTx: async (fn: (t: unknown) => unknown) => {
      const before = m.row.consumedAt;
      try { return await fn(tx); } catch (e) { m.row.consumedAt = before; throw e; }
    },
  };
});

import { pinN8n, reviewFor, spendControl, spendN8nPermit } from "../n8n-approval";
import { controlBinding } from "../webhook";

const actor = { tenantId: "tenant", userId: "owner" };
const expiresAt = new Date("2026-12-20T12:05:00Z");
async function setup() {
  m.conn = { id: "conn", tenantId: "tenant", companyId: "company", platform: "N8N", enabled: true,
    baseUrl: "http://127.0.0.1:1", encryptedCredentials: "fixture", updatedAt: new Date("2026-12-20T11:00:00Z") };
  const scope = { approvalId: "ap1", tenantId: "tenant", companyId: "company", runId: "run1", runStepId: "step1",
    connectionId: "conn", action: "PAUSE", targetId: "wf1" };
  const n8n = await pinN8n(m.conn, scope);
  m.row = { id: "ap1", runId: "run1", status: "APPROVED", consumedAt: null, expiresAt,
    metadata: { toolName: "external_control", n8n, connectionId: "conn", action: "PAUSE", targetId: "wf1", binding: controlBinding(m.conn) } };
  return { row: { id: m.row.id, runId: m.row.runId, metadata: m.row.metadata }, review: reviewFor(m.row, "owner")! };
}
beforeEach(() => { m.clock.length = 0; });
afterEach(() => { vi.useRealTimers(); });

it("issues one permit for one run while the database clock is inside the window", async () => {
  const { row, review } = await setup();
  m.clock.push(new Date("2026-12-20T12:04:00Z"), new Date("2026-12-20T12:04:01Z"));
  const { permit } = await spendControl(row, actor, "company", m.conn, review);
  expect(m.row.consumedAt).toEqual(new Date("2026-12-20T12:04:00Z"));
  expect(spendN8nPermit(permit, m.conn, "owner", "PAUSE", "wf1")).toBe(true);
  expect(spendN8nPermit(permit, m.conn, "owner", "PAUSE", "wf1")).toBe(false);
  m.clock.push(new Date("2026-12-20T12:04:02Z"));
  await expect(spendControl(row, actor, "company", m.conn, review)).rejects.toThrow("Control no longer available");
});

it("refuses when the database clock has passed expiry even if this host's clock has not", async () => {
  const { row, review } = await setup();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-20T12:00:00Z"));
  m.clock.push(new Date("2026-12-20T12:05:00Z"));
  await expect(spendControl(row, actor, "company", m.conn, review)).rejects.toThrow("Control no longer available");
  expect(m.row.consumedAt).toBeNull();
});

it("rolls back and refuses when expiry passes during the consuming transaction", async () => {
  const { row, review } = await setup();
  m.clock.push(new Date("2026-12-20T12:04:59.999Z"), new Date("2026-12-20T12:05:00Z"));
  await expect(spendControl(row, actor, "company", m.conn, review)).rejects.toThrow("Approval expired");
  expect(m.row.consumedAt).toBeNull();
});
