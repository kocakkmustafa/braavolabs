/**
 * BRA-227 PR-4a r2 — R1: the 30-minute use window and the decision-time check apply ONLY with EXACT_ACTION_APPROVAL on.
 * With EXACT off and the step gate (STEP_APPROVAL_GATE) on, `requireStepApproval` behaves as on main: the approval is valid
 * for 24 h, and an old row whose decision time is empty is accepted.
 *   (a) EXACT off + step gate on + 31-minute-old approval → passes (as on main)
 *   (b) EXACT off + step gate on + empty decision time → passes (as on main)
 *   (c) EXACT on + step gate on → refused at exactly 30:00 (and 29:59 passes)
 * The Approval table is in memory; the exact-action consumption is the real code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

type Row = Record<string, any>;
const h = vi.hoisted(() => ({ approvals: [] as Row[], seq: 0 }));
const match = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);

vi.mock("../../../lib/db", () => ({
  tenantTx: async (fn: (tx: unknown) => unknown) => fn({ ...(await import("../../../lib/db")).prisma, $queryRaw: async () => [{ now: NOW }] }),
  prisma: {
    activityLog: { create: async () => ({}) },
    approval: {
      findMany: async ({ where }: any) => h.approvals.filter((r) => match(r, { runId: where.runId, tenantId: where.tenantId, actionHash: where.actionHash, status: where.status, consumedAt: null })),
      updateMany: async ({ where, data }: any) => {
        const rows = h.approvals.filter((r) => match(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
      findFirst: async ({ where }: any) => h.approvals.find((r) => match(r, where)) ?? null,
      create: async ({ data }: any) => { const r = { id: `ap-${++h.seq}`, consumedAt: null, decidedAt: null, ...data }; h.approvals.push(r); return r; },
    },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: async () => undefined }));
vi.mock("../../run/transition", () => ({ transitionRun: async () => ({ ok: true }) }));

import { requireStepApproval } from "../step-approval";

const MIN = 60_000;
const NOW = new Date("2026-12-06T12:00:00.000Z");
const input = { tenantId: "t-1", runId: "run-1", stepIndex: 1, stepName: "Send mail", agentRole: "operator", config: { planned: true, tool: "send", risk: "high", needsApproval: true } };

/** Opens the card with the real gate, then the human decides `agoMs` ago (null = no decision time on the row). */
async function approvedDecidedAgo(agoMs: number | null) {
  const first = await requireStepApproval(input);
  expect(first.proceed).toBe(false);
  const row = h.approvals.find((r) => r.status === "PENDING")!;
  row.status = "APPROVED";
  row.decidedAt = agoMs === null ? null : new Date(NOW.getTime() - agoMs);
  return row;
}

beforeEach(() => {
  h.approvals = []; h.seq = 0;
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
  vi.stubEnv("STEP_APPROVAL_GATE", "true");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

describe("R1 · EXACT_ACTION_APPROVAL off + step gate on: as on main", () => {
  beforeEach(() => { vi.stubEnv("EXACT_ACTION_APPROVAL", "false"); });
  it("(a) an approval decided 31 minutes ago still passes (24 h validity)", async () => {
    const row = await approvedDecidedAgo(31 * MIN);
    expect(await requireStepApproval(input)).toEqual({ proceed: true, gated: true });
    expect(row.consumedAt).not.toBeNull();
  });
  it("(a2) an approval decided 23 hours ago passes", async () => {
    const row = await approvedDecidedAgo(23 * 60 * MIN);
    expect(await requireStepApproval(input)).toEqual({ proceed: true, gated: true });
    expect(row.consumedAt).not.toBeNull();
  });
  it("(b) an old row whose decision time is EMPTY is accepted", async () => {
    const row = await approvedDecidedAgo(null);
    expect(await requireStepApproval(input)).toEqual({ proceed: true, gated: true });
    expect(row.consumedAt).not.toBeNull();
  });
});

describe("R1 · EXACT_ACTION_APPROVAL on + step gate on: the window applies", () => {
  beforeEach(() => { vi.stubEnv("EXACT_ACTION_APPROVAL", "true"); });
  it("a slow API clock does not extend the database window", async () => {
    const row = await approvedDecidedAgo(30 * MIN);
    vi.setSystemTime(new Date(NOW.getTime() - 4 * MIN));
    expect((await requireStepApproval(input)).proceed).toBe(false);
    expect(row.consumedAt).toBeNull();
  });
  it("(c) exactly 30:00 after the decision → refused (a new card is asked), the approval is not consumed", async () => {
    const row = await approvedDecidedAgo(30 * MIN);
    const r = await requireStepApproval(input);
    expect(r.proceed).toBe(false);
    expect(row.consumedAt).toBeNull();
  });
  it("(c2) 29:59 after the decision → passes", async () => {
    const row = await approvedDecidedAgo(30 * MIN - 1000);
    expect(await requireStepApproval(input)).toEqual({ proceed: true, gated: true });
    expect(row.consumedAt).not.toBeNull();
  });
  it("(c3) an empty decision time → refused", async () => {
    const row = await approvedDecidedAgo(null);
    expect((await requireStepApproval(input)).proceed).toBe(false);
    expect(row.consumedAt).toBeNull();
  });
});
