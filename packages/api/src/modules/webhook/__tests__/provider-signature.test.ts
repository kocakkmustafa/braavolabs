/**
 * OTO-09 b / ENT-07 c (BRA-518, BRA-519) — provider-native signatures on POST /hooks, the admin
 * credential routes and the template install URL. Same harness as router-intake.test.ts. All
 * credentials here are generated or synthetic.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import crypto from "crypto";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const m = vi.hoisted(() => ({
  companyFindMany: vi.fn(), companyFindFirst: vi.fn(), txCompanyUpdateMany: vi.fn(), companyUpdateMany: vi.fn(),
  pipelineFindFirst: vi.fn(), pipelineUpdate: vi.fn(), pipelineFindMany: vi.fn(), runCreate: vi.fn(),
  activityLogCreate: vi.fn(), txActivityLogCreate: vi.fn(), redisSet: vi.fn(), redisEval: vi.fn(), store: new Map<string, string>(), runUpdateMany: vi.fn(),
  enqueueRun: vi.fn(), claimQuota: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    company: { findMany: m.companyFindMany, findFirst: m.companyFindFirst, updateMany: m.companyUpdateMany },
    pipeline: { findMany: m.pipelineFindMany, findFirst: m.pipelineFindFirst, update: m.pipelineUpdate },
    run: { create: m.runCreate, updateMany: m.runUpdateMany, findFirst: async () => null },
    activityLog: { create: m.activityLogCreate },
  },
  tenantTx: async (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: async () => [{}], // holdTenant
    company: { findFirst: m.companyFindFirst, updateMany: m.txCompanyUpdateMany },
    pipeline: { findFirst: m.pipelineFindFirst, updateMany: m.pipelineUpdate }, activityLog: { create: m.txActivityLogCreate },
  }),
}));
vi.mock("../../../lib/redis", () => ({
  redis: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1), set: m.redisSet, eval: m.redisEval, get: async (k: string) => m.store.get(k) ?? null },
}));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: m.enqueueRun }));
vi.mock("../../billing/metering", () => ({ claimQuota: m.claimQuota, releaseQuota: vi.fn() }));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
vi.mock("../../../config/env", () => ({ env: { APP_URL: "https://app.braavolabs.com" } }));

import { webhookRouter, webhookTemplateRouter } from "../router";
import { withGrant } from "../intake-source";
import { redis } from "../../../lib/redis";
import {
  NATIVE_WINDOW_MS, decideProvider, matchNative, parseProviderCredential, readNativeSignature, replayIdentity, signedTimeMs,
  withProviderCredential, withRevokedProviderCredential, type NativeSignature,
} from "../provider-signature";

type Handler = (req: any, res: any, next: any) => unknown;
function routeStack(router: Router, method: string, path: string): Handler[] {
  const layer = (router as any).stack.find((l: any) => l.route && l.route.path === path && l.route.methods[method]);
  if (!layer) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack.map((s: any) => s.handle);
}

/** Run the route's middleware chain (skipping body parsers) up to the handler. */
async function run(handlers: Handler[], req: any, skipFirst = 0) {
  const res = {
    statusCode: 200,
    body: undefined as any,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
  };
  let nextErr: any;
  for (const h of handlers.slice(skipFirst)) {
    let advanced = false;
    await h(req, res, (err?: any) => { advanced = !err; nextErr = err; });
    if (!advanced) break;
  }
  return { res, nextErr };
}

process.env.ENCRYPTION_KEY = "synthetic-test-value-".padEnd(40, "0");

const COMPANY_SECRET = "company-wide-secret";
const STRIPE_SECRET = "whsec_" + "a".repeat(32);
const SHOPIFY_SECRET = "shpss_" + "b".repeat(32);
const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const SENDGRID_KEY = ec.publicKey.export({ format: "der", type: "spki" }).toString("base64");
const AT = new Date("2026-12-22T00:00:00Z");

const base = { id: "company-1", tenantId: "tenant-1", slug: "acme", status: "ACTIVE", updatedAt: AT };
const granted = withGrant({ webhookSecret: COMPANY_SECRET }, "github", "admin-1", AT);
function configured(ids = base, config: unknown = granted.config) {
  let c: any = { ...ids, config };
  c = { ...c, config: withProviderCredential(c, "stripe", STRIPE_SECRET, "admin-1", AT) };
  c = { ...c, config: withProviderCredential(c, "shopify", SHOPIFY_SECRET, "admin-1", AT) };
  return { ...c, config: withProviderCredential(c, "sendgrid", SENDGRID_KEY, "admin-1", AT) };
}
const COMPANY = configured();

