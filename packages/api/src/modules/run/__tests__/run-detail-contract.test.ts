/**
 * BRA-P0-02c-1 — GET /runs/:id response-key contract (STATUS "Yanıt yüzeyi").
 *
 * The route returns the raw `Run` row plus three relations. This pins:
 *   1. the exact scalar key set (so a new column added to `Run` fails here and
 *      must be a conscious API decision, not a silent response addition), and
 *   2. the exact `include` shape (no other relation — receipts, handoffs,
 *      steeringMessages — can leak into the response by accident).
 * Scalars are enumerated from Prisma's own RunScalarFieldEnum.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { observeServerLoop } from "../execution-host";
import type { Router } from "express";
import { Prisma } from "@prisma/client";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// MOB-04: the marker of a server loop goes to this fake, never to a Redis of the machine.
const markers = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../lib/redis", () => ({ redis: {
  status: "ready",
  set: async (k: string, v: string) => { markers.set(k, v); return "OK"; },
  del: async (k: string) => Number(markers.delete(k)),
  mget: async (ks: string[]) => ks.map(k => markers.get(k) ?? null),
} }));

const runFindUnique = vi.hoisted(() => vi.fn());
const activity = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: { activityLog: { findMany: activity }, run: { findUnique: (...a: unknown[]) => runFindUnique(...a) } },
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../services/ai-client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/ai-client")>()),
  chatCompletion: vi.fn(),
}));
vi.mock("../../../services/provider-chain", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../services/provider-chain")>()),
  listTenantProviderLinks: vi.fn().mockResolvedValue([]),
}));
vi.mock("../../../services/takeover-config", () => ({ assertKeylessLocalBaseUrl: vi.fn() }));
vi.mock("../handoff.service", () => ({
  createHandoff: vi.fn(),
  claimHandoff: vi.fn(),
  cancelOpenHandoffForRun: vi.fn(),
  HandoffClaimError: class HandoffClaimError extends Error {},
}));
vi.mock("../../../config/env", () => ({
  env: { NODE_ENV: "development", OFFLINE_MODE: false, CLAUDE_MODEL: "claude-sonnet-4-5" },
}));

import { runRouter } from "../router";
import { INTERNAL_RUN_COLUMNS } from "../public-run";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

async function invoke(req: any) {
  const res: any = {
    set: vi.fn(),
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  let nextErr: any;
  await handler(
    { auth: { tenantId: "tenant-1", userId: "user-1", role: "admin" }, params: { id: "run-1" }, body: {}, query: {}, ...req },
    res,
    (err?: any) => { nextErr = err; },
  );
  return { res, nextErr };
}

const handler = getHandler(runRouter, "get", "/:id");

/** Legacy keys that shipped clients already read + the BRA-P0-02b/08 additions. */
const RUN_SCALAR_KEYS = [
  // legacy
  "id", "pipelineId", "status", "trigger", "input", "output", "error", "costUsd", "budgetUsd",
  "resumeCursor", "startedAt", "completedAt", "createdAt", "updatedAt",
  // BRA-P0-02b / 08 (additive, nullable or defaulted)
  "state", "tenantId", "workspaceId", "idempotencyKey", "planVersion", "resultStatus", "deadline",
  "evidenceRef", "retryCount", "heartbeatAt", "jobBudget",
  // BRA-P1-06-N2 (additive, nullable): owner + insan onaylı teslim
  "ownerUserId", "deliveryApprovedById", "deliveryApprovedAt",
].sort();
/** Schema batch 5: stored on the run, in no answer until a feature decides to show one. */
const HELD_BACK_KEYS = ["ownerConsentUserId", "ownerConsentPlanHash", "memberPayerUserId", "memberPayerProvider", "targetComputerId",
  // GUV-03: which worker has the run is nobody's business outside
  "ownerFence", "ownerUntil", "ownerSweeps"];
const RELATION_KEYS = ["approvals", "pipeline", "steps"];
/** MAL-04 p (additive): companyId for a run-level raise entry; spendStop (null unless a reached limit failed the run). */
const DERIVED_KEYS = ["companyId", "spendStop"];

/** Prisma Company scalars: the nested `pipeline.company` shape. */
const COMPANY_SCALAR_KEYS = Object.values(Prisma.CompanyScalarFieldEnum).sort();

