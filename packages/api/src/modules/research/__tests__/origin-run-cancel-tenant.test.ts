/**
 * BRA-213a — the "was the run that started this research cancelled?" lookup is tenant-scoped.
 * The step is read only through run → pipeline → company → tenantId of the session's own,
 * verified tenant; a step of another tenant is "not cancelled" (false), like a missing step.
 * The fake `findFirst` honestly applies the `where` it receives (id + the tenant chain).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type StepRow = {
  id: string;
  tenant: string; // the tenant that owns run -> pipeline -> company
  run: { status: string; state: string | null };
};

const db = vi.hoisted(() => ({
  steps: [] as Array<Record<string, unknown>>,
  calls: [] as Array<Record<string, unknown>>,
  failWith: null as Error | null,
}));
const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock("../../../lib/db", () => ({
  prisma: {
    runStep: {
      findFirst: async (a: { where: { id: string; run: { pipeline: { company: { tenantId: string } } } } }) => {
        db.calls.push(a as unknown as Record<string, unknown>);
        if (db.failWith) throw db.failWith;
        const want = a.where.run?.pipeline?.company?.tenantId;
        const row = (db.steps as StepRow[]).find((s) => s.id === a.where.id && (want === undefined || s.tenant === want));
        return row ? { run: row.run } : null;
      },
    },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: loggerMock }));
vi.mock("../../agent/claude", () => ({ runAgentLoop: vi.fn() }));
vi.mock("../../../services/multi-model", () => ({ compareAcrossModels: vi.fn(), validateModelSelections: vi.fn() }));
vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: vi.fn().mockResolvedValue(undefined),
  safeExternalFetch: vi.fn(),
  SsrfError: class SsrfError extends Error {},
}));

import { isOriginRunCancelled } from "../research.service";

beforeEach(() => {
  vi.clearAllMocks();
  db.steps = [
    { id: "step-own-cancelled", tenant: "tenant-A", run: { status: "CANCELLED", state: null } },
    { id: "step-own-state-cancelled", tenant: "tenant-A", run: { status: "RUNNING", state: "CANCELLED" } },
    { id: "step-own-running", tenant: "tenant-A", run: { status: "RUNNING", state: "RUNNING" } },
    { id: "step-foreign-cancelled", tenant: "tenant-B", run: { status: "CANCELLED", state: "CANCELLED" } },
  ];
  db.calls = [];
  db.failWith = null;
});

describe("isOriginRunCancelled (tenant-scoped)", () => {
  it("own tenant, cancelled run (legacy status or job state) -> true", async () => {
    expect(await isOriginRunCancelled("step-own-cancelled", "tenant-A")).toBe(true);
    expect(await isOriginRunCancelled("step-own-state-cancelled", "tenant-A")).toBe(true);
  });

  it("own tenant, run still going -> false", async () => {
    expect(await isOriginRunCancelled("step-own-running", "tenant-A")).toBe(false);
  });

  it("NEGATIVE (foreign tenant): another tenant's CANCELLED run is NOT treated as cancelled -> false", async () => {
    expect(await isOriginRunCancelled("step-foreign-cancelled", "tenant-A")).toBe(false);
    // and the other way round: tenant B does see its own
    expect(await isOriginRunCancelled("step-foreign-cancelled", "tenant-B")).toBe(true);
  });

  it("unknown step id -> false; no id -> false without touching the database", async () => {
    expect(await isOriginRunCancelled("no-such-step", "tenant-A")).toBe(false);
    const before = db.calls.length;
    expect(await isOriginRunCancelled(null, "tenant-A")).toBe(false);
    expect(await isOriginRunCancelled(undefined, "tenant-A")).toBe(false);
    expect(db.calls.length).toBe(before);
  });

  it("the query carries the id AND the tenant chain (not id alone)", async () => {
    await isOriginRunCancelled("step-own-running", "tenant-A");
    expect(db.calls.at(-1)).toMatchObject({
      where: { id: "step-own-running", run: { pipeline: { company: { tenantId: "tenant-A" } } } },
    });
  });

  it("a failing lookup never stops the research (false, warned), as before", async () => {
    db.failWith = new Error("db hiccup");
    expect(await isOriginRunCancelled("step-own-cancelled", "tenant-A")).toBe(false);
    expect(loggerMock.warn).toHaveBeenCalled();
  });
});