const mac = (secret: string, data: string | Buffer) => crypto.createHmac("sha256", secret).update(data);
const iso = (agoMs = 0) => new Date(Date.now() - agoMs).toISOString();
const buf = (v: unknown) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v));

type Req = { params: { companySlug: string; event: string }; body: Buffer; headers: Record<string, string> };
function github(event: string, payload: unknown, secret = COMPANY_SECRET): Req {
  const body = buf(payload);
  return {
    params: { companySlug: "acme", event }, body,
    headers: { "x-hub-signature-256": `sha256=${mac(secret, body).digest("hex")}`, "x-github-event": event },
  };
}
function shopify(topic: string, payload: unknown, secret = SHOPIFY_SECRET): Req {
  const body = buf(payload);
  return {
    params: { companySlug: "acme", event: topic.replace("/", "_") }, body,
    headers: { "x-shopify-hmac-sha256": mac(secret, body).digest("base64"), "x-shopify-topic": topic },
  };
}
function stripe(type: string, o: { secret?: string; ageS?: number } = {}): Req {
  const body = buf({ id: "evt_1", type });
  const t = Math.floor(Date.now() / 1000) - (o.ageS ?? 0);
  const v1 = mac(o.secret ?? STRIPE_SECRET, `${t}.${body}`).digest("hex");
  return { params: { companySlug: "acme", event: type }, body, headers: { "stripe-signature": `t=${t},v1=${v1},v0=${"0".repeat(64)}` } };
}
function sendgrid(event: string, key = ec.privateKey, ageS = 0): Req {
  const body = buf([{ event, email: "a@example.test", sg_event_id: "x" }]);
  const t = String(Math.floor(Date.now() / 1000) - ageS);
  return {
    params: { companySlug: "acme", event }, body,
    headers: {
      "x-twilio-email-event-webhook-signature": crypto.sign("sha256", Buffer.concat([Buffer.from(t), body]), key).toString("base64"),
      "x-twilio-email-event-webhook-timestamp": t,
    },
  };
}

const PUSH = { id: "p-push", config: { webhookEvents: ["push", "pull_request"] } };
const ISSUE = { id: "p-issue", config: { webhookTemplate: { templateId: "github-issue-created", provider: "GitHub", eventType: "issues" } } };
const STRIPE = { id: "p-stripe", config: { webhookTemplate: { templateId: "stripe-invoice-paid", provider: "Stripe", eventType: "invoice.paid" } } };
const SHOPIFY = { id: "p-shopify", config: { webhookTemplate: { templateId: "shopify-order-created", provider: "Shopify", eventType: "orders/create" } } };
const SENDGRID = { id: "p-sendgrid", config: { webhookTemplate: { templateId: "sendgrid-email-bounced", provider: "SendGrid", eventType: "bounce" } } };
const RELAY = { id: "p-relay", config: { webhookEvents: ["invoice.paid", "orders_create", "bounce"] } };

const pushed = () => ({ ref: "refs/heads/main", before: "a", after: "b", repository: { full_name: "acme/app", pushed_at: Math.floor(Date.now() / 1000) } });
const started = (res: any) => res.body.triggeredRuns;
const rows = (action: string) => m.activityLogCreate.mock.calls.map((c) => c[0].data).filter((d) => d.action === action);

