/**
 * POST /hooks/:companySlug/:event — inbound webhook signature/replay/tenant
 * resolution (FINDINGS H1 cross-tenant slug collision, H5 replay dedup).
 *
 * The handler is exercised directly (same harness as explain-router.test.ts
 * / handoff-router.test.ts) — extracted from the Router stack with a mock
 * req/res/next and fully mocked prisma / redis / quota services. The `raw()`
 * body-parser middleware ahead of the handler in the real Express stack is
 * not exercised here; tests set `req.body` to a Buffer directly, mirroring
 * what that middleware produces.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const companyFindMany = vi.hoisted(() => vi.fn());
const pipelineFindMany = vi.hoisted(() => vi.fn());
const runCreate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const runUpdateMany = vi.hoisted(() => vi.fn());
// BRA-219: makbuz bağlı bağlantıda (tenantTx) yazılır; sentinel çıplak prisma'dan ayırt edilir.
const TX = vi.hoisted(() => ({ __tenantTx: true }));
const txTenants = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findMany: (...a: unknown[]) => companyFindMany(...a) },
    pipeline: { findMany: (...a: unknown[]) => pipelineFindMany(...a) },
    run: { create: (...a: unknown[]) => runCreate(...a), updateMany: (...a: unknown[]) => runUpdateMany(...a) },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
  },
  // tenantTx görünen kiracı bağlamını kaydeder: webhook yolu sistem kapsamlıdır, makbuz için runWithTenant şart.
  tenantTx: async (fn: (tx: unknown) => unknown) => {
    const { currentTenantId } = await import("../../../lib/tenant-context");
    txTenants.push(currentTenantId());
    return fn(TX);
  },
}));

const redisIncr = vi.hoisted(() => vi.fn());
const redisExpire = vi.hoisted(() => vi.fn());
const redisSet = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/redis", () => ({
  redis: {
    incr: (...a: unknown[]) => redisIncr(...a),
    expire: (...a: unknown[]) => redisExpire(...a),
    set: (...a: unknown[]) => redisSet(...a),
    get: async () => "another copy's marker",
  },
}));

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => enqueueRunMock(...a) }));

const claimQuotaMock = vi.hoisted(() => vi.fn());
const receiptMock = vi.hoisted(() => vi.fn());
vi.mock("../../run/transition", async (orig) => ({
  ...(await orig<typeof import("../../run/transition")>()),
  tryWriteReceipt: (...a: unknown[]) => receiptMock(...a),
}));

const releaseQuotaMock = vi.hoisted(() => vi.fn());
vi.mock("../../billing/metering", () => ({
  claimQuota: (...a: unknown[]) => claimQuotaMock(...a),
  releaseQuota: (...a: unknown[]) => releaseQuotaMock(...a),
}));

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const envMock = vi.hoisted(() => ({ APP_URL: "https://app.braavolabs.com" }));
vi.mock("../../../config/env", () => ({ env: envMock }));

import { webhookRouter } from "../router";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  // Last middleware in the route's stack is the async handler — the raw()
  // body parser sits before it and isn't exercised here (see file header).
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  return res;
}

async function invoke(handler: (req: any, res: any, next: any) => Promise<void> | void, req: any) {
  const res = mockRes();
  let nextErr: any;
  const next = (err?: any) => { nextErr = err; };
  await handler(
    { params: {}, body: Buffer.from(""), headers: {}, ...req },
    res,
    next,
  );
  return { res, nextErr };
}

const SECRET = "whsec_test_secret";
const COMPANY = { id: "company-1", tenantId: "tenant-1", slug: "acme", status: "ACTIVE", config: { webhookSecret: SECRET } };

function sign(timestamp: string, body: Buffer, secret = SECRET): string {
  return crypto.createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${timestamp}.`), body])).digest("hex");
}

describe("POST /hooks/:companySlug/:event", () => {
  const handler = getHandler(webhookRouter, "post", "/:companySlug/:event");

  beforeEach(() => {
    vi.clearAllMocks();
    txTenants.length = 0;
    redisIncr.mockResolvedValue(1);
    redisExpire.mockResolvedValue(1);
    redisSet.mockResolvedValue("OK"); // NX SETNX succeeds → not a duplicate
    companyFindMany.mockResolvedValue([COMPANY]);
    pipelineFindMany.mockResolvedValue([]);
    activityLogCreate.mockResolvedValue({});
    // clearAllMocks() only resets call history, not implementations set via
    // mockResolvedValue/mockRejectedValue (non-"Once" variants) — reset
    // every mock touched by a per-test override back to a safe default
    // here, matching the pattern in handoff-router.test.ts. Without this,
    // a later test's mockRejectedValue leaks into every subsequent test.
    runCreate.mockResolvedValue({ id: "run-x" });
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    releaseQuotaMock.mockResolvedValue(undefined);
    enqueueRunMock.mockResolvedValue(undefined);
    runUpdateMany.mockResolvedValue({ count: 1 });
    receiptMock.mockResolvedValue(undefined);
    delete process.env.JOB_STATE_DUAL_WRITE;
  });

  function validReq(overrides: Record<string, unknown> = {}) {
    const body = Buffer.from(JSON.stringify({ hello: "world" }));
    const timestamp = String(Date.now());
    const signature = sign(timestamp, body);
    return {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": signature, "x-webhook-timestamp": timestamp },
      ...overrides,
    };
  }

  it("KOD-02: starts no task for a chosen computer while COMPUTER_TARGET is on, and the other pipelines still run", async () => {
    const steps = [{ name: "a", order: 0, config: { executionHost: "computer", input: { kind: "computer.remote-exec", command: "ls" } } }];
    pipelineFindMany.mockResolvedValue([{ id: "p1", config: null, steps }, { id: "p2", config: null, steps: [{ name: "b", order: 0 }] }]);
    try {
      for (const name of ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "EXECUTION_GRANTS", "COMPUTER_TARGET"]) vi.stubEnv(name, "true");
      expect((await invoke(handler, validReq())).res.statusCode).toBe(200);
      expect(runCreate.mock.calls.map(([a]) => a.data.pipelineId)).toEqual(["p2"]);
      expect(claimQuotaMock).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
    runCreate.mockClear();
    await invoke(handler, validReq());
    expect(runCreate.mock.calls.map(([a]) => a.data.pipelineId)).toEqual(["p1", "p2"]);
  });

  it("missing signature header → 401, no DB lookups", async () => {
    const { res, nextErr } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      headers: {},
    });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/signature/i);
    expect(companyFindMany).not.toHaveBeenCalled();
  });

  it("missing timestamp header → 401", async () => {
    const body = Buffer.from("{}");
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": "deadbeef" },
    });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/timestamp/i);
  });

  it("stale timestamp (> 5 minutes old) → 401, rejected before any signature work", async () => {
    const body = Buffer.from("{}");
    const staleTs = String(Date.now() - 6 * 60_000);
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": "deadbeef", "x-webhook-timestamp": staleTs },
    });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/too old|invalid/i);
    expect(companyFindMany).not.toHaveBeenCalled();
  });

  it("non-numeric timestamp → 401", async () => {
    const body = Buffer.from("{}");
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": "deadbeef", "x-webhook-timestamp": "not-a-number" },
    });
    expect(res.statusCode).toBe(401);
  });

  it("no ACTIVE company for the slug → 404", async () => {
    companyFindMany.mockResolvedValue([]);
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(404);
  });

  it("company has no webhookSecret configured → 403 (misconfiguration, distinct from bad signature)", async () => {
    companyFindMany.mockResolvedValue([{ ...COMPANY, config: {} }]);
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toMatch(/secret not configured/i);
  });

  it("valid HMAC against the company's secret → passes signature verification and triggers no pipeline (none configured)", async () => {
    const { res, nextErr } = await invoke(handler, validReq());
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(200);
    expect(res.body.received).toBe(true);
    expect(res.body.triggeredRuns).toEqual([]);
  });

  it("wrong signature (tampered body / bad secret) → 401, no run created", async () => {
    const body = Buffer.from(JSON.stringify({ hello: "world" }));
    const timestamp = String(Date.now());
    const badSignature = sign(timestamp, body, "wrong-secret");
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": badSignature, "x-webhook-timestamp": timestamp },
    });
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toMatch(/invalid webhook signature/i);
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("FINDINGS H1: two tenants sharing a slug — signature disambiguates to the RIGHT tenant, not just the first match", async () => {
    const otherSecret = "whsec_other_tenant";
    const otherCompany = { id: "company-2", tenantId: "tenant-2", slug: "acme", status: "ACTIVE", config: { webhookSecret: otherSecret } };
    // The wrong-tenant candidate is resolved FIRST by the query order —
    // if the handler picked candidates[0] blindly this would misroute.
    companyFindMany.mockResolvedValue([otherCompany, COMPANY]);

    const { res } = await invoke(handler, validReq()); // signed with COMPANY's secret

    expect(res.statusCode).toBe(200);
    expect(activityLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ tenantId: "tenant-1" }) }),
    );
  });

  it("FINDINGS H5: a second delivery with the same signature within the replay window is deduped, no pipeline re-triggered", async () => {
    redisSet.mockResolvedValueOnce("OK").mockResolvedValueOnce(null); // 2nd SETNX fails = duplicate
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    runCreate.mockResolvedValue({ id: "run-1" });

    const req = validReq();
    const first = await invoke(handler, { ...req, body: Buffer.from(JSON.stringify({ hello: "world" })) });
    expect(first.res.body.triggeredRuns).toEqual(["run-1"]);

    const second = await invoke(handler, { ...req, body: Buffer.from(JSON.stringify({ hello: "world" })) });
    expect(second.res.body.duplicate).toBe(true);
    expect(second.res.body.triggeredRuns).toEqual([]);
    expect(runCreate).toHaveBeenCalledTimes(1);
  });

  it("redis down for the replay dedup check → fails open, delivery still processed", async () => {
    redisSet.mockRejectedValue(new Error("redis unreachable"));
    const { res, nextErr } = await invoke(handler, validReq());
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(200);
  });

  it("redis down for the per-slug rate limit → fails open, delivery still processed", async () => {
    redisIncr.mockRejectedValue(new Error("redis unreachable"));
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(200);
  });

  it("per-slug rate limit exceeded → 429, before any DB lookup", async () => {
    redisIncr.mockResolvedValue(301);
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(429);
    expect(companyFindMany).not.toHaveBeenCalled();
  });

  it("invalid JSON body (but valid signature over the raw bytes) → 400", async () => {
    const body = Buffer.from("not json{{{");
    const timestamp = String(Date.now());
    const signature = sign(timestamp, body);
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body,
      headers: { "x-webhook-signature": signature, "x-webhook-timestamp": timestamp },
    });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toMatch(/not valid json/i);
  });

  it("quota exhausted for the tenant → pipeline skipped, no run created, delivery still 200s", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    claimQuotaMock.mockResolvedValue({ claimed: false, value: 100, limit: 100 });

    const { res } = await invoke(handler, validReq());

    expect(res.statusCode).toBe(200);
    expect(res.body.triggeredRuns).toEqual([]);
    expect(runCreate).not.toHaveBeenCalled();
  });

  it("enqueueRun throws after quota claimed → quota is refunded and the pipeline is skipped (not the whole delivery)", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    runCreate.mockResolvedValue({ id: "run-1" });
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));

    const { res } = await invoke(handler, validReq());

    expect(res.statusCode).toBe(200);
    expect(res.body.triggeredRuns).toEqual([]);
    expect(releaseQuotaMock).toHaveBeenCalledWith("tenant-1", "runs");
  });

  it("BRA-P0-03e-b: enqueue hatası → koşu PENDING→FAILED (CAS) kapanır + TEK iade (sweeper çift iade yapamaz)", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockImplementation(async (a: any) => ({ id: a.data.id }));
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));

    await invoke(handler, validReq());

    expect(runUpdateMany).toHaveBeenCalledTimes(1);
    const { id } = (runCreate.mock.calls[0][0] as any).data;
    expect(runUpdateMany).toHaveBeenCalledWith({ where: { id, status: "PENDING", tenantId: "tenant-1" }, data: { status: "FAILED", error: "enqueue_failed" } });
    expect(releaseQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("BRA-P0-03e-b: CAS sırası — önce PENDING→FAILED, sonra iade", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockResolvedValue({ id: "run-1" });
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
    await invoke(handler, validReq());
    expect(runUpdateMany.mock.invocationCallOrder[0]).toBeLessThan(releaseQuotaMock.mock.invocationCallOrder[0]);
  });

  it("BRA-P0-03e-b: bayrak AÇIK → CAS state FAILED yazar + FAILED makbuzu", async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    try {
      pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
      runCreate.mockImplementation(async (a: any) => ({ id: a.data.id }));
      enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
      await invoke(handler, validReq());
      const { id } = (runCreate.mock.calls[0][0] as any).data;
      expect(runUpdateMany).toHaveBeenCalledWith({ where: { id, status: "PENDING", tenantId: "tenant-1" }, data: { status: "FAILED", state: "FAILED", error: "enqueue_failed" } });
      expect(receiptMock.mock.calls[0].slice(1)).toEqual([id, "FAILED", "tenant-1"]);
      // BRA-219 (F4): ilk argüman tenantTx'in tx'i; çıplak prisma değil (raw run_steps okuması bağsız kalırdı).
      expect(receiptMock.mock.calls[0][0]).toBe(TX);
      expect(txTenants).toEqual(["tenant-1"]);
    } finally {
      delete process.env.JOB_STATE_DUAL_WRITE;
    }
  });

  it("BRA-219: makbuz transaction'ı reddedilse de CAS kazanılmıştır → kota yine iade edilir", async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    try {
      pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
      runCreate.mockResolvedValue({ id: "run-1" });
      enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
      receiptMock.mockRejectedValueOnce(new Error("tenantTx could not open"));
      await invoke(handler, validReq());
      expect(receiptMock).toHaveBeenCalledTimes(1);
      expect(releaseQuotaMock).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.JOB_STATE_DUAL_WRITE;
    }
  });

  it("BRA-P0-03e-b: bayrak KAPALI → `state` adlandırılmaz, makbuz yok", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockResolvedValue({ id: "run-1" });
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
    await invoke(handler, validReq());
    expect(Object.keys((runUpdateMany.mock.calls[0][0] as any).data)).not.toContain("state");
    expect(receiptMock).not.toHaveBeenCalled();
  });

  it("BRA-P0-03e-b: bayrak AÇIK + CAS kaybı → makbuz yok", async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    try {
      pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
      runCreate.mockResolvedValue({ id: "run-1" });
      enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
      runUpdateMany.mockResolvedValue({ count: 0 });
      await invoke(handler, validReq());
      expect(receiptMock).not.toHaveBeenCalled();
    } finally {
      delete process.env.JOB_STATE_DUAL_WRITE;
    }
  });

  it("BRA-P0-03e-b: CAS kaybı (count 0, işçi aldı) → iade YOK", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockResolvedValue({ id: "run-1" });
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
    runUpdateMany.mockResolvedValue({ count: 0 });
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(200);
    expect(releaseQuotaMock).not.toHaveBeenCalled();
  });

  it("BRA-P0-03e-b: CAS throw → iade YOK (sweeper yönetir), teslimat yine 200", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockResolvedValue({ id: "run-1" });
    enqueueRunMock.mockRejectedValue(new Error("queue unavailable"));
    runUpdateMany.mockRejectedValue(new Error("db down"));
    const { res } = await invoke(handler, validReq());
    expect(res.statusCode).toBe(200);
    expect(releaseQuotaMock).not.toHaveBeenCalled();
  });

  it("BRA-P0-03e-b: ay dönümü (claim ile iade farklı UTC ay) → iade atlanır", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
      runCreate.mockResolvedValue({ id: "run-1" });
      vi.setSystemTime(new Date(Date.UTC(2026, 9, 31, 23, 59, 59)));
      enqueueRunMock.mockImplementation(async () => {
        vi.setSystemTime(new Date(Date.UTC(2026, 10, 1, 0, 0, 1)));
        throw new Error("queue unavailable");
      });
      await invoke(handler, validReq());
      expect(runUpdateMany).toHaveBeenCalledTimes(1);
      expect(releaseQuotaMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("run.create hatası, satır yok: tek iade, makbuz yok, koşu başlamış sayılmaz", async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    try {
      pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
      runCreate.mockRejectedValue(new Error("db"));
      runUpdateMany.mockResolvedValue({ count: 0 });
      const { res } = await invoke(handler, validReq());
      expect((res.body as any).triggeredRuns).toEqual([]);
      expect(enqueueRunMock).not.toHaveBeenCalled();
      expect(receiptMock).not.toHaveBeenCalled();
      expect(releaseQuotaMock).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.JOB_STATE_DUAL_WRITE;
    }
  });

  it("OTO-09 c: run.create commit oldu ama yanıtı kayboldu → aynı id'li koşu FAILED kapanır, tek iade", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockRejectedValue(new Error("reply lost"));
    await invoke(handler, validReq());
    const { id } = (runCreate.mock.calls[0][0] as any).data;
    expect(id).toEqual(expect.any(String));
    expect(runUpdateMany).toHaveBeenCalledWith({ where: { id, status: "PENDING", tenantId: "tenant-1" }, data: { status: "FAILED", error: "enqueue_failed" } });
    expect(releaseQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("OTO-09 c: run.create ve CAS ikisi de hata (DB kapalı) → önceki gibi tek iade", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockRejectedValue(new Error("db down"));
    runUpdateMany.mockRejectedValue(new Error("db down"));
    await invoke(handler, validReq());
    expect(releaseQuotaMock).toHaveBeenCalledTimes(1);
  });

  it("multiple matching pipelines each claim quota independently and all appear in triggeredRuns", async () => {
    pipelineFindMany.mockResolvedValue([
      { id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true },
      { id: "pipe-2", companyId: "company-1", trigger: "WEBHOOK", enabled: true },
    ]);
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    runCreate.mockResolvedValueOnce({ id: "run-1" }).mockResolvedValueOnce({ id: "run-2" });

    const { res } = await invoke(handler, validReq());

    expect(res.body.triggeredRuns).toEqual(["run-1", "run-2"]);
    expect(claimQuotaMock).toHaveBeenCalledTimes(2);
  });

  it("BRA-P0-02c-1: run.create writes tenantId + workspaceId of the verified company (no idempotencyKey / jobBudget)", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);
    runCreate.mockResolvedValue({ id: "run-1" });

    await invoke(handler, validReq());

    expect(runCreate).toHaveBeenCalledTimes(1);
    const data = runCreate.mock.calls[0]![0].data;
    expect(data).toMatchObject({ pipelineId: "pipe-1", tenantId: "tenant-1", workspaceId: "company-1" });
    // The only replay guard is a Redis signature marker, not a delivery id:
    // nothing is promoted to runs.idempotency_key. Payload never feeds a budget.
    expect(data).not.toHaveProperty("idempotencyKey");
    expect(data).not.toHaveProperty("jobBudget");
  });

  it("BRA-P0-02c-1: slug shared by two tenants — the run is owned by the tenant whose secret verified, never the other", async () => {
    const other = { id: "company-2", tenantId: "tenant-2", slug: "acme", status: "ACTIVE", config: { webhookSecret: "whsec_other" } };
    companyFindMany.mockResolvedValue([other, COMPANY]);
    pipelineFindMany.mockResolvedValue([{ id: "pipe-1", companyId: "company-1", trigger: "WEBHOOK", enabled: true }]);

    await invoke(handler, validReq());

    expect(pipelineFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ companyId: "company-1" }) }),
    );
    const data = runCreate.mock.calls[0]![0].data;
    expect(data.tenantId).toBe("tenant-1");
    expect(data.workspaceId).toBe("company-1");
  });

  it("empty body (no Content-Type) is normalized to an empty buffer and still verified", async () => {
    const timestamp = String(Date.now());
    const signature = sign(timestamp, Buffer.from(""));
    const { res } = await invoke(handler, {
      params: { companySlug: "acme", event: "order.created" },
      body: undefined, // not a Buffer — raw() left nothing parsed
      headers: { "x-webhook-signature": signature, "x-webhook-timestamp": timestamp },
    });
    expect(res.statusCode).toBe(200);
  });

  // ─── OTO-09: trigger origin gate (TRIGGER_ORIGIN_GATE) ───────────────
  describe("OTO-09 trigger origin gate", () => {
    const pipe = (id: string, config: unknown) => ({ id, companyId: COMPANY.id, trigger: "WEBHOOK", enabled: true, config });
    const gateAudit = () => activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === "webhook.origin_gate");

    afterEach(() => { delete process.env.TRIGGER_ORIGIN_GATE; });

    it("flag OFF: every enabled WEBHOOK pipeline runs (legacy), no gate audit", async () => {
      pipelineFindMany.mockResolvedValue([pipe("p-undeclared", {}), pipe("p-mail", { webhookSource: "email" })]);
      runCreate.mockResolvedValueOnce({ id: "r1" }).mockResolvedValueOnce({ id: "r2" });
      const { res } = await invoke(handler, validReq());
      expect(res.body.triggeredRuns).toEqual(["r1", "r2"]);
      expect(gateAudit()).toBeUndefined();
    });

    it("flag ON: only the pipeline that declared the event runs; undeclared, other-event and email are refused", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      pipelineFindMany.mockResolvedValue([
        pipe("p-bound", { webhookEvents: ["order.created"] }),
        pipe("p-tpl", { webhookTemplate: { templateId: "github-push-custom", provider: "GitHub", eventType: "order.created" } }),
        pipe("p-other", { webhookEvents: ["order.paid"] }),
        pipe("p-undeclared", {}),
        pipe("p-mail", { webhookSource: "email", webhookEvents: ["order.created"] }),
      ]);
      runCreate.mockResolvedValueOnce({ id: "r1" }).mockResolvedValueOnce({ id: "r2" });
      const { res } = await invoke(handler, validReq());
      expect(res.statusCode).toBe(200);
      expect(res.body.triggeredRuns).toEqual(["r1", "r2"]);
      expect(runCreate).toHaveBeenCalledTimes(2);
      expect(claimQuotaMock).toHaveBeenCalledTimes(2); // refused pipelines burn no quota
      // The external sender learns nothing about refused pipelines.
      expect(JSON.stringify(res.body)).not.toMatch(/p-other|p-undeclared|p-mail|refused/);
      const audit = gateAudit();
      expect(audit.tenantId).toBe("tenant-1");
      expect(audit.details.origin).toMatchObject({ kind: "signed_webhook", scheme: "hmac-sha256", event: "order.created", emailAuthenticated: false });
      expect(audit.details.refused).toEqual([
        { pipelineId: "p-other", reason: "event_not_bound" },
        { pipelineId: "p-undeclared", reason: "event_not_declared" },
        { pipelineId: "p-mail", reason: "email_origin_unverified" },
      ]);
    });

    it("flag ON: a validly signed SendGrid delivery does not authorize an email-sourced run", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      pipelineFindMany.mockResolvedValue([
        pipe("p-sg", { webhookTemplate: { templateId: "sendgrid-email-delivered", provider: "SendGrid", eventType: "delivered" } }),
      ]);
      const { res } = await invoke(handler, validReq({ params: { companySlug: "acme", event: "delivered" } }));
      expect(res.statusCode).toBe(200);
      expect(res.body.triggeredRuns).toEqual([]);
      expect(runCreate).not.toHaveBeenCalled();
      expect(claimQuotaMock).not.toHaveBeenCalled();
      expect(gateAudit().details.refused).toEqual([{ pipelineId: "p-sg", reason: "email_origin_unverified" }]);
    });

    it("flag ON: Redis down at the replay check → 503, nothing runs", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      redisSet.mockRejectedValueOnce(new Error("redis down"));
      pipelineFindMany.mockResolvedValue([pipe("p-bound", { webhookEvents: ["order.created"] })]);
      const { res } = await invoke(handler, validReq());
      expect(res.statusCode).toBe(503);
      expect(pipelineFindMany).not.toHaveBeenCalled();
      expect(runCreate).not.toHaveBeenCalled();
      expect(claimQuotaMock).not.toHaveBeenCalled();
      expect(gateAudit().details).toMatchObject({ refusedAll: "replay_check_unavailable", origin: { emailAuthenticated: false } });
    });

    it("flag ON: a real catalog template (Shopify orders/create) fires on its route-safe event orders_create", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      pipelineFindMany.mockResolvedValue([
        pipe("p-shop", { webhookTemplate: { templateId: "shopify-order-created", provider: "Shopify", eventType: "orders/create" } }),
      ]);
      runCreate.mockResolvedValueOnce({ id: "r1" });
      const { res } = await invoke(handler, validReq({ params: { companySlug: "acme", event: "orders_create" } }));
      expect(res.body.triggeredRuns).toEqual(["r1"]);
    });

    it("flag ON: duplicate delivery is still short-circuited before the gate", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      redisSet.mockResolvedValueOnce(null);
      const { res } = await invoke(handler, validReq());
      expect(res.body.duplicate).toBe(true);
      expect(pipelineFindMany).not.toHaveBeenCalled();
    });

    it("flag ON: an unsigned or wrongly signed delivery is still refused before the gate", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      const req = validReq();
      (req.headers as any)["x-webhook-signature"] = sign((req.headers as any)["x-webhook-timestamp"], req.body as Buffer, "other-secret");
      const { res } = await invoke(handler, req);
      expect(res.statusCode).toBe(401);
      expect(pipelineFindMany).not.toHaveBeenCalled();
    });

    it("flag ON: a failing gate audit write does not fail the delivery", async () => {
      process.env.TRIGGER_ORIGIN_GATE = "true";
      pipelineFindMany.mockResolvedValue([pipe("p-bound", { webhookEvents: ["order.created"] })]);
      runCreate.mockResolvedValueOnce({ id: "r1" });
      activityLogCreate.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error("db down"));
      const { res, nextErr } = await invoke(handler, validReq());
      expect(nextErr).toBeUndefined();
      expect(res.statusCode).toBe(200);
      expect(res.body.triggeredRuns).toEqual(["r1"]);
    });
  });
});
