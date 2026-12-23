/**
 * ENT-07 (BRA-519) — POST /hooks/:companySlug/:event with per-source intake
 * authorization, and the admin grant routes. Same harness as router.test.ts:
 * handlers exercised directly with mocked prisma / redis / quota.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const companyFindMany = vi.hoisted(() => vi.fn());
const companyFindFirst = vi.hoisted(() => vi.fn());
const companyUpdateMany = vi.hoisted(() => vi.fn());
const plainCompanyUpdateMany = vi.hoisted(() => vi.fn());
const companyUpdate = vi.hoisted(() => vi.fn());
const pipelineFindFirst = vi.hoisted(() => vi.fn());
const pipelineUpdate = vi.hoisted(() => vi.fn());
const pipelineFindMany = vi.hoisted(() => vi.fn());
const runCreate = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const txActivityLogCreate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    company: {
      findMany: (...a: unknown[]) => companyFindMany(...a), findFirst: (...a: unknown[]) => companyFindFirst(...a),
      updateMany: (...a: unknown[]) => plainCompanyUpdateMany(...a), update: (...a: unknown[]) => companyUpdate(...a),
    },
    pipeline: {
      findMany: (...a: unknown[]) => pipelineFindMany(...a), findFirst: (...a: unknown[]) => pipelineFindFirst(...a),
      update: (...a: unknown[]) => pipelineUpdate(...a),
    },
    run: { create: (...a: unknown[]) => runCreate(...a), updateMany: vi.fn() },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
  },
  tenantTx: async (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async () => [{}], // holdTenant
    company: { findFirst: (...a: unknown[]) => companyFindFirst(...a), updateMany: (...a: unknown[]) => companyUpdateMany(...a) },
    pipeline: { findFirst: (...a: unknown[]) => pipelineFindFirst(...a), updateMany: (...a: unknown[]) => pipelineUpdate(...a) },
    activityLog: { create: (...a: unknown[]) => txActivityLogCreate(...a) },
  }),
}));

const redisSet = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/redis", () => ({
  redis: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), set: (...a: unknown[]) => redisSet(...a) },
}));

const enqueueRunMock = vi.hoisted(() => vi.fn());
vi.mock("../../pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => enqueueRunMock(...a) }));
const claimQuotaMock = vi.hoisted(() => vi.fn());
vi.mock("../../billing/metering", () => ({
  claimQuota: (...a: unknown[]) => claimQuotaMock(...a),
  releaseQuota: vi.fn(),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.braavolabs.com" } }));

import { webhookRouter, webhookTemplateRouter } from "../router";
import { withGrant } from "../intake-source";

function routeStack(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack.map((s: any) => s.handle) as Array<(req: any, res: any, next: any) => unknown>;
}

function mockRes() {
  return {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
}

/** Run the route's middleware chain (skipping body parsers) up to the handler. */
async function run(handlers: Array<(req: any, res: any, next: any) => unknown>, req: any, skipFirst = 0) {
  const res = mockRes();
  let nextErr: any;
  for (const h of handlers.slice(skipFirst)) {
    let advanced = false;
    await h(req, res, (err?: any) => { advanced = !err; nextErr = err; });
    if (!advanced) break;
  }
  return { res, nextErr };
}

const COMPANY_SECRET = "whsec_company_secret";
const NOW = new Date("2026-12-21T00:00:00Z");
const github = withGrant({ webhookSecret: COMPANY_SECRET }, "github", "admin-1", NOW);
const slack = withGrant(github.config, "slack", "admin-1", NOW);
const COMPANY = { id: "company-1", tenantId: "tenant-1", slug: "acme", status: "ACTIVE", config: slack.config };

const ISSUE_PIPE = { id: "p-issue", config: { webhookTemplate: { templateId: "github-issue-created", provider: "GitHub", eventType: "issues" } } };
const CHAT_PIPE = { id: "p-chat", config: { webhookTemplate: { templateId: "slack-message-posted", provider: "Slack", eventType: "message" }, webhookEvents: ["issues"] } };
const SLACK_PIPE = { id: "p-slack", config: { webhookSource: "slack", webhookEvents: ["issues"] } };
const GENERIC_PIPE = { id: "p-generic", config: { webhookEvents: ["order.created"] } };

