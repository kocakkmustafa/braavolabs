/**
 * KOD-13 (BRA-520) — POST /hooks wiring of the deploy health correlation. Same harness as
 * router.test.ts (handler extracted, prisma/redis/quota mocked). Both DEPLOY_HEALTH_CORRELATION
 * and TRIGGER_ORIGIN_GATE must be on, and the origin gate must permit the event for at least
 * one pipeline, before any merge or health record is written.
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
const activityLogFindFirst = vi.hoisted(() => vi.fn());
const runUpdateMany = vi.hoisted(() => vi.fn());
// BRA-219: makbuz bağlı bağlantıda (tenantTx) yazılır; sentinel çıplak prisma'dan ayırt edilir.
const TX = vi.hoisted(() => ({ __tenantTx: true }));
const txTenants = vi.hoisted(() => [] as Array<string | undefined>);
vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findMany: (...a: unknown[]) => companyFindMany(...a) },
    pipeline: { findMany: (...a: unknown[]) => pipelineFindMany(...a) },
    run: { create: (...a: unknown[]) => runCreate(...a), updateMany: (...a: unknown[]) => runUpdateMany(...a), findFirst: async () => null },
    activityLog: {
      create: (...a: unknown[]) => activityLogCreate(...a),
      findFirst: (...a: unknown[]) => activityLogFindFirst(...a),
    },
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
    eval: async () => 1,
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
import { withGrant } from "../intake-source";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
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

async function invoke(handler: (req: any, res: any, next: any) => Promise<void> | void, req: any) {
  const res = mockRes();
  let nextErr: any;
  const next = (err?: any) => {
    nextErr = err;
  };
  await handler({ params: {}, body: Buffer.from(""), headers: {}, ...req }, res, next);
  return { res, nextErr };
}

const SECRET = "whsec_test_secret";
const COMPANY = { id: "company-1", tenantId: "tenant-1", slug: "acme", status: "ACTIVE", config: { webhookSecret: SECRET } };

function sign(timestamp: string, body: Buffer, secret = SECRET): string {
  return crypto
    .createHmac("sha256", secret)
    .update(Buffer.concat([Buffer.from(`${timestamp}.`), body]))
    .digest("hex");
}

const SHA = "c".repeat(40);
const mergedPr = {
  action: "closed",
  number: 9,
  pull_request: { merged: true, merge_commit_sha: SHA, merged_at: new Date().toISOString(), base: { ref: "main" } },
  repository: { full_name: "acme/app" },
};
const simDeploy = {
  deployment: { id: 3, sha: SHA, environment: "staging", payload: { braavo_simulation: true } },
  deployment_status: { state: "failure" },
  repository: { full_name: "acme/app" },
};

const pipelineFor = (events: string[]) => ({ id: "pipe-1", config: { webhookEvents: events } });

describe("KOD-13 deploy health wiring on POST /hooks", () => {
  const handler = getHandler(webhookRouter, "post", "/:companySlug/:event");

  function req(event: string, payload: unknown) {
    const body = Buffer.from(JSON.stringify(payload));
    const timestamp = String(Date.now());
    return {
      params: { companySlug: "acme", event },
      body,
      headers: { "x-webhook-signature": sign(timestamp, body), "x-webhook-timestamp": timestamp },
      ts: Number(timestamp),
    };
  }

  const actions = () => activityLogCreate.mock.calls.map((c) => (c[0] as { data: { action: string } }).data.action);

  beforeEach(() => {
    vi.clearAllMocks();
    redisSet.mockResolvedValue("OK");
    companyFindMany.mockResolvedValue([COMPANY]);
    pipelineFindMany.mockResolvedValue([pipelineFor(["pull_request", "deployment_status"])]);
    activityLogCreate.mockResolvedValue({});
    activityLogFindFirst.mockResolvedValue(null);
    runCreate.mockResolvedValue({ id: "run-1" });
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    enqueueRunMock.mockResolvedValue(undefined);
    process.env.TRIGGER_ORIGIN_GATE = "true";
    process.env.DEPLOY_HEALTH_CORRELATION = "true";
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.DEPLOY_HEALTH_CORRELATION;
  });

  it("records a permitted merged PR as a merge record with the signed time", async () => {
    const r = req("pull_request", mergedPr);
    const { res } = await invoke(handler, r);
    expect(res.statusCode).toBe(200);
    expect(res.body.triggeredRuns).toEqual(["run-1"]);
    const row = activityLogCreate.mock.calls.find((c) => c[0].data.action === "deploy_health.merge_record")![0].data;
    expect(row).toMatchObject({
      tenantId: "tenant-1",
      resourceId: "company-1",
      details: { mergeCommitSha: SHA, repository: "acme/app", prNumber: 9, signedAtMs: r.ts, proof: "company_signature", runIds: ["run-1"] },
    });
  });

  it("KOD-13 b: a delivery GitHub signed itself is recorded as github_signature with GitHub's own time", async () => {
    const at = new Date(Math.floor(Date.now() / 1000) * 1000 - 3_600_000).toISOString();
    const body = Buffer.from(JSON.stringify({ ...mergedPr, pull_request: { ...mergedPr.pull_request, merged_at: at, updated_at: at } }));
    const mac = crypto.createHmac("sha256", SECRET).update(body).digest("hex");
    const delivery = (signature: string) => ({
      params: { companySlug: "acme", event: "pull_request" },
      body,
      headers: { "x-hub-signature-256": "sha256=" + signature, "x-github-event": "pull_request" },
    });
    const forged = await invoke(handler, delivery(mac.replace(/^./, (c) => (c === "0" ? "1" : "0"))));
    expect(forged.res.statusCode).toBe(401);
    expect(actions()).toEqual([]);
    expect((await invoke(handler, delivery(mac))).res.statusCode).toBe(200);
    const row = activityLogCreate.mock.calls.find((c) => c[0].data.action === "deploy_health.merge_record")![0].data;
    expect(row.details).toMatchObject({ proof: "github_signature", runIds: ["run-1"], signedAtMs: Date.parse(at), mergedAtMs: Date.parse(at) });
  });

  it("KOD-13 b: a delivery signed with a source grant is not recorded as the company secret's", async () => {
    const g = withGrant({ webhookSecret: SECRET }, "github", "admin", new Date());
    companyFindMany.mockResolvedValue([{ ...COMPANY, config: g.config }]);
    pipelineFindMany.mockResolvedValue([{ id: "p1", config: { webhookEvents: ["issues", "pull_request"], webhookSource: "github" } }]);
    const body = Buffer.from(JSON.stringify(mergedPr));
    const ts = String(Date.now());
    await invoke(handler, {
      params: { companySlug: "acme", event: "pull_request" }, body,
      headers: { "x-webhook-signature": sign(ts, body, g.secret), "x-webhook-timestamp": ts, "x-webhook-source": "github" },
    });
    const row = activityLogCreate.mock.calls.find((c) => c[0].data.action === "deploy_health.merge_record")![0].data;
    expect(row.details.proof).toBe("source_grant");
  });

  it("matches a permitted simulated deployment to the merge and writes the health record", async () => {
    const r = req("deployment_status", simDeploy);
    activityLogFindFirst.mockResolvedValue({ id: "m-1", details: { signedAtMs: r.ts - 60_000, prNumber: 9 } });
    const { res } = await invoke(handler, r);
    expect(res.statusCode).toBe(200);
    // External response unchanged: no health details leak to the sender.
    expect(res.body).not.toHaveProperty("outcome");
    expect(activityLogFindFirst.mock.calls[0][0].where).toMatchObject({ tenantId: "tenant-1", resourceId: "company-1" });
    const row = activityLogCreate.mock.calls.find((c) => c[0].data.action === "deploy_health.record")![0].data;
    expect(row.details).toMatchObject({
      outcome: "unhealthy",
      mergeRecordId: "m-1",
      prNumber: 9,
      liveDeployment: false,
      deliveredAtMs: r.ts,
    });
  });

  it.each([
    ["pull_request", mergedPr],
    ["deployment_status", simDeploy],
  ])("writes nothing with DEPLOY_HEALTH_CORRELATION off (%s)", async (event, payload) => {
    delete process.env.DEPLOY_HEALTH_CORRELATION;
    await invoke(handler, req(event as string, payload));
    expect(actions().filter((a) => a.startsWith("deploy_health."))).toEqual([]);
    expect(activityLogFindFirst).not.toHaveBeenCalled();
  });

  it("a delivery to /hooks/<slug>/deploy_health cannot produce a deploy_health.* row", async () => {
    await invoke(handler, req("deploy_health", { outcome: "healthy" }));
    expect(actions()).toContain("webhook.deploy_health");
    expect(actions().filter((a) => a.startsWith("deploy_health."))).toEqual([]);
  });

  it("writes nothing with the origin gate off (no permitted evidence)", async () => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    await invoke(handler, req("pull_request", mergedPr));
    expect(actions()).not.toContain("deploy_health.merge_record");
    expect(activityLogFindFirst).not.toHaveBeenCalled();
  });

  it("writes nothing when the gate refuses the event for every pipeline", async () => {
    pipelineFindMany.mockResolvedValue([pipelineFor(["push"])]);
    await invoke(handler, req("deployment_status", simDeploy));
    expect(actions()).not.toContain("deploy_health.record");
    expect(activityLogFindFirst).not.toHaveBeenCalled();
  });

  it("counts a permitted pipeline even when its quota claim fails", async () => {
    claimQuotaMock.mockResolvedValue({ claimed: false, value: 100, limit: 100 });
    const { res } = await invoke(handler, req("pull_request", mergedPr));
    expect(res.body.triggeredRuns).toEqual([]);
    expect(actions()).toContain("deploy_health.merge_record");
  });

  it("a failing health write does not fail the delivery", async () => {
    activityLogFindFirst.mockRejectedValue(new Error("db down"));
    const { res, nextErr } = await invoke(handler, req("deployment_status", simDeploy));
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(200);
    expect(res.body.triggeredRuns).toEqual(["run-1"]);
  });
});
