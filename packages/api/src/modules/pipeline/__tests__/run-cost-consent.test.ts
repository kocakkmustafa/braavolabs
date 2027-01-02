import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const pipelineFindUnique = vi.hoisted(() => vi.fn());
const runCreate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const claimQuotaMock = vi.hoisted(() => vi.fn());
const enqueueRunMock = vi.hoisted(() => vi.fn());
const linksFindMany = vi.hoisted(() => vi.fn());
const memberKeysFindMany = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());
const preparePairedMock = vi.hoisted(() => vi.fn());
const consentCreate = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  prisma: {
    pipeline: { findUnique: (...a: unknown[]) => pipelineFindUnique(...a) },
    run: { create: (...a: unknown[]) => runCreate(...a) },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
    userAIConfig: { findMany: (...a: unknown[]) => linksFindMany(...a) },
    memberProviderKey: { findMany: (...a: unknown[]) => memberKeysFindMany(...a) },
  },
  tenantTx: (...a: unknown[]) => tenantTxMock(...a),
}));
vi.mock("../paired-task", () => ({ preparePairedTask: (...a: unknown[]) => preparePairedMock(...a) }));
vi.mock("../runner", () => ({
  enqueueRun: (...a: unknown[]) => enqueueRunMock(...a),
  registerSchedule: vi.fn(),
  removeSchedule: vi.fn(),
}));
vi.mock("../../../lib/queue", () => ({
  runQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
  scheduleQueue: { getJobSchedulers: vi.fn().mockResolvedValue([]) },
}));
vi.mock("../../billing/metering", () => ({ claimQuota: (...a: unknown[]) => claimQuotaMock(...a) }));
vi.mock("@anthropic-ai/sdk", () => ({ default: class {} }));
vi.mock("../../../config/env", () => ({ env: { CLAUDE_MODEL: "claude-x" } }));
vi.mock("../../../services/ai-client", () => ({ getTenantAIConfig: vi.fn() }));
vi.mock("../../../lib/modelPricing", () => ({ estimatePipelineCostUsd: vi.fn() }));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import { pipelineRouter } from "../router";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