function companyRow(tenantId = "tenant-1") {
  const row: Record<string, unknown> = {};
  for (const k of Object.values(Prisma.CompanyScalarFieldEnum)) row[k] = null;
  row.tenantId = tenantId;
  row.config = { niche: "saas", webhookSecret: "test-secret-value", budget: { apiKey: "test-secret-value" } };
  return row;
}

function fullRow(tenantId = "tenant-1") {
  const row: Record<string, unknown> = {};
  for (const k of Object.values(Prisma.RunScalarFieldEnum)) row[k] = null;
  return { ...row, steps: [], approvals: [], pipeline: { id: "pipe-1", companyId: "co-1", company: companyRow(tenantId) } };
}

beforeEach(() => vi.clearAllMocks());

describe("GET /runs/:id — response-key contract", () => {
  it("Prisma Run scalar fields == the locked list (schema drift must be a conscious decision)", () => {
    expect([...Object.values(Prisma.RunScalarFieldEnum)].sort()).toEqual([...RUN_SCALAR_KEYS, ...HELD_BACK_KEYS].sort());
    expect([...INTERNAL_RUN_COLUMNS].sort()).toEqual([...HELD_BACK_KEYS].sort());
  });

  it("responds with exactly the scalar keys + steps/pipeline/approvals, nothing else", async () => {
    runFindUnique.mockResolvedValue(fullRow());
    const { res, nextErr } = await invoke({});
    expect(nextErr).toBeUndefined();
    expect(Object.keys(res.body).sort()).toEqual([...RUN_SCALAR_KEYS, ...RELATION_KEYS, ...DERIVED_KEYS].sort());
  });

  it("queries with the fixed include shape and no select (no receipts/handoffs/steeringMessages relation)", async () => {
    runFindUnique.mockResolvedValue(fullRow());
    await invoke({});
    const args = runFindUnique.mock.calls[0]![0];
    expect(args.where).toEqual({ id: "run-1" });
    expect(args).not.toHaveProperty("select");
    expect(Object.keys(args.include).sort()).toEqual(RELATION_KEYS);
    for (const leaked of ["receipts", "handoffs", "steeringMessages"]) {
      expect(args.include).not.toHaveProperty(leaked);
    }
  });

  it("another tenant's run → 404 and no body", async () => {
    runFindUnique.mockResolvedValue(fullRow("tenant-2"));
    const { res, nextErr } = await invoke({});
    expect(nextErr?.statusCode).toBe(404);
    expect(res.body).toBeUndefined();
  });
});

describe("GET /runs/:id — nested include contract (BRA-SEC-01)", () => {
  it("pipeline.company keeps exactly the Company scalar keys (no relations) and config is redacted", async () => {
    runFindUnique.mockResolvedValue(fullRow());
    const { res } = await invoke({});
    expect(Object.keys(res.body.pipeline.company).sort()).toEqual(COMPANY_SCALAR_KEYS);
    expect(res.body.pipeline.company.config).toEqual({
      niche: "saas",
      budget: { apiKey: "***" },
      webhookSecretSet: true,
    });
    expect(JSON.stringify(res.body)).not.toContain("test-secret-value");
  });

  it("pipeline include stays { company: true } only (no nested relation widening)", async () => {
    runFindUnique.mockResolvedValue(fullRow());
    await invoke({});
    const args = runFindUnique.mock.calls[0]![0];
    expect(args.include.pipeline).toEqual({ include: { company: true } });
    expect(args.include.steps).toEqual({ include: { toolCalls: true }, orderBy: { stepIndex: "asc" } });
  });
});

describe("GET /runs/:id — BRA-P2-04 adım grafiği alanları (ek, geriye uyumlu)", () => {
  it("mevcut adım alanları korunur; order/group/dependsOn/parentStepId/graphSource EK gelir", async () => {
    const row = fullRow() as any;
    row.pipeline = { ...row.pipeline, pipelineType: "SEQUENTIAL", updatedAt: new Date("2026-11-01"), steps: [{ name: "a", order: 0 }, { name: "b", order: 1 }] };
    row.steps = [
      { id: "s1", stepIndex: 0, name: "a", status: "COMPLETED", createdAt: new Date("2026-11-10"), toolCalls: [] },
      { id: "s2", stepIndex: 1, name: "b", status: "RUNNING", createdAt: new Date("2026-11-10"), toolCalls: [] },
    ];
    runFindUnique.mockResolvedValue(row);
    const { res } = await invoke({});
    expect(res.body.steps[1]).toMatchObject({ id: "s2", stepIndex: 1, name: "b", status: "RUNNING", toolCalls: [], order: 1, group: 1, dependsOn: ["s1"], parentStepId: null, graphSource: "order" });
    expect(res.body.steps[0].dependsOn).toEqual([]);
  });
});

