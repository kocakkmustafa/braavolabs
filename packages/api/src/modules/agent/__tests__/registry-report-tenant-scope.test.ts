/**
 * BRA-225 — generate_report / compare_performance read run, draft and run-step counts for a model-supplied
 * `companyId`. The executors already validate that id against the acting tenant before the handler runs
 * (tenant-isolation.negative.test.ts); these tests pin the handler's OWN scope, so it stays safe on its own:
 * the acting tenant (injected by the executors, `meta.injectTenantId`) is part of every count, a foreign
 * company's rows are never counted, and a call without a tenant fails closed.
 * Persistence is an honest in-memory fake that evaluates the `where` the handler sends.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const store = vi.hoisted(() => ({
  runs: [] as any[],
  drafts: [] as any[],
  steps: [] as any[],
}));

/** scalar equality, nested objects, NOT, {startsWith} on text and {gte, lt} on dates */
function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (k === "NOT") return [v].flat().every((w) => !matches(row, w));
    const x = row[k];
    if (v instanceof Date) return x === v;
    if (v && typeof v === "object") {
      const op = v as { gte?: Date; lt?: Date; startsWith?: string };
      if (op.startsWith !== undefined) return typeof x === "string" && x.startsWith(op.startsWith);
      if ("gte" in op || "lt" in op) {
        return (op.gte === undefined || x >= op.gte) && (op.lt === undefined || x < op.lt);
      }
      return x !== undefined && matches(x, v);
    }
    return x === v;
  });
}

vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { count: async (a: any) => store.runs.filter((r) => matches(r, a.where)).length },
    draft: { count: async (a: any) => store.drafts.filter((r) => matches(r, a.where)).length },
    runStep: { count: async (a: any) => store.steps.filter((r) => matches(r, a.where)).length },
  },
}));

import { getTool, getToolMeta } from "../registry";

const NOW = new Date();
const tenantOf: Record<string, string> = { "co-a": "tenant-a", "co-b": "tenant-b" };
const pipelineOf = (companyId: string) => ({ companyId, company: { tenantId: tenantOf[companyId] } });
const DAY = 24 * 60 * 60 * 1000;
const runRow = (companyId: string, daysAgo = 0, id = "run-1") => ({ id, createdAt: new Date(NOW.getTime() - daysAgo * DAY), pipeline: pipelineOf(companyId) });
const stepRow = (companyId: string) => ({ createdAt: NOW, run: { pipeline: pipelineOf(companyId) } });
const draftRow = (companyId: string) => ({ createdAt: NOW, companyId, company: { tenantId: tenantOf[companyId] } });

beforeEach(() => {
  // co-a (tenant-a): 2 runs now + 1 run 10 days ago (previous 7-day window), 3 steps, 1 draft.
  // co-a also holds a draft being read on the phone (`pdr_`) in both windows: it is no run and is never counted.
  // co-b (tenant-b): 5 runs now + 3 runs 10 days ago, 7 steps, 4 drafts.
  store.runs = [
    runRow("co-a"), runRow("co-a"), runRow("co-a", 10),
    runRow("co-a", 0, "pdr_1"), runRow("co-a", 10, "pdr_2"),
    runRow("co-a", 0, "pex_1"), runRow("co-a", 10, "pex_2"), // MOB-04: a question to the phone is no run
    ...Array.from({ length: 5 }, () => runRow("co-b")),
    ...Array.from({ length: 3 }, () => runRow("co-b", 10)),
  ];
  store.steps = [...Array.from({ length: 3 }, () => stepRow("co-a")), ...Array.from({ length: 7 }, () => stepRow("co-b"))];
  store.drafts = [draftRow("co-a"), ...Array.from({ length: 4 }, () => draftRow("co-b"))];
});

const run = (name: string, input: Record<string, unknown>) => getTool(name)!.handler(input) as Promise<any>;

describe.each([
  ["generate_report", { reportType: "weekly" }],
  ["compare_performance", {}],
])("%s", (name, extra) => {
  it("asks the executors to inject the acting tenant", () => {
    expect(getToolMeta(name)?.injectTenantId).toBe(true);
  });

  it("fails closed without a tenant (no query result is produced)", async () => {
    await expect(run(name, { ...extra, companyId: "co-a" })).rejects.toThrow(/Tenant scope required/);
    await expect(run(name, { ...extra, companyId: "co-a", tenantId: "" })).rejects.toThrow(/Tenant scope required/);
    await expect(run(name, { ...extra, companyId: "co-a", tenantId: { not: "x" } })).rejects.toThrow(/Tenant scope required/);
  });
});

describe("generate_report", () => {
  it("counts the acting tenant's own company", async () => {
    const out = await run("generate_report", { companyId: "co-a", reportType: "weekly", tenantId: "tenant-a" });
    expect(out.summary).toEqual({ runs: 2, drafts: 1, steps: 3 });
  });

  it("a foreign company id with the acting tenant counts nothing (rows of tenant-b never leak, not even as numbers)", async () => {
    const out = await run("generate_report", { companyId: "co-b", reportType: "weekly", tenantId: "tenant-a" });
    expect(out.summary).toEqual({ runs: 0, drafts: 0, steps: 0 });
  });
});

describe("compare_performance", () => {
  it("counts the acting tenant's own company", async () => {
    const out = await run("compare_performance", { companyId: "co-a", tenantId: "tenant-a" });
    expect(out.current.runs).toBe(2);
    expect(out.previous.runs).toBe(1);
  });

  it("a foreign company id with the acting tenant counts nothing", async () => {
    const out = await run("compare_performance", { companyId: "co-b", tenantId: "tenant-a" });
    expect(out.current.runs).toBe(0);
    expect(out.previous.runs).toBe(0);
  });
});