function sign(ts: string, body: Buffer, secret: string) {
  return crypto.createHmac("sha256", secret).update(Buffer.concat([Buffer.from(`${ts}.`), body])).digest("hex");
}
function delivery(secret: string, source?: string, event = "issues") {
  const body = Buffer.from(JSON.stringify({ action: "opened" }));
  const ts = String(Date.now());
  const headers: Record<string, string> = { "x-webhook-signature": sign(ts, body, secret), "x-webhook-timestamp": ts };
  if (source !== undefined) headers["x-webhook-source"] = source;
  return { params: { companySlug: "acme", event }, body, headers };
}

const gateAudit = () => activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === "webhook.origin_gate");

describe("ENT-07 POST /hooks with per-source intake authorization", () => {
  const hook = routeStack(webhookRouter, "post", "/:companySlug/:event");

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TRIGGER_ORIGIN_GATE = "true";
    process.env.SOURCE_INTAKE_AUTH = "true";
    redisSet.mockResolvedValue("OK");
    companyFindMany.mockResolvedValue([COMPANY]);
    pipelineFindMany.mockResolvedValue([ISSUE_PIPE, CHAT_PIPE, SLACK_PIPE, GENERIC_PIPE]);
    activityLogCreate.mockResolvedValue({});
    let n = 0;
    runCreate.mockImplementation(async (args: any) => ({ id: `run-${args.data.pipelineId}-${++n}` }));
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    enqueueRunMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
  });

  it("company-wide secret no longer starts an issue pipeline; a generic pipeline still runs", async () => {
    const generic = await run(hook, delivery(COMPANY_SECRET, undefined, "order.created"), 2);
    expect(generic.res.statusCode).toBe(200);
    expect(runCreate.mock.calls.map((c) => c[0].data.pipelineId)).toEqual(["p-generic"]);
    vi.clearAllMocks();
    activityLogCreate.mockResolvedValue({});
    const { res } = await run(hook, delivery(COMPANY_SECRET), 2);
    expect(res.statusCode).toBe(200);
    expect(runCreate).not.toHaveBeenCalled();
    const audit = gateAudit();
    expect(audit.details.intakeSource).toBe("company_secret");
    expect(audit.details.refused).toEqual(expect.arrayContaining([
      { pipelineId: "p-issue", reason: "intake_source_unverified" },
      { pipelineId: "p-chat", reason: "intake_source_ambiguous" },
      { pipelineId: "p-slack", reason: "intake_source_ambiguous" },
    ]));
  });

  it("the GitHub grant starts only the GitHub issue pipeline", async () => {
    const { res } = await run(hook, delivery(github.secret, "github"), 2);
    expect(res.statusCode).toBe(200);
    expect(runCreate.mock.calls.map((c) => c[0].data.pipelineId)).toEqual(["p-issue"]);
    const audit = gateAudit();
    expect(audit.details.intakeSource).toBe("github");
    expect(JSON.stringify(activityLogCreate.mock.calls)).not.toContain(github.secret);
  });

  it("a source grant never starts a generic pipeline", async () => {
    await run(hook, delivery(github.secret, "github", "order.created"), 2);
    expect(runCreate).not.toHaveBeenCalled();
    expect(gateAudit().details.refused).toContainEqual({ pipelineId: "p-generic", reason: "source_grant_not_for_pipeline" });
  });

  it("the Slack grant cannot start the GitHub issue pipeline", async () => {
    pipelineFindMany.mockResolvedValue([ISSUE_PIPE]);
    await run(hook, delivery(slack.secret, "slack"), 2);
    expect(runCreate).not.toHaveBeenCalled();
    expect(gateAudit().details.refused).toEqual([{ pipelineId: "p-issue", reason: "intake_source_mismatch" }]);
  });

  it("a Slack chat pipeline runs on the Slack grant", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "p-only-chat", config: { webhookTemplate: { templateId: "slack-message-posted" } } }]);
    const { res } = await run(hook, delivery(slack.secret, "slack", "message"), 2);
    expect(res.body.triggeredRuns).toHaveLength(1);
  });

  it("naming a source but signing with the company secret is rejected (401)", async () => {
    const { res } = await run(hook, delivery(COMPANY_SECRET, "github"), 2);
    expect(res.statusCode).toBe(401);
    expect(pipelineFindMany).not.toHaveBeenCalled();
  });

  it("one source's secret under another source's name is rejected (401)", async () => {
    const { res } = await run(hook, delivery(github.secret, "slack"), 2);
    expect(res.statusCode).toBe(401);
  });

  it("an ungranted source answers like a bad signature (401, no probing); an unknown source 401", async () => {
    const twilio = withGrant({}, "twilio", "a", NOW).secret;
    const ungranted = await run(hook, delivery(twilio, "twilio"), 2);
    const badSig = await run(hook, delivery("0".repeat(64), "github"), 2);
    expect(ungranted.res.statusCode).toBe(401);
    expect(ungranted.res.body).toEqual(badSig.res.body);
    expect((await run(hook, delivery(github.secret, "__proto__"), 2)).res.statusCode).toBe(401);
    expect((await run(hook, delivery(github.secret, "email"), 2)).res.statusCode).toBe(401);
  });

  it("a revoked grant stops working on the next delivery", async () => {
    const revoked = { ...COMPANY, config: { ...slack.config, intakeSources: { ...(slack.config as any).intakeSources, github: { kind: "issue", grantedBy: "a", grantedAt: NOW.toISOString(), revokedAt: NOW.toISOString() } } } };
    companyFindMany.mockResolvedValue([revoked]);
    expect((await run(hook, delivery(github.secret, "github"), 2)).res.statusCode).toBe(401);
  });

  it("the source header is case- and space-insensitive", async () => {
    pipelineFindMany.mockResolvedValue([ISSUE_PIPE]);
    const { res } = await run(hook, delivery(github.secret, " GitHub "), 2);
    expect(res.statusCode).toBe(200);
    expect(res.body.triggeredRuns).toHaveLength(1);
  });

  it("several tenants sharing a slug: the grant picks the right one", async () => {
    const other = { ...COMPANY, id: "company-2", tenantId: "tenant-2", config: withGrant({}, "github", "x", NOW).config };
    companyFindMany.mockResolvedValue([other, COMPANY]);
    pipelineFindMany.mockResolvedValue([ISSUE_PIPE]);
    await run(hook, delivery(github.secret, "github"), 2);
    expect(pipelineFindMany.mock.calls[0][0].where.companyId).toBe("company-1");
    expect(runCreate.mock.calls[0][0].data.tenantId).toBe("tenant-1");
  });

  it("a variant intake event name is still intake (issues.opened, message.im)", async () => {
    pipelineFindMany.mockResolvedValue([{ id: "p-var", config: { webhookEvents: ["issues.opened"] } }]);
    await run(hook, delivery(COMPANY_SECRET, undefined, "issues.opened"), 2);
    expect(runCreate).not.toHaveBeenCalled();
    expect(gateAudit().details.refused).toEqual([{ pipelineId: "p-var", reason: "intake_source_unverified" }]);
  });

  it("flag OFF: header ignored, company secret starts every declared pipeline (legacy)", async () => {
    delete process.env.SOURCE_INTAKE_AUTH;
    const { res } = await run(hook, delivery(COMPANY_SECRET, "github"), 2);
    expect(res.statusCode).toBe(200);
    expect(runCreate.mock.calls.map((c) => c[0].data.pipelineId).sort()).toEqual(["p-chat", "p-issue", "p-slack"]);
    expect(gateAudit().details).not.toHaveProperty("intakeSource");
  });

  it("OTO-09 gate OFF: SOURCE_INTAKE_AUTH alone adds nothing beyond the flag-off transition", async () => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    // Company secret with a header: legacy, every enabled pipeline (no gate).
    let r = await run(hook, delivery(COMPANY_SECRET, "github"), 2);
    expect(r.res.statusCode).toBe(200);
    expect(runCreate.mock.calls.map((c) => c[0].data.pipelineId).sort()).toEqual(["p-chat", "p-generic", "p-issue", "p-slack"]);
    // An unknown header is not refused while the feature is inert.
    runCreate.mockClear();
    r = await run(hook, delivery(COMPANY_SECRET, "email"), 2);
    expect(r.res.statusCode).toBe(200);
  });
});