describe("MOB-04 executionHost", () => {
  const claim = { tenantId: "tenant-1", runId: "run-1", runStepId: "s", claimStartedAt: new Date(5000) };
  const step = { id: "s", stepIndex: 0, status: "RUNNING", startedAt: new Date(5000) };
  const run = { ...fullRow(), id: claim.runId, status: "RUNNING", steps: [step] };

  it("requires fresh and unambiguous evidence for every running step, with no cache", async () => {
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    const first = observeServerLoop(claim)!;
    const second = observeServerLoop(claim)!;
    try {
      first.turn();
      second.turn();
      runFindUnique.mockResolvedValue(run);
      expect((await invoke({})).res.body.executionHost).toBe("unknown");
      first.close();
      const { res } = await invoke({});
      expect(res.body.executionHost).toBe("server");
      expect(res.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
      expect(Object.keys(res.body).sort()).toEqual([...RUN_SCALAR_KEYS, ...RELATION_KEYS, ...DERIVED_KEYS, "executionHost"].sort());
      for (const change of [
        { status: "WAITING_APPROVAL" }, { status: "COMPLETED" }, { id: "other" }, { steps: [] },
        { steps: [{ ...step, startedAt: null }] }, { steps: [{ ...step, startedAt: new Date(5001) }] },
        { steps: [step, { ...step, id: "other" }] },
      ]) {
        runFindUnique.mockResolvedValueOnce({ ...run, ...change });
        expect((await invoke({})).res.body.executionHost).toBe("unknown");
      }
      clock.mockReturnValue(60100);
      expect((await invoke({})).res.body.executionHost).toBe("unknown");
      second.turn();
      expect((await invoke({})).res.body.executionHost).toBe("server");
      second.close();
      expect((await invoke({})).res.body.executionHost).toBe("unknown");
    } finally {
      first.close();
      second.close();
      clock.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("never trusts another tenant, input, heartbeat, query or device metadata", async () => {
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    const other = observeServerLoop({ ...claim, tenantId: "other" })!;
    try {
      other.turn();
      runFindUnique.mockResolvedValue({ ...run, heartbeatAt: new Date(), input: { executionHost: "server", deviceId: "d" } });
      expect((await invoke({ query: { executionHost: "server" } })).res.body.executionHost).toBe("unknown");
      expect((await invoke({ auth: { tenantId: "other" } })).nextErr.statusCode).toBe(404);
      vi.stubEnv("RUN_EXECUTION_HOST", "1");
      expect((await invoke({})).res.body).not.toHaveProperty("executionHost");
    } finally {
      other.close();
      vi.unstubAllEnvs();
    }
  });
});

it("requires run access before reading attribution and tolerates unavailable observations", async () => {
  vi.stubEnv("RUN_COST_ATTRIBUTION", "true");
  try {
    runFindUnique.mockResolvedValue({ ...fullRow(), id: "run-1" });
    expect((await invoke({ auth: { tenantId: "other" } })).nextErr.statusCode).toBe(404);
    expect(activity).not.toHaveBeenCalled();
    activity.mockRejectedValueOnce(new Error("synthetic"));
    const { res } = await invoke({});
    expect(res.body.costAttribution).toEqual({ version: "run-cost-source.v1", status: "unknown", sources: [] });
    expect(res.set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    const details = { model: "deepseek-chat", keySource: "byok-default", payer: "tenant" };
    activity.mockResolvedValueOnce([{ resourceId: "run-1", details }]);
    expect((await invoke({})).res.body.costAttribution.sources).toEqual([details]);
  } finally { vi.unstubAllEnvs(); }
});

describe("MAL-04 p companyId and spendStop", () => {
  const B = (scope: string) => "Provider spend blocked: " + scope;
  const failed = (runError: string | null, stepError: string | null, extra: any[] = []) => ({
    ...fullRow(), status: "FAILED", error: runError,
    steps: [
      { id: "s0", stepIndex: 0, status: "COMPLETED", error: null, createdAt: new Date(1000), toolCalls: [] },
      { id: "s1", stepIndex: 1, status: "FAILED", error: stepError, createdAt: new Date(2000), toolCalls: [] },
      ...extra,
    ],
  });

  it("companyId is the run's company; spendStop null on a run that did not fail", async () => {
    runFindUnique.mockResolvedValue({ ...fullRow(), status: "COMPLETED" });
    const { res } = await invoke({});
    expect(res.body.companyId).toBe("co-1");
    expect(res.body.spendStop).toBeNull();
  });

  it("company limit reached -> SPEND_STOPPED with the company to raise", async () => {
    runFindUnique.mockResolvedValue(failed("Step failed: " + B("company"), B("company")));
    const { res } = await invoke({});
    expect(res.body.spendStop).toEqual({ code: "SPEND_STOPPED", scope: "company", raiseCompanyId: "co-1" });
  });

  it("project limit reached -> SPEND_STOPPED with the project to raise, not the company", async () => {
    runFindUnique.mockResolvedValue(failed("Step failed: " + B("project"), B("project")));
    const { res } = await invoke({});
    expect(res.body.spendStop).toEqual({ code: "SPEND_STOPPED", scope: "project", raiseCompanyId: null, raiseProjectId: "pipe-1" });
  });

  it("agent limit reached -> SPEND_STOPPED with the agent of the refused step", async () => {
    const run = failed("Step failed: " + B("agent"), B("agent"));
    run.steps = run.steps.map((s: any) => ({ ...s, agentId: s.id === "s1" ? "ag-1" : "ag-0" }));
    runFindUnique.mockResolvedValue(run);
    expect((await invoke({})).res.body.spendStop).toEqual({ code: "SPEND_STOPPED", scope: "agent", raiseCompanyId: null, raiseAgentId: "ag-1" });
  });

  it.each([
    ["Step failed: " + B("platform-off"), B("platform-off")],
    ["Step failed: boom", B("company")],
    [null, B("company")],
    ["Step failed: " + B("company"), "boom"],
  ])("other failure (run %s, step %s) -> spendStop null", async (runError, stepError) => {
    runFindUnique.mockResolvedValue(failed(runError, stepError));
    expect((await invoke({})).res.body.spendStop).toBeNull();
  });

  it("retried run: the step's newer completed row replaces an old refusal", async () => {
    runFindUnique.mockResolvedValue(failed("Step failed: boom", B("company"), [
      { id: "s1b", stepIndex: 1, status: "COMPLETED", error: null, createdAt: new Date(3000), toolCalls: [] },
      { id: "s2", stepIndex: 2, status: "FAILED", error: "boom", createdAt: new Date(4000), toolCalls: [] },
    ]));
    expect((await invoke({})).res.body.spendStop).toBeNull();
  });
});

// BIL-02 e: the text a supervised step types may be private. Every member of the tenant can read a run.
it("names a supervised computer step without its text, point or approval, and leaves other inputs alone", async () => {
  const effect = { kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app: "com.apple.Notes", op: "type", x: null, y: null, value: "my private text", pngSha256: null };
  const step = (id: string, input: unknown) => ({ id, stepIndex: 0, name: id, input, toolCalls: [] });
  const inputs = [effect, { ...effect, v: 9, app: { value: "my private text" } }, { prompt: "write" }, "plain", null];
  runFindUnique.mockResolvedValue({ ...fullRow(), steps: inputs.map((input, i) => step(`s${i}`, input)) });
  const { res, nextErr } = await invoke({});
  expect(nextErr).toBeUndefined();
  expect(res.body.steps.map((s: { input: unknown }) => s.input)).toEqual([
    { kind: "computer.effect", app: "com.apple.Notes", op: "type" }, { kind: "computer.effect", app: null, op: "type" }, { prompt: "write" }, "plain", null]);
  expect(JSON.stringify(res.body)).not.toContain("my private text");
});