describe("OTO-09 b · provider-native signatures on POST /hooks", () => {
  const hook = routeStack(webhookRouter, "post", "/:companySlug/:event");
  const send = (r: Req) => run(hook, r, 2);

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TRIGGER_ORIGIN_GATE = "true";
    // A small in-memory Redis: SET NX and the marker's compare-and-swap (real one: replay-marker.db.test.ts)
    m.store.clear();
    m.redisSet.mockImplementation(async (k: string, v: string) => (m.store.has(k) ? null : (m.store.set(k, v), "OK")));
    m.redisEval.mockImplementation(async (_s: string, _n: number, k: string, token: string, next: string) => {
      if (!m.store.get(k)?.endsWith(token)) return 0;
      if (next) m.store.set(k, `${next}:${token}`); else m.store.delete(k);
      return 1;
    });
    m.runUpdateMany.mockResolvedValue({ count: 1 });
    m.companyFindMany.mockResolvedValue([COMPANY]);
    m.pipelineFindMany.mockResolvedValue([PUSH, ISSUE, STRIPE, SHOPIFY, SENDGRID, RELAY]);
    m.activityLogCreate.mockResolvedValue({});
    m.runCreate.mockImplementation(async (a: any) => ({ id: `run-${a.data.pipelineId}` }));
    m.claimQuota.mockResolvedValue({ claimed: true, value: 1, limit: 100 });
    m.enqueueRun.mockResolvedValue(undefined);
  });
  afterEach(() => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    delete process.env.SOURCE_INTAKE_AUTH;
  });

  it.each([
    ["github", () => github("push", pushed())],
    ["stripe", () => stripe("invoice.paid")],
    ["shopify", () => shopify("orders/create", { id: 1, updated_at: iso() })],
    ["sendgrid", () => sendgrid("bounce")],
  ])("gate off: a valid %s signature is ignored, as before this item", async (_p, make) => {
    delete process.env.TRIGGER_ORIGIN_GATE;
    const { res } = await send(make());
    expect(res.statusCode).toBe(401);
    expect(res.body.error).toBe("Missing X-Webhook-Signature header");
    expect(m.companyFindMany).not.toHaveBeenCalled();
  });

  it("starts only the matching pipelines and records which provider signed", async () => {
    expect(started((await send(github("push", pushed()))).res)).toEqual(["run-p-push"]);
    expect(rows("webhook.push")[0].details).toMatchObject({ providerSignature: "github" });
    expect(rows("webhook.origin_gate")[0].details.origin).toMatchObject({ provider: "github", scheme: "hmac-sha256", emailAuthenticated: false });
    // The relay pipeline declares the event but does not name the provider: not started by its credential.
    expect(started((await send(stripe("invoice.paid"))).res)).toEqual(["run-p-stripe"]);
    expect(rows("webhook.origin_gate")[1].details.refused).toContainEqual({ pipelineId: "p-relay", reason: "provider_not_for_pipeline" });
    expect(started((await send(shopify("orders/create", { id: 1, updated_at: iso() }))).res)).toEqual(["run-p-shopify"]);
  });

  it("a verified SendGrid delivery still starts no email pipeline", async () => {
    const { res } = await send(sendgrid("bounce"));
    expect(res.statusCode).toBe(200);
    expect(started(res)).toEqual([]);
    const audit = rows("webhook.origin_gate")[0].details;
    expect(audit.origin).toMatchObject({ provider: "sendgrid", scheme: "ecdsa-p256-sha256", emailAuthenticated: false });
    expect(audit.refused).toContainEqual({ pipelineId: "p-sendgrid", reason: "email_origin_unverified" });
  });

  it("wrong secret, changed body, wrong key and old signatures are 401 and start nothing", async () => {
    const changed = (r: Req) => ({ ...r, body: Buffer.concat([r.body, Buffer.from(" ")]) });
    const other = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
    const dated = () => ({ updated_at: iso() });
    const bad = [
      github("push", pushed(), "wrong"), changed(github("push", pushed())),
      stripe("invoice.paid", { secret: "whsec_wrong" }), changed(stripe("invoice.paid")),
      stripe("invoice.paid", { ageS: 301 }), stripe("invoice.paid", { ageS: -400 }),
      shopify("orders/create", dated(), "wrong"), changed(shopify("orders/create", dated())),
      sendgrid("bounce", other), changed(sendgrid("bounce")), sendgrid("bounce", ec.privateKey, 301),
    ];
    for (const r of bad) expect((await send(r)).res.statusCode).toBe(401);
    expect(m.redisSet).not.toHaveBeenCalled();
    expect(m.runCreate).not.toHaveBeenCalled();
  });

  it("an unconfigured provider and a revoked credential answer like a wrong signature", async () => {
    m.companyFindMany.mockResolvedValue([{ ...base, config: {} }]);
    const none = await send(stripe("invoice.paid"));
    m.companyFindMany.mockResolvedValue([{ ...COMPANY, config: withRevokedProviderCredential(COMPANY.config, "stripe", "a", AT) }]);
    const revoked = await send(stripe("invoice.paid"));
    m.companyFindMany.mockResolvedValue([COMPANY]);
    const wrong = await send(stripe("invoice.paid", { secret: "whsec_wrong" }));
    for (const r of [none, revoked]) expect([r.res.statusCode, r.res.body]).toEqual([wrong.res.statusCode, wrong.res.body]);
    expect(wrong.res.statusCode).toBe(401);
  });

  it("two provider headers, a malformed header, or X-Webhook-Source next to one are refused", async () => {
    const g = github("push", pushed());
    for (const headers of [
      { ...g.headers, ...stripe("push").headers },
      { ...g.headers, "x-hub-signature-256": g.headers["x-hub-signature-256"].slice(7) },
      { ...g.headers, "x-webhook-source": "github" },
    ]) expect((await send({ ...g, headers })).res.statusCode).toBe(401);
    expect(m.companyFindMany).not.toHaveBeenCalled();
  });

  it("our own signature decides when both are present: a valid native header does not rescue it", async () => {
    const g = github("push", pushed());
    const own = { "x-webhook-signature": "0".repeat(64), "x-webhook-timestamp": String(Date.now()) };
    expect((await send({ ...g, headers: { ...g.headers, ...own } })).res.statusCode).toBe(401);
  });

  it("a delivery signed with our scheme cannot be re-sent as GitHub's: its signed bytes are no JSON object", async () => {
    for (const payload of ["{}", "", "5"]) {
      const body = Buffer.from(`${Date.now()}.${payload}`);
      const headers = { "x-hub-signature-256": `sha256=${mac(COMPANY_SECRET, body).digest("hex")}`, "x-github-event": "push" };
      expect((await send({ params: { companySlug: "acme", event: "push" }, body, headers })).res.statusCode).toBe(400);
    }
    expect(m.runCreate).not.toHaveBeenCalled();
  });

  it("ping and events of another type are acknowledged and start nothing", async () => {
    const ping = github("ping", { zen: "x", ref: "x", repository: { updated_at: iso() } });
    const refund = stripe("charge.refunded");
    for (const r of [
      { ...ping, params: { companySlug: "acme", event: "push" } },
      { ...refund, params: { companySlug: "acme", event: "invoice.paid" } },
    ]) {
      const { res } = await send(r);
      expect([res.statusCode, res.body.ignored, started(res)]).toEqual([200, "event_mismatch", []]);
    }
    expect(m.redisSet).not.toHaveBeenCalled();
    expect(m.activityLogCreate).not.toHaveBeenCalled();
  });

  it("GitHub and Shopify deliveries need a recent time inside the signed body", async () => {
    const stale = NATIVE_WINDOW_MS + 60_000;
    const bad = [
      github("push", { ref: "x", before: "a", after: "b" }),
      github("push", { ref: "x", before: "a", after: "b", repository: { pushed_at: Math.floor((Date.now() - stale) / 1000) } }),
      // A commit date is chosen by whoever pushes: it neither dates nor refreshes a delivery.
      github("push", { ref: "x", before: "a", after: "b", head_commit: { timestamp: iso() }, repository: { updated_at: iso(stale) } }),
      github("push", { ref: "x", before: "a", after: "b", repository: { updated_at: iso(-10 * 60_000) } }),
      shopify("orders/create", { id: 1 }),
      shopify("orders/create", { id: 1, updated_at: iso(stale) }),
    ];
    for (const r of bad) expect((await send(r)).res.statusCode).toBe(401);
    expect(m.redisSet).not.toHaveBeenCalled();
    expect((await send(github("push", { ref: "x", before: "a", after: "b", repository: { updated_at: iso(NATIVE_WINDOW_MS - 60_000) } }))).res.statusCode).toBe(200);
  });

  const phase = () => [...m.store.values()].map((v) => v.split(":")[0]);

  it("replay: the marker is lasting before a run is created, a redelivery is a duplicate, Redis down is 503", async () => {
    const r = github("push", pushed());
    m.runCreate.mockImplementationOnce(async () => { expect(phase()).toEqual(["starting"]); return { id: "run-1" }; });
    await send(r);
    expect(phase()).toEqual(["done"]);
    expect(m.redisEval.mock.calls[0][5] * 1000).toBeGreaterThan(NATIVE_WINDOW_MS + 5 * 60_000);
    const again = await send({ ...r, headers: { ...r.headers, "x-github-delivery": "other" } });
    expect(again.res.body).toMatchObject({ duplicate: true, triggeredRuns: [] });
    m.redisSet.mockRejectedValue(new Error("down"));
    expect((await send(r)).res.statusCode).toBe(503);
    expect(m.runCreate).toHaveBeenCalledTimes(1);
  });

  it("a copy that arrives while the first is handled is 503, not a duplicate, and starts nothing", async () => {
    const r = github("push", pushed());
    let second: any;
    m.enqueueRun.mockImplementationOnce(async () => { second = await send(r); throw new Error("queue"); });
    expect((await send(r)).res.statusCode).toBe(503);
    expect(second.res.statusCode).toBe(503);
    expect(m.runCreate).toHaveBeenCalledTimes(1);
    expect(started((await send(r)).res)).toEqual(["run-p-push"]);
  });

  it("nothing started: an error, a failed enqueue (503), quota and refusal (200) can all be sent again", async () => {
    const r = github("push", pushed());
    m.pipelineFindMany.mockRejectedValueOnce(new Error("db"));
    expect((await send(r)).nextErr).toBeInstanceOf(Error);
    expect(phase()).toEqual([]);
    m.enqueueRun.mockRejectedValueOnce(new Error("queue"));
    expect((await send(r)).res.statusCode).toBe(503);
    expect(phase()).toEqual([]);
    m.claimQuota.mockResolvedValueOnce({ claimed: false, value: 100, limit: 100 });
    expect((await send(r)).res.statusCode).toBe(200);
    expect(phase()).toEqual([]);
    m.pipelineFindMany.mockResolvedValueOnce([ISSUE]);
    const refused = await send(r);
    expect([refused.res.statusCode, started(refused.res), phase()]).toEqual([200, [], []]);
    expect(started((await send(r)).res)).toEqual(["run-p-push"]);
  });

  it("the marker stays when a worker took the run although enqueue failed, or when one of two runs started", async () => {
    m.enqueueRun.mockRejectedValueOnce(new Error("queue"));
    m.runUpdateMany.mockResolvedValueOnce({ count: 0 });
    expect((await send(github("push", pushed()))).res.statusCode).toBe(200);
    expect(phase()).toEqual(["done"]);
    m.store.clear();
    m.pipelineFindMany.mockResolvedValue([PUSH, { ...PUSH, id: "p-push-2" }]);
    m.enqueueRun.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("queue"));
    const { res } = await send(github("push", pushed()));
    expect([res.statusCode, started(res), phase()]).toEqual([200, ["run-p-push"], ["done"]]);
  });

  it("OTO-09 c: a failed insert (no row, or the database does not answer at all) is 503 and can be sent again", async () => {
    const r = github("push", pushed());
    // First copy: the insert and the closed row that would keep a late insert out. Second copy: the insert.
    for (let i = 0; i < 3; i++) m.runCreate.mockRejectedValueOnce(new Error("db"));
    m.runUpdateMany.mockResolvedValueOnce({ count: 0 }).mockRejectedValueOnce(new Error("db"));
    for (let i = 0; i < 2; i++) {
      expect((await send(r)).res.statusCode).toBe(503);
      expect(phase()).toEqual([]);
    }
    expect(started((await send(r)).res)).toEqual(["run-p-push"]);
  });

  it("no run is created when the lasting marker cannot be written or was lost", async () => {
    m.redisEval.mockRejectedValueOnce(new Error("down"));
    expect((await send(github("push", pushed()))).res.statusCode).toBe(503);
    m.claimQuota.mockImplementationOnce(async () => { m.store.clear(); return { claimed: true, value: 1, limit: 100 }; });
    expect((await send(github("push", pushed()))).res.statusCode).toBe(503);
    expect(m.runCreate).not.toHaveBeenCalled();
  });

  it("a rate count that Redis answers late still gets its expiry", async () => {
    vi.useFakeTimers();
    try {
      let answer!: (n: number) => void;
      vi.mocked(redis.incr).mockReturnValueOnce(new Promise<number>((res) => { answer = res; }) as any);
      vi.mocked(redis.expire).mockClear();
      const pending = send(github("push", pushed()));
      await vi.advanceTimersByTimeAsync(2_100);
      expect((await pending).res.statusCode).toBe(200);
      expect(redis.expire).not.toHaveBeenCalled();
      answer(1);
      await vi.advanceTimersByTimeAsync(0);
      expect(redis.expire).toHaveBeenCalledWith("rl:webhook:slug:acme", 60);
    } finally { vi.useRealTimers(); }
  });

  it("a Redis that never answers is 503, not a hanging request", async () => {
    vi.useFakeTimers();
    try {
      m.redisSet.mockReturnValue(new Promise(() => {}));
      const pending = send(github("push", pushed()));
      await vi.advanceTimersByTimeAsync(2_100);
      expect((await pending).res.statusCode).toBe(503);
    } finally { vi.useRealTimers(); }
  });

  it("a captured GitHub body cannot be sent again as another event", async () => {
    m.pipelineFindMany.mockResolvedValue([{ id: "p", config: { webhookEvents: ["issues", "push", "pull_request"] } }]);
    const at = { updated_at: iso() };
    for (const [event, body] of [
      ["issues", pushed()], ["issues", { issue: at, comment: at }], ["pull_request", { pull_request: at, review: {} }],
      ["push", { ref: "main", workflow: "x", inputs: {}, repository: at }],
    ] as const) expect((await send(github(event, body))).res.body.ignored).toBe("event_mismatch");
    expect(m.runCreate).not.toHaveBeenCalled();
    expect(started((await send(github("issues", { issue: at }))).res)).toEqual(["run-p"]);
  });

  it("Stripe: each hook URL can have its own endpoint secret", async () => {
    const other = "whsec_" + "c".repeat(32);
    const c = { ...COMPANY, config: withProviderCredential(COMPANY, "stripe:charge.refunded", other, "admin-1", AT) };
    m.companyFindMany.mockResolvedValue([c]);
    m.pipelineFindMany.mockResolvedValue([STRIPE, { id: "p-refund", config: { webhookTemplate: { templateId: "stripe-refund-issued", provider: "Stripe", eventType: "charge.refunded" } } }]);
    expect(started((await send(stripe("charge.refunded", { secret: other }))).res)).toEqual(["run-p-refund"]);
    m.store.clear(); // the synthetic deliveries share one event id
    expect(started((await send(stripe("invoice.paid"))).res)).toEqual(["run-p-stripe"]);
    expect((await send(stripe("invoice.paid", { secret: other }))).res.statusCode).toBe(401);
  });

  it("ENT-07: the github grant starts only the issue pipeline; the company secret does not once the flag is on", async () => {
    process.env.SOURCE_INTAKE_AUTH = "true";
    const issue = { action: "opened", issue: { number: 1, updated_at: iso() } };
    expect(started((await send(github("issues", issue, granted.secret))).res)).toEqual(["run-p-issue"]);
    expect(rows("webhook.origin_gate")[0].details.intakeSource).toBe("github");
    expect(started((await send(github("issues", issue))).res)).toEqual([]);
    expect(started((await send(github("push", pushed(), granted.secret))).res)).toEqual([]);
    expect(started((await send(github("push", pushed()))).res)).toEqual(["run-p-push"]);
    m.activityLogCreate.mockClear();
    await send(stripe("invoice.paid"));
    expect(rows("webhook.origin_gate")[0].details.intakeSource).toBe("provider_credential");
  });

  it("same slug in two tenants: the one whose credential verifies is chosen; when both verify, none is", async () => {
    const other = configured({ ...base, id: "company-2", tenantId: "tenant-2" }, { webhookSecret: "other-secret" });
    m.companyFindMany.mockResolvedValue([other, COMPANY]);
    await send(github("push", pushed()));
    expect(m.runCreate.mock.calls[0][0].data).toMatchObject({ tenantId: "tenant-1", workspaceId: "company-1" });
    expect((await send(sendgrid("bounce"))).res.statusCode).toBe(401); // both registered the same public key
  });
});