describe("ENT-07 b transition: grant-signed deliveries while SOURCE_INTAKE_AUTH is off", () => {
  const hook = routeStack(webhookRouter, "post", "/:companySlug/:event");
  const started = () => runCreate.mock.calls.map((c) => c[0].data.pipelineId).sort();
  const eventAudit = (event = "issues") => activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === `webhook.${event}`);

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.SOURCE_INTAKE_AUTH;
    delete process.env.TRIGGER_ORIGIN_GATE;
    redisSet.mockResolvedValue("OK");
    companyFindMany.mockResolvedValue([COMPANY]);
    pipelineFindMany.mockResolvedValue([ISSUE_PIPE, CHAT_PIPE, SLACK_PIPE, GENERIC_PIPE]);
    activityLogCreate.mockResolvedValue({});
    let n = 0;
    runCreate.mockImplementation(async (args: any) => ({ id: `run-${args.data.pipelineId}-${++n}` }));
    claimQuotaMock.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    enqueueRunMock.mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
  });

  for (const gate of [false, true]) {
    describe(`OTO-09 gate ${gate ? "ON" : "OFF"}`, () => {
      beforeEach(() => { if (gate) process.env.TRIGGER_ORIGIN_GATE = "true"; });

      it("a grant-signed delivery is accepted and starts only its own source's intake pipeline", async () => {
        const { res } = await run(hook, delivery(github.secret, "github"), 2);
        expect(res.statusCode).toBe(200);
        expect(started()).toEqual(["p-issue"]);
        expect(eventAudit().details.intakeSource).toBe("github");
        if (gate) {
          expect(gateAudit().details.intakeSource).toBe("github");
          expect(gateAudit().details.refused).toEqual(expect.arrayContaining([
            { pipelineId: "p-chat", reason: "intake_source_ambiguous" },
            { pipelineId: "p-slack", reason: "intake_source_ambiguous" },
            { pipelineId: "p-generic", reason: "event_not_bound" },
          ]));
        }
      });

      it("the same delivery gives the same result once the flag turns on (no gap)", async () => {
        await run(hook, delivery(github.secret, "github"), 2);
        const off = started();
        runCreate.mockClear();
        process.env.TRIGGER_ORIGIN_GATE = "true";
        process.env.SOURCE_INTAKE_AUTH = "true";
        await run(hook, delivery(github.secret, "github"), 2);
        expect(started()).toEqual(off);
        expect(off).toEqual(["p-issue"]);
      });

      it("a grant never starts a generic pipeline", async () => {
        const { res } = await run(hook, delivery(github.secret, "github", "order.created"), 2);
        expect(res.statusCode).toBe(200);
        // Gate off: legacy runs on any event, so only the github intake pipeline remains; never p-generic.
        expect(started()).toEqual(gate ? [] : ["p-issue"]);
      });

      it("dual accept: the company secret with the header still works as before (legacy)", async () => {
        const { res } = await run(hook, delivery(COMPANY_SECRET, "github"), 2);
        expect(res.statusCode).toBe(200);
        expect(started()).toEqual(gate ? ["p-chat", "p-issue", "p-slack"] : ["p-chat", "p-generic", "p-issue", "p-slack"]);
        expect(eventAudit().details).not.toHaveProperty("intakeSource");
        if (gate) expect(gateAudit().details).not.toHaveProperty("intakeSource");
      });

      it("another source's grant, a revoked grant or a grant without the header is 401", async () => {
        let r = await run(hook, delivery(slack.secret, "github"), 2);
        expect(r.res.statusCode).toBe(401);
        r = await run(hook, delivery(github.secret), 2);
        expect(r.res.statusCode).toBe(401);
        const revoked = { ...COMPANY, config: { ...COMPANY.config, intakeSources: { ...COMPANY.config.intakeSources, github: { kind: "issue", grantedBy: "a", grantedAt: NOW.toISOString(), revokedAt: NOW.toISOString() } } } };
        companyFindMany.mockResolvedValue([revoked]);
        r = await run(hook, delivery(github.secret, "github"), 2);
        expect(r.res.statusCode).toBe(401);
        expect(runCreate).not.toHaveBeenCalled();
      });

      it("a named source without any secret is 401, not the 403 that would tell grants apart", async () => {
        companyFindMany.mockResolvedValue([{ ...COMPANY, config: {} }]);
        const { res } = await run(hook, delivery(github.secret, "github"), 2);
        expect(res.statusCode).toBe(401);
      });
    });
  }

  for (const offGate of [true, false]) {
    it(`rollback (${offGate ? "SOURCE_INTAKE_AUTH" : "both flags"} off): a switched sender keeps the same runs`, async () => {
      const SLACK_ONLY = { id: "p-slack-only", config: { webhookSource: "slack", webhookEvents: ["message"] } };
      pipelineFindMany.mockResolvedValue([SLACK_ONLY, ISSUE_PIPE, GENERIC_PIPE]);
      process.env.TRIGGER_ORIGIN_GATE = "true";
      process.env.SOURCE_INTAKE_AUTH = "true";
      let r = await run(hook, delivery(slack.secret, "slack", "message"), 2);
      expect(r.res.statusCode).toBe(200);
      const on = started();
      expect(on).toEqual(["p-slack-only"]);
      runCreate.mockClear();
      delete process.env.SOURCE_INTAKE_AUTH;
      if (!offGate) delete process.env.TRIGGER_ORIGIN_GATE;
      r = await run(hook, delivery(slack.secret, "slack", "message"), 2);
      expect(r.res.statusCode).toBe(200);
      expect(started()).toEqual(on);
    });
  }
});