function mockRes() {
  const res: any = {
    statusCode: 200,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

async function invoke(handler: any, req: any) {
  const res = mockRes();
  let nextErr: any = undefined;
  const next = (err?: any) => {
    nextErr = err;
  };
  await handler({ auth: { tenantId: "tenant-1", userId: "user-1", role: "admin" }, params: {}, body: {}, query: {}, ...req }, res, next);
  return { res, nextErr };
}

const run = getHandler(pipelineRouter, "post", "/:id/run");
const quoteRoute = getHandler(pipelineRouter, "post", "/:id/cost-quote");
const updatedAt = new Date("2026-12-21T00:00:00.000Z");
const pipeline = {
  id: "pipe-1",
  steps: [{ name: "s1", agentRole: "imported_operator", order: 0 }],
  updatedAt,
  companyId: "co-1",
  trigger: "MANUAL",
  config: {},
  company: { tenantId: "tenant-1", status: "ACTIVE" },
};

function expectNoRun() {
  expect(claimQuotaMock).not.toHaveBeenCalled();
  expect(runCreate).not.toHaveBeenCalled();
  expect(enqueueRunMock).not.toHaveBeenCalled();
}

async function quote(body: unknown = {}) {
  const { res, nextErr } = await invoke(quoteRoute, { params: { id: "pipe-1" }, body });
  expect(nextErr).toBeUndefined();
  return res.body as { quote: { quoteId: string; upperBoundUsd: string | null; status: string }; consentRequired: boolean };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllEnvs();
  pipelineFindUnique.mockResolvedValue(pipeline);
  activityLogCreate.mockResolvedValue({});
  runCreate.mockResolvedValue({ id: "run-1" });
  enqueueRunMock.mockResolvedValue("job-1");
  claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
  consentCreate.mockResolvedValue({ runId: "run-1" });
  tenantTxMock.mockImplementation(async (fn: (tx: unknown) => unknown) =>
    fn({
      $queryRaw: vi.fn().mockResolvedValue([{ id: "pipe-1" }]),
      run: { create: (...a: unknown[]) => runCreate(...a) },
      runCostConsent: { create: (...a: unknown[]) => consentCreate(...a) },
    }),
  );
  linksFindMany.mockResolvedValue([{ provider: "ANTHROPIC", baseUrl: null }]);
  memberKeysFindMany.mockResolvedValue([]);
});

describe("MAL-02 pre-run cost consent", () => {
  it("flag OFF: run starts without consent (unchanged behaviour)", async () => {
    const { res, nextErr } = await invoke(run, { params: { id: "pipe-1" } });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(activityLogCreate.mock.calls[0][0].data.details.costConsent).toBeUndefined();
    expect(tenantTxMock).not.toHaveBeenCalled();
    expect(consentCreate).not.toHaveBeenCalled();
    expect(linksFindMany).not.toHaveBeenCalled();
  });

  it("quote route is read-only and reports a verified bound only under the cap flag", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const q = await quote({ budget: { maxUsd: 4 } });
    expect(q.quote).toMatchObject({ status: "verified", upperBoundUsd: "4.000000" });
    expect(q.consentRequired).toBe(false);
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect((await quote({ budget: { maxUsd: 4 } })).quote).toMatchObject({ status: "unverified", upperBoundUsd: null });
    expect((await quote()).quote).toMatchObject({ status: "unbounded", upperBoundUsd: null });
    expectNoRun();
    expect(activityLogCreate).not.toHaveBeenCalled();
  });

  it("quote route: unknown pipeline 404, malformed budget 400", async () => {
    pipelineFindUnique.mockResolvedValueOnce(null);
    expect((await invoke(quoteRoute, { params: { id: "x" } })).nextErr.statusCode).toBe(404);
    expect((await invoke(quoteRoute, { params: { id: "pipe-1" }, body: { budget: { maxUsd: -1 } } })).nextErr.statusCode).toBe(400);
  });

  describe("flag ON", () => {
    beforeEach(() => {
      vi.stubEnv("RUN_COST_CONSENT", "true");
      vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    });

    it("missing consent → 409 with the quote, before quota or Run", async () => {
      const { nextErr } = await invoke(run, { params: { id: "pipe-1" }, body: { budget: { maxUsd: 2 } } });
      expect(nextErr.statusCode).toBe(409);
      expect(nextErr.code).toBe("cost-consent-required");
      expect(nextErr.details.quote).toMatchObject({ status: "verified", upperBoundUsd: "2.000000" });
      expectNoRun();
    });

    it("matching consent starts the run and records the approved bound", async () => {
      const q = (await quote({ budget: { maxUsd: 2 } })).quote;
      const { res, nextErr } = await invoke(run, {
        params: { id: "pipe-1" },
        body: { budget: { maxUsd: 2 }, costConsent: { quoteId: q.quoteId, upperBoundUsd: q.upperBoundUsd } },
      });
      expect(nextErr).toBeUndefined();
      expect(res.statusCode).toBe(201);
      expect(activityLogCreate.mock.calls[0][0].data.details.costConsent).toEqual({
        quoteId: q.quoteId,
        upperBoundUsd: "2.000000",
        status: "verified",
      });
      // Stored with the run, in the transaction that creates it.
      expect(tenantTxMock).toHaveBeenCalledTimes(1);
      expect(consentCreate.mock.calls[0][0].data).toEqual({
        runId: "run-1",
        tenantId: "tenant-1",
        userId: "user-1",
        quoteId: q.quoteId,
        status: "verified",
        upperBoundUsd: "2.000000",
        taskBudgetUsd: "2.000000",
      });
    });

    it("a consent that cannot be stored starts nothing", async () => {
      const q = (await quote({ budget: { maxUsd: 2 } })).quote;
      consentCreate.mockRejectedValueOnce(new Error("invalid cost consent"));
      const { nextErr } = await invoke(run, {
        params: { id: "pipe-1" },
        body: { budget: { maxUsd: 2 }, costConsent: { quoteId: q.quoteId, upperBoundUsd: q.upperBoundUsd } },
      });
      expect(nextErr.message).toBe("invalid cost consent");
      expect(enqueueRunMock).not.toHaveBeenCalled();
    });

    it("a quote counts until validUntil and not after it", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        vi.setSystemTime(new Date("2026-12-23T12:04:59.000Z"));
        const q = (await quote({ budget: { maxUsd: 2 } })).quote as { quoteId: string; upperBoundUsd: string; validUntil?: string };
        expect(q.validUntil).toBe("2026-12-23T12:10:00.000Z");
        const body = { budget: { maxUsd: 2 }, costConsent: { quoteId: q.quoteId, upperBoundUsd: q.upperBoundUsd } };
        vi.setSystemTime(new Date("2026-12-23T12:10:00.000Z"));
        const late = await invoke(run, { params: { id: "pipe-1" }, body });
        expect(late.nextErr.code).toBe("cost-consent-stale");
        expect(late.nextErr.details.quote.quoteId).not.toBe(q.quoteId);
        expectNoRun();
        vi.setSystemTime(new Date("2026-12-23T12:09:59.999Z"));
        expect((await invoke(run, { params: { id: "pipe-1" }, body })).res.statusCode).toBe(201);
        expect(consentCreate.mock.calls[0][0].data.quoteId).toBe(q.quoteId);
      } finally {
        vi.useRealTimers();
      }
    });

    it("unbounded run needs consent to null; zero is not accepted for unknown", async () => {
      const q = (await quote()).quote;
      expect(q.upperBoundUsd).toBeNull();
      const zero = await invoke(run, {
        params: { id: "pipe-1" },
        body: { costConsent: { quoteId: q.quoteId, upperBoundUsd: "0.000000" } },
      });
      expect(zero.nextErr.code).toBe("cost-consent-stale");
      expectNoRun();
      const ok = await invoke(run, { params: { id: "pipe-1" }, body: { costConsent: { quoteId: q.quoteId, upperBoundUsd: null } } });
      expect(ok.nextErr).toBeUndefined();
      expect(activityLogCreate.mock.calls[0][0].data.details.costConsent.status).toBe("unbounded");
    });

    it("consent for another budget, another person or an edited pipeline is stale", async () => {
      const q = (await quote({ budget: { maxUsd: 2 } })).quote;
      const consent = { quoteId: q.quoteId, upperBoundUsd: q.upperBoundUsd };
      expect((await invoke(run, { params: { id: "pipe-1" }, body: { budget: { maxUsd: 5 }, costConsent: consent } })).nextErr.code).toBe(
        "cost-consent-stale",
      );
      expect(
        (
          await invoke(run, {
            params: { id: "pipe-1" },
            auth: { tenantId: "tenant-1", userId: "user-2", role: "admin" },
            body: { budget: { maxUsd: 2 }, costConsent: consent },
          })
        ).nextErr.code,
      ).toBe("cost-consent-stale");
      pipelineFindUnique.mockResolvedValueOnce({ ...pipeline, updatedAt: new Date(updatedAt.getTime() + 1000) });
      expect((await invoke(run, { params: { id: "pipe-1" }, body: { budget: { maxUsd: 2 }, costConsent: consent } })).nextErr.code).toBe(
        "cost-consent-stale",
      );
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      const stale = await invoke(run, { params: { id: "pipe-1" }, body: { budget: { maxUsd: 2 }, costConsent: consent } });
      expect(stale.nextErr.code).toBe("cost-consent-stale");
      expect(stale.nextErr.details.quote).toMatchObject({ status: "unverified", upperBoundUsd: null });
      expectNoRun();
    });

    it("a tenant provider that can under-report makes the quote unverified (member keys count)", async () => {
      memberKeysFindMany.mockResolvedValue([{ provider: "DEEPSEEK" }]);
      const q = (await quote({ budget: { maxUsd: 2 } })).quote as unknown as {
        status: string;
        upperBoundUsd: null;
        unverifiedReasons: string[];
      };
      expect(q).toMatchObject({
        status: "unverified",
        upperBoundUsd: null,
        unverifiedReasons: ["provider-deepseek-output-may-exceed-max-tokens"],
      });
      expect(linksFindMany.mock.calls[0][0]).toEqual({ where: { tenantId: "tenant-1" }, select: { provider: true, baseUrl: true } });
      expect(memberKeysFindMany.mock.calls[0][0]).toEqual({ where: { tenantId: "tenant-1", provider: { not: "VOYAGE" } }, select: { provider: true } });
    });

    it("consent given before a risky provider was added is stale", async () => {
      const q = (await quote({ budget: { maxUsd: 2 } })).quote;
      linksFindMany.mockResolvedValue([
        { provider: "ANTHROPIC", baseUrl: null },
        { provider: "CUSTOM", baseUrl: "https://x" },
      ]);
      const { nextErr } = await invoke(run, {
        params: { id: "pipe-1" },
        body: { budget: { maxUsd: 2 }, costConsent: { quoteId: q.quoteId, upperBoundUsd: q.upperBoundUsd } },
      });
      expect(nextErr.code).toBe("cost-consent-stale");
      expectNoRun();
    });

    it("paired review and work-session starts are gated before any preparation, transaction or quota claim", async () => {
      const paired = getHandler(pipelineRouter, "post", "/:id/paired-review");
      const a = await invoke(paired, { params: { id: "pipe-1" }, body: { pairedStep: {} } });
      expect(a.nextErr.code).toBe("cost-consent-required");
      const b = await invoke(run, { params: { id: "pipe-1" }, body: { workSessionId: "ws-1" } });
      expect(b.nextErr.code).toBe("cost-consent-required");
      expect(preparePairedMock).not.toHaveBeenCalled();
      expect(tenantTxMock).not.toHaveBeenCalled();
      expectNoRun();
    });

    it("malformed consent → 400", async () => {
      const { nextErr } = await invoke(run, { params: { id: "pipe-1" }, body: { costConsent: { ok: true } } });
      expect(nextErr.statusCode).toBe(400);
      expect(nextErr.code).toBe("cost-consent-invalid");
      expectNoRun();
    });
  });
});