describe("OTO-09 b · provider-signature units", () => {
  it("a sealed credential copied to another company or tenant does not open", () => {
    const r = stripe("invoice.paid");
    const sig = readNativeSignature(r.headers) as NativeSignature;
    expect(matchNative(sig, [COMPANY], r.body, "push")?.company.id).toBe("company-1");
    expect(matchNative(sig, [{ ...COMPANY, id: "company-9" }], r.body, "push")).toBeNull();
    expect(matchNative(sig, [{ ...COMPANY, tenantId: "tenant-9" }], r.body, "push")).toBeNull();
    expect(JSON.stringify(COMPANY.config)).not.toContain(STRIPE_SECRET);
  });

  it("Stripe: any of several v1 signatures may match (secret roll), v0 alone never does", () => {
    const r = stripe("invoice.paid");
    const [t, v1] = r.headers["stripe-signature"].split(",");
    const rolled = readNativeSignature({ "stripe-signature": `${t},v1=${"1".repeat(64)},${v1}` }) as NativeSignature;
    expect(matchNative(rolled, [COMPANY], r.body, "push")).not.toBeNull();
    expect(readNativeSignature({ "stripe-signature": `${t},${v1.replace("v1", "v0")}` })).toBe("invalid");
    expect(readNativeSignature({ "stripe-signature": `${t},t=1700000000,${v1}` })).toBe("invalid");
  });

  it("replay identity: Stripe by event id, Shopify per event, GitHub by body whatever the event", () => {
    const id = { id: "evt_1" };
    expect(replayIdentity("stripe", "a", id, buf("x"))).toBe(replayIdentity("stripe", "a", id, buf("y")));
    expect(replayIdentity("shopify", "orders_create", {}, buf("x"))).not.toBe(replayIdentity("shopify", "orders_updated", {}, buf("x")));
    expect(replayIdentity("github", "push", {}, buf("x"))).toBe(replayIdentity("github", "issues", {}, buf("x")));
  });

  it("the signed time is the newest server-written field", () => {
    const g = readNativeSignature(github("push", {}).headers) as NativeSignature;
    const now = Date.parse("2026-12-22T10:00:00Z");
    const body = { repository: { updated_at: "2026-12-01T00:00:00Z" }, pull_request: { updated_at: "2026-12-22T09:00:00Z" } };
    expect(signedTimeMs(g, body, now)).toBe(Date.parse("2026-12-22T09:00:00Z"));
    expect(signedTimeMs(g, [], now)).toBeNull();
  });

  it("decideProvider needs exactly that provider named", () => {
    expect(decideProvider(STRIPE.config, "stripe")).toBe(true);
    expect(decideProvider({ webhookSource: " Stripe " }, "stripe")).toBe(true);
    expect(decideProvider({ ...STRIPE.config, webhookSource: "slack" }, "stripe")).toBe(false);
    expect(decideProvider({ webhookTemplate: { templateId: "shopify-order-created", provider: "Stripe" } }, "stripe")).toBe(false);
    for (const c of [RELAY.config, {}, null]) expect(decideProvider(c, "stripe")).toBe(false);
  });

  it("credential shapes", () => {
    expect(parseProviderCredential("stripe", ` ${STRIPE_SECRET} `)).toBe(STRIPE_SECRET);
    expect(parseProviderCredential("stripe", "not-an-endpoint-secret-".padEnd(40, "a"))).toBeUndefined();
    expect(parseProviderCredential("shopify", "short")).toBeUndefined();
    expect(parseProviderCredential("sendgrid", SENDGRID_KEY)).toBe(SENDGRID_KEY);
    const p384 = crypto.generateKeyPairSync("ec", { namedCurve: "secp384r1" }).publicKey.export({ format: "der", type: "spki" }).toString("base64");
    for (const bad of [p384, "A".repeat(124), 5, undefined]) expect(parseProviderCredential("sendgrid", bad)).toBeUndefined();
  });
});