describe("ENT-07 intake grant admin routes", () => {
  const list = routeStack(webhookTemplateRouter, "get", "/intake-sources");
  const grant = routeStack(webhookTemplateRouter, "post", "/intake-sources/:source");
  const revoke = routeStack(webhookTemplateRouter, "post", "/intake-sources/:source/revoke");
  const admin = { tenantId: "tenant-1", userId: "admin-1", role: "ADMIN" };
  const ROW = { id: "company-1", tenantId: "tenant-1", updatedAt: NOW, config: { webhookSecret: COMPANY_SECRET } };

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TRIGGER_ORIGIN_GATE = "true";
    process.env.SOURCE_INTAKE_AUTH = "true";
    companyFindFirst.mockResolvedValue(ROW);
    companyUpdateMany.mockResolvedValue({ count: 1 });
    txActivityLogCreate.mockResolvedValue({});
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
  });

  it("ENT-07 b: grant, list and revoke answer with both flags off (grant ahead of activation)", async () => {
    delete process.env.SOURCE_INTAKE_AUTH;
    delete process.env.TRIGGER_ORIGIN_GATE;
    const g = await run(grant, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(g.nextErr).toBeUndefined();
    expect(g.res.statusCode).toBe(201);
    expect(g.res.body.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(companyUpdateMany).toHaveBeenCalledTimes(1);
    const written = companyUpdateMany.mock.calls[0][0].data.config;
    companyFindFirst.mockResolvedValue({ ...ROW, config: written });
    const l = await run(list, { params: {}, body: {}, query: { companyId: "company-1" }, auth: admin });
    expect(l.res.body.sources.find((s: any) => s.source === "github").active).toBe(true);
    expect(JSON.stringify(l.res.body)).not.toContain(g.res.body.secret);
    const r = await run(revoke, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(r.res.body).toEqual({ source: "github", revoked: true });
  });

  it("members below admin are refused with the flag off too", async () => {
    delete process.env.SOURCE_INTAKE_AUTH;
    const { res } = await run(grant, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: { ...admin, role: "MEMBER" } });
    expect(res.statusCode).toBe(403);
    expect(companyFindFirst).not.toHaveBeenCalled();
  });

  it("members below admin are refused", async () => {
    const { res } = await run(grant, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: { ...admin, role: "MEMBER" } });
    expect(res.statusCode).toBe(403);
    expect(companyFindFirst).not.toHaveBeenCalled();
  });

  it("grant returns the secret once, writes compare-and-set, audits without the secret", async () => {
    const { res, nextErr } = await run(grant, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(res.body.secret).toMatch(/^[a-f0-9]{64}$/);
    expect(companyFindFirst.mock.calls[0][0].where).toMatchObject({ id: "company-1", tenantId: "tenant-1", members: { some: { tenantId: "tenant-1", userId: "admin-1" } } });
    const write = companyUpdateMany.mock.calls[0][0];
    expect(write.where).toMatchObject({ id: "company-1", tenantId: "tenant-1", updatedAt: NOW });
    expect(write.data.config.webhookSecret).toBe(COMPANY_SECRET);
    expect(write.data.config.intakeSources.github.secret).toBe(res.body.secret);
    const audit = txActivityLogCreate.mock.calls[0][0].data;
    expect(audit).toMatchObject({ action: "webhook.intake_source.grant", details: { source: "github" } });
    expect(JSON.stringify(audit)).not.toContain(res.body.secret);
  });

  it("a concurrent change is 409, not a lost write", async () => {
    companyUpdateMany.mockResolvedValue({ count: 0 });
    const { nextErr } = await run(grant, { params: { source: "slack" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(nextErr?.statusCode ?? nextErr?.status).toBe(409);
    expect(txActivityLogCreate).not.toHaveBeenCalled();
  });

  it("unknown source and non-member company are 404", async () => {
    let r = await run(grant, { params: { source: "email" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(r.nextErr?.statusCode ?? r.nextErr?.status).toBe(404);
    companyFindFirst.mockResolvedValue(null);
    r = await run(grant, { params: { source: "github" }, body: { companyId: "other" }, query: {}, auth: admin });
    expect(r.nextErr?.statusCode ?? r.nextErr?.status).toBe(404);
  });

  it("list carries no secret; revoke drops it", async () => {
    const granted = withGrant(ROW.config, "github", "admin-1", NOW);
    companyFindFirst.mockResolvedValue({ ...ROW, config: granted.config });
    const listed = await run(list, { params: {}, body: {}, query: { companyId: "company-1" }, auth: admin });
    expect(JSON.stringify(listed.res.body)).not.toContain(granted.secret);
    expect(listed.res.body.sources.find((s: any) => s.source === "github").active).toBe(true);

    const r = await run(revoke, { params: { source: "github" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(r.res.body).toEqual({ source: "github", revoked: true });
    const written = companyUpdateMany.mock.calls[0][0].data.config;
    expect(JSON.stringify(written)).not.toContain(granted.secret);
    expect(written.intakeSources.github.revokedBy).toBe("admin-1");

    const again = await run(revoke, { params: { source: "slack" }, body: { companyId: "company-1" }, query: {}, auth: admin });
    expect(again.nextErr?.statusCode ?? again.nextErr?.status).toBe(404);
  });
});

describe("ENT-07 template install", () => {
  const install = routeStack(webhookTemplateRouter, "post", "/templates/:id/install");
  const auth = { tenantId: "tenant-1", userId: "admin-1", role: "ADMIN" };
  const T0 = new Date("2026-12-21T00:00:00Z");
  const T1 = new Date("2026-12-21T00:00:01Z");

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TRIGGER_ORIGIN_GATE = "true";
    process.env.SOURCE_INTAKE_AUTH = "true";
    pipelineFindFirst.mockResolvedValue({ id: "pipe-1", companyId: "company-1", config: {} });
    pipelineUpdate.mockResolvedValue({ count: 1 });
    activityLogCreate.mockResolvedValue({});
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
  });

  it("merges webhookSecret onto a fresh read: a revoke done meanwhile is not undone", async () => {
    const stale = { id: "company-1", tenantId: "tenant-1", slug: "acme", updatedAt: T0, config: github.config };
    const revokedConfig = { ...github.config, intakeSources: { github: { kind: "issue", grantedBy: "a", grantedAt: T0.toISOString(), revokedAt: T1.toISOString() } } };
    companyFindFirst
      .mockResolvedValueOnce(stale) // membership lookup
      .mockResolvedValueOnce({ config: github.config, updatedAt: T0 }) // fresh read, then lost the race
      .mockResolvedValueOnce({ config: revokedConfig, updatedAt: T1 }); // fresh read after the revoke
    companyUpdateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const { res, nextErr } = await run(install, { params: { id: "github-issue-created" }, body: { companyId: "company-1", pipelineId: "pipe-1" }, auth });
    expect(nextErr).toBeUndefined();
    expect(res.statusCode).toBe(201);
    expect(companyUpdate).not.toHaveBeenCalled();
    const final = companyUpdateMany.mock.calls[1][0];
    expect(final.where).toMatchObject({ id: "company-1", tenantId: "tenant-1", updatedAt: T1 });
    expect(final.data.config.intakeSources.github.secret).toBeUndefined();
    expect(final.data.config.intakeSources.github.revokedAt).toBe(T1.toISOString());
    expect(res.body.intakeSource).toEqual({ source: "github", header: "X-Webhook-Source", granted: false });
  });

  it("no hint for a non-intake template or an email-capable channel OTO-09 refuses anyway", async () => {
    const row = { id: "company-1", tenantId: "tenant-1", slug: "acme", updatedAt: T0, config: {} };
    companyFindFirst.mockResolvedValue(row);
    companyUpdateMany.mockResolvedValue({ count: 1 });
    for (const id of ["github-push", "intercom-conversation-started", "hubspot-ticket-created"]) {
      const { res } = await run(install, { params: { id }, body: { companyId: "company-1", pipelineId: "pipe-1" }, auth });
      expect(res.statusCode).toBe(201);
      expect(res.body).not.toHaveProperty("intakeSource");
    }
    const { res } = await run(install, { params: { id: "slack-message-posted" }, body: { companyId: "company-1", pipelineId: "pipe-1" }, auth });
    expect(res.body.intakeSource).toEqual({ source: "slack", header: "X-Webhook-Source", granted: false });
  });

  it("ENT-07 b, flags off: the same compare-and-set write (a grant made meanwhile survives) and the hint", async () => {
    delete process.env.SOURCE_INTAKE_AUTH;
    delete process.env.TRIGGER_ORIGIN_GATE;
    companyFindFirst
      .mockResolvedValueOnce({ id: "company-1", tenantId: "tenant-1", slug: "acme", updatedAt: T0, config: {} }) // membership lookup
      .mockResolvedValueOnce({ config: github.config, updatedAt: T1 }); // fresh read: a grant was written meanwhile
    companyUpdateMany.mockResolvedValue({ count: 1 });
    const { res } = await run(install, { params: { id: "github-issue-created" }, body: { companyId: "company-1", pipelineId: "pipe-1" }, auth });
    expect(res.statusCode).toBe(201);
    expect(companyUpdate).not.toHaveBeenCalled();
    const write = companyUpdateMany.mock.calls[0][0];
    expect(write.where).toMatchObject({ id: "company-1", tenantId: "tenant-1", updatedAt: T1 });
    expect(write.data.config.intakeSources.github.secret).toBe(github.secret);
    expect(write.data.config.webhookSecret).toBe(res.body.webhookSecret);
    // The hint reads the fresh row it merged onto: the grant written meanwhile counts.
    expect(res.body.intakeSource).toEqual({ source: "github", header: "X-Webhook-Source", granted: true });
  });
});