describe("OTO-09 b · admin routes and template install", () => {
  const auth = { tenantId: "tenant-1", userId: "admin-1", role: "ADMIN" };
  const set = routeStack(webhookTemplateRouter, "post", "/provider-signatures/:provider");
  const revoke = routeStack(webhookTemplateRouter, "post", "/provider-signatures/:provider/revoke");
  const list = routeStack(webhookTemplateRouter, "get", "/provider-signatures");
  const install = routeStack(webhookTemplateRouter, "post", "/templates/:id/install");
  const call = (h: Handler[], req: any) => run(h, { params: {}, query: {}, body: {}, auth, ...req });

  beforeEach(() => {
    vi.clearAllMocks();
    m.companyFindFirst.mockResolvedValue({ ...base, config: { webhookSecret: COMPANY_SECRET } });
    m.txCompanyUpdateMany.mockResolvedValue({ count: 1 });
    m.txActivityLogCreate.mockResolvedValue({});
  });

  it("stores the credential sealed, never returns or audits it", async () => {
    const { res } = await call(set, { params: { provider: "stripe" }, body: { companyId: "company-1", credential: STRIPE_SECRET } });
    expect(res.statusCode).toBe(201);
    const write = m.txCompanyUpdateMany.mock.calls[0][0];
    expect(write.where).toMatchObject({ id: "company-1", tenantId: "tenant-1", updatedAt: AT, config: { equals: { webhookSecret: COMPANY_SECRET } } });
    expect(write.data.config.webhookSecret).toBe(COMPANY_SECRET);
    expect(write.data.updatedAt.getTime()).toBeGreaterThan(AT.getTime());
    expect(m.txActivityLogCreate.mock.calls[0][0].data).toMatchObject({ action: "webhook.provider_signature.set", details: { source: "stripe" } });
    expect(JSON.stringify([res.body, write, m.txActivityLogCreate.mock.calls])).not.toContain(STRIPE_SECRET);
  });

  it("refuses non-admins, unknown providers (github included), bad shapes and a lost compare-and-set", async () => {
    const body = { companyId: "company-1", credential: STRIPE_SECRET };
    expect((await call(set, { params: { provider: "stripe" }, body, auth: { ...auth, role: "MEMBER" } })).res.statusCode).toBe(403);
    expect((await call(set, { params: { provider: "github" }, body })).nextErr?.statusCode).toBe(404);
    expect((await call(set, { params: { provider: "stripe" }, body: { ...body, credential: "nope" } })).nextErr?.statusCode).toBe(400);
    expect(m.txCompanyUpdateMany).not.toHaveBeenCalled();
    m.txCompanyUpdateMany.mockResolvedValue({ count: 0 });
    expect((await call(set, { params: { provider: "stripe" }, body })).nextErr?.statusCode).toBe(409);
    expect(m.txActivityLogCreate).not.toHaveBeenCalled();
  });

  it("a Stripe credential per event is stored beside the others; event is refused elsewhere", async () => {
    m.companyFindFirst.mockResolvedValue(COMPANY);
    const params = { provider: "stripe" };
    const body = { companyId: "company-1", credential: STRIPE_SECRET, event: "invoice.paid" };
    expect((await call(set, { params, body })).res.statusCode).toBe(201);
    const config = m.txCompanyUpdateMany.mock.calls[0][0].data.config;
    expect(Object.keys(config.providerSignatures).sort()).toEqual(["sendgrid", "shopify", "stripe", "stripe:invoice.paid"]);
    m.companyFindFirst.mockResolvedValue({ ...COMPANY, config });
    const listed = (await call(list, { query: { companyId: "company-1" } })).res.body.providers;
    expect(listed.at(-1)).toMatchObject({ provider: "stripe", event: "invoice.paid", active: true });
    await call(revoke, { params, body: { companyId: "company-1", event: "invoice.paid" } });
    const after = m.txCompanyUpdateMany.mock.calls[1][0].data.config.providerSignatures;
    expect([after.stripe.sealed !== undefined, after["stripe:invoice.paid"].sealed]).toEqual([true, undefined]);
    expect((await call(set, { params: { provider: "shopify" }, body: { ...body, credential: SHOPIFY_SECRET } })).nextErr?.statusCode).toBe(400);
    const full = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`stripe:e${i}`, {}]));
    m.companyFindFirst.mockResolvedValue({ ...base, config: { providerSignatures: full } });
    expect((await call(set, { params, body })).nextErr?.statusCode).toBe(409);
    m.companyFindFirst.mockResolvedValue({ ...base, config: { providerSignatures: { ...full, "stripe:e7": { revokedAt: "x" } } } });
    expect((await call(set, { params, body })).res.statusCode).toBe(201);
  });

  it("lists without credentials and revokes by dropping the sealed value", async () => {
    m.companyFindFirst.mockResolvedValue(COMPANY);
    const listed = (await call(list, { query: { companyId: "company-1" } })).res.body;
    expect(listed.providers.map((p: any) => [p.provider, p.active])).toEqual([
      ["stripe", true], ["shopify", true], ["sendgrid", true],
      ...["slack", "twilio", "jira", "hubspot", "intercom", "typeform", "calendly", "mailchimp"].map((p) => [p, false]),
    ]);
    expect(JSON.stringify(listed)).not.toContain("v4:");
    await call(revoke, { params: { provider: "stripe" }, body: { companyId: "company-1" } });
    const entry = m.txCompanyUpdateMany.mock.calls[0][0].data.config.providerSignatures.stripe;
    expect(entry).not.toHaveProperty("sealed");
    expect(entry.revokedBy).toBe("admin-1");
    m.companyFindFirst.mockResolvedValue({ ...base, config: {} });
    expect((await call(revoke, { params: { provider: "stripe" }, body: { companyId: "company-1" } })).nextErr?.statusCode).toBe(404);
  });

  it.each([
    ["shopify-order-created", "orders_create", { provider: "shopify", accepted: false, credentialStored: false }],
    ["jira-issue-created", "jira_issue_created", { provider: "jira", header: "X-Hub-Signature", accepted: false, credentialStored: false }],
    ["hubspot-deal-stage-changed", "deal.propertychange", { provider: "hubspot", accepted: false, credentialStored: false }],
    ["github-push", "push", { provider: "github", accepted: false }],
  ])("install of %s returns a URL the route accepts", async (id, event, hint) => {
    m.pipelineFindFirst.mockResolvedValue({ id: "pipe-1", config: {} });
    m.pipelineUpdate.mockResolvedValue({ count: 1 });
    m.txCompanyUpdateMany.mockResolvedValue({ count: 1 });
    m.activityLogCreate.mockResolvedValue({});
    const { res } = await call(install, { params: { id }, body: { companyId: "company-1", pipelineId: "pipe-1" } });
    expect(res.statusCode).toBe(201);
    expect(res.body.webhookUrl).toBe(`https://app.braavolabs.com/hooks/acme/${event}`);
    expect(res.body.providerSignature).toMatchObject(hint);
  });
});
