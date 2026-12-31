/**
 * ENT-07 w / OTO-09 w (BRA-518, BRA-519) — the whole path with every switch ON: HTTP request, the real
 * routes, real Postgres (runtime role in CI's second pass) and real Redis, up to the run that is queued.
 * Providers and mail senders are synthetic: they sign here with values made in this file; DNS is a map.
 * Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto, { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import type { Redis } from "ioredis";
import { bindEnvToTestDb, changeSchema, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

type Fault = "marker_reply" | "insert_reply" | "insert_late" | "close_reply";
const h = vi.hoisted(() => ({
  enqueueRun: vi.fn(), faults: [] as Fault[], late: [] as Array<() => Promise<unknown>>, afterCompanyRead: undefined as (() => Promise<unknown>) | undefined,
  txt: new Map<string, string | Error>(), auth: { tenantId: "", userId: "", role: "OWNER" },
}));

// The real client. A fault loses a reply, or holds the insert back until the test lets it arrive.
vi.mock("../../../lib/db", async (original) => {
  const real = await original<typeof import("../../../lib/db")>();
  const take = (f: Fault) => h.faults[0] === f && h.faults.shift() !== undefined;
  const run = new Proxy(real.prisma.run, {
    get: (t, p) => {
      if (p === "create") {
        return async (args: never) => {
          if (take("insert_late")) { h.late.push(() => Promise.resolve(t.create(args))); throw new Error("no answer"); }
          const row = await t.create(args);
          if (take("insert_reply")) throw new Error("reply lost");
          return row;
        };
      }
      if (p === "updateMany") return async (args: never) => { if (take("close_reply")) throw new Error("no answer"); return t.updateMany(args); };
      return Reflect.get(t, p);
    },
  });
  const company = new Proxy(real.prisma.company, {
    get: (t, p) => (p !== "findFirst" ? Reflect.get(t, p) : async (args: never) => {
      const row = await t.findFirst(args);
      const then = h.afterCompanyRead;
      h.afterCompanyRead = undefined;
      await then?.();
      return row;
    }),
  });
  return { ...real, prisma: new Proxy(real.prisma, { get: (t, p) => (p === "run" ? run : p === "company" ? company : Reflect.get(t, p)) }) };
});
vi.mock("../../../lib/redis", async () => {
  const { Redis: Client } = await import("ioredis");
  // The reply to a SET is lost: the client sends the command again and gets that second answer.
  return { redis: new Proxy(new Client(process.env.TEST_REDIS_URL!), {
    get: (t, p) => {
      const v = Reflect.get(t, p);
      if (typeof v !== "function") return v;
      if (p !== "set") return v.bind(t);
      return async (...args: unknown[]) => {
        const lost = h.faults[0] === "marker_reply" && h.faults.shift() !== undefined;
        if (lost) await v.apply(t, args);
        return v.apply(t, args);
      };
    },
  }) };
});
vi.mock("../../pipeline/runner", () => ({ enqueueRun: h.enqueueRun }));
vi.mock("../../../middleware/auth", async () => {
  const { runWithTenant } = await import("../../../lib/tenant-context");
  return { authMiddleware: (req: any, _res: unknown, next: () => void) => { req.auth = { ...h.auth }; runWithTenant(h.auth.tenantId, async () => next()); } };
});
vi.mock("dns/promises", () => ({
  Resolver: class {
    async resolveTxt(name: string) {
      const v = h.txt.get(name);
      if (v instanceof Error) throw v;
      if (v === undefined) throw Object.assign(new Error("none"), { code: "ENOTFOUND" });
      return [v.match(/.{1,200}/g)!];
    }
  },
}));

const SWITCHES = ["TRIGGER_ORIGIN_GATE", "SOURCE_INTAKE_AUTH", "WEBHOOK_CREDENTIAL_STORE", "WEBHOOK_SENDER_GRANTS", "EMAIL_TRIGGER"];
const made = () => randomUUID().replaceAll("-", "");
const d = hasTestDb && process.env.TEST_REDIS_URL ? describe : describe.skip;

d("webhook intake with every switch on", () => {
  let owner: PrismaClient;
  let redis: Redis;
  let server: Server;
  let base = "";
  let appUrl = "";
  let a: Seed;
  let slug = "";
  const companySecret = made();

  beforeAll(async () => {
    bindEnvToTestDb();
    owner = makeClient();
    ({ redis } = await import("../../../lib/redis"));
    await redis.ping(); // connected: the route gives a Redis call 2 seconds, the first one included
    ({ env: { APP_URL: appUrl } } = await import("../../../config/env"));
    const { webhookRouter, webhookTemplateRouter } = await import("../router");
    const { companyRouter } = await import("../../company/router");
    const { errorHandler } = await import("../../../middleware/error");
    const { default: express } = await import("express");
    const app = express();
    app.use("/hooks", webhookRouter);
    app.use(express.json());
    app.use("/api/companies", companyRouter);
    app.use("/api", webhookTemplateRouter);
    app.use(errorHandler);
    server = await new Promise((ok) => { const s = app.listen(0, "127.0.0.1", () => ok(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  const tenants: string[] = [];
  beforeEach(async () => {
    for (const s of SWITCHES) process.env[s] = "true";
    h.enqueueRun.mockReset();
    h.faults.length = 0;
    h.late.length = 0;
    h.afterCompanyRead = undefined;
    h.txt.clear();
    a = await seedTenant(owner, "ent07w");
    tenants.push(a.tenantId);
    const user = await owner.user.create({ data: { id: randomUUID(), tenantId: a.tenantId, email: `${made()}@example.test`, role: "OWNER" } as never });
    await owner.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: user.id, role: "OWNER" } });
    h.auth = { tenantId: a.tenantId, userId: user.id, role: "OWNER" };
    slug = (await owner.company.update({ where: { id: a.companyId }, data: { config: { webhookSecret: companySecret } } })).slug;
  });

  afterAll(async () => {
    for (const s of SWITCHES) delete process.env[s];
    await new Promise((ok) => server?.close(ok));
    await redis?.quit();
    await dropTenants(owner, tenants);
    await owner?.$disconnect();
  });

  // ── helpers
  const api = async (method: string, path: string, body?: Record<string, unknown>) => {
    const r = await fetch(`${base}/api${path}`, { method, headers: { "content-type": "application/json" }, ...(body ? { body: JSON.stringify({ companyId: a.companyId, ...body }) } : {}) });
    return { status: r.status, body: await r.json() as any };
  };
  const post = async (event: string, body: Buffer | string, headers: Record<string, string>, query = "") => {
    const r = await fetch(`${base}/hooks/${slug}/${event}${query}`, { method: "POST", headers, body: new Uint8Array(Buffer.from(body)) });
    return { status: r.status, body: await r.json() as any };
  };
  const ownScheme = (secret: string, body: string, at = Date.now()) => ({
    "content-type": "application/json", "x-webhook-timestamp": String(at),
    "x-webhook-signature": crypto.createHmac("sha256", secret).update(`${at}.${body}`).digest("hex"),
  });
  const relay = (event: string, body: unknown, secret: string, source?: string) => {
    const text = JSON.stringify(body);
    return post(event, text, { ...ownScheme(secret, text), ...(source ? { "x-webhook-source": source } : {}) });
  };
  const hookPipeline = async (config: unknown) => (await owner.pipeline.create({
    data: { id: randomUUID(), companyId: a.companyId, name: "P", trigger: "WEBHOOK", enabled: true, steps: [] as never, config: config as never },
  })).id;
  const allow = (pipelineId: string, source: string, sender = "*") => api("POST", `/pipelines/${pipelineId}/senders`, { source, sender });
  const runsOf = (pipelineId: string) => owner.run.findMany({ where: { pipelineId, tenantId: a.tenantId }, orderBy: { createdAt: "asc" } });
  const reasons = async () => (await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: "webhook.origin_gate" }, orderBy: { createdAt: "asc" } }))
    .flatMap((r) => ((r.details as any).refused ?? []).map((x: any) => x.reason));
  const configOf = async () => (await owner.company.findUniqueOrThrow({ where: { id: a.companyId } })).config as any;
  const rowOf = (slot: string) => owner.webhookCredential.findFirst({ where: { tenantId: a.tenantId, companyId: a.companyId, slot } });
  const forgetMarkers = async () => { const keys = await redis.keys(`wh:*:${a.companyId}:*`); if (keys.length) await redis.del(...keys); };

  const issue = (sender = 42) => ({ action: "opened", issue: { number: 1, title: made(), updated_at: new Date().toISOString() }, repository: { full_name: "acme/app" }, sender: { id: sender } });

  // ── ENT-07 (1), OTO-09 (4)
  it("a grant is sealed in the table, starts its pipeline, and stops with the next rotation or revoke", async () => {
    const pipe = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    await allow(pipe, "github");
    const first = await api("POST", "/intake-sources/github", {});
    expect(first.status).toBe(201);
    expect(JSON.stringify(await configOf())).not.toContain(first.body.secret);
    expect((await configOf()).intakeSources).toEqual({ github: { stored: true } });
    expect((await rowOf("github"))?.sealed).toMatch(/^v4:/);

    expect((await relay("issues", issue(), first.body.secret, "github")).body.triggeredRuns).toHaveLength(1);
    const seen = await owner.activityLog.findFirst({ where: { tenantId: a.tenantId, action: "webhook.issues" } });
    expect(seen?.details).toMatchObject({ intakeSource: "github", credentialEpoch: "1" });

    const second = await api("POST", "/intake-sources/github", {});
    expect((await rowOf("github"))?.epoch).toBe(2n);
    expect((await relay("issues", issue(), first.body.secret, "github")).status).toBe(401);
    expect((await relay("issues", issue(), second.body.secret, "github")).body.triggeredRuns).toHaveLength(1);

    expect((await api("POST", "/intake-sources/github/revoke", {})).status).toBe(200);
    expect(await rowOf("github")).toMatchObject({ sealed: null, epoch: 3n, revokedBy: h.auth.userId });
    expect((await relay("issues", issue(), second.body.secret, "github")).status).toBe(401);
    expect((await api("POST", "/intake-sources/github/revoke", {})).status).toBe(404);
    const listed = await fetch(`${base}/api/intake-sources?companyId=${a.companyId}`).then((r) => r.json()) as any;
    expect(listed.sources.find((s: any) => s.source === "github")).toMatchObject({ active: false, revokedAt: expect.any(String) });
    expect(await runsOf(pipe)).toHaveLength(2);
  });

  it("a revoke while a delivery is being handled stops the runs that have not started", async () => {
    const pipes = [await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] }), await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] })];
    for (const p of pipes) await allow(p, "github");
    const { body: { secret } } = await api("POST", "/intake-sources/github", {});
    h.enqueueRun.mockImplementationOnce(async () => { expect((await api("POST", "/intake-sources/github/revoke", {})).status).toBe(200); });
    expect((await relay("issues", issue(), secret, "github")).body.triggeredRuns).toHaveLength(1);
    expect(await reasons()).toEqual(["credential_changed"]);
  });

  it("of two changes made from the same read one wins, and the table row and the pointer stay together", async () => {
    const { storeCredential } = await import("../credential-store");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    const { tenantTx } = await import("../../../lib/db");
    const read = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    const put = () => runWithTenant(a.tenantId, () => tenantTx(async (tx) => {
      if (!await storeCredential(tx, read, "intake_source", "slack", made() + made(), h.auth.userId)) throw new Error("lost");
    }));
    const done = await Promise.allSettled([put(), put()]);
    expect(done.map((x) => x.status).sort()).toEqual(["fulfilled", "rejected"]);
    expect((await rowOf("slack"))?.epoch).toBe(1n);
  });

  it("the move of older values: dry run writes nothing, then the same senders go on, also with the switch off again", async () => {
    const pipe = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    await allow(pipe, "github");
    delete process.env.WEBHOOK_CREDENTIAL_STORE;
    const { body: { secret } } = await api("POST", "/intake-sources/github", {});
    const stripeValue = `whsec_${made()}`;
    expect((await api("POST", "/provider-signatures/stripe", { credential: stripeValue })).status).toBe(201);
    const before = await configOf();
    expect(before.intakeSources.github.secret).toBe(secret);

    const { sealCredentials } = await import("../../../scripts/ent-07-seal-credentials");
    await expect(sealCredentials(true, a.companyId)).rejects.toThrow(/WEBHOOK_CREDENTIAL_STORE/);
    expect(await sealCredentials(false, a.companyId)).toMatchObject({ companies: 1, found: 2, moved: 0 });
    expect(await configOf()).toEqual(before);
    process.env.WEBHOOK_CREDENTIAL_STORE = "true";
    // One company: other test files have companies of their own in this database.
    expect(await sealCredentials(true, a.companyId)).toEqual({ companies: 1, found: 2, moved: 2, unreadable: [], changed: [] });
    const after = await configOf();
    expect(after).toEqual({ webhookSecret: companySecret, intakeSources: { github: { stored: true } }, providerSignatures: { stripe: { stored: true } } });
    expect((await rowOf("stripe"))?.sealed).toBe(before.providerSignatures.stripe.sealed);
    expect(await sealCredentials(true, a.companyId)).toMatchObject({ found: 0, moved: 0 });
    expect((await rowOf("github"))?.epoch).toBe(1n);

    delete process.env.WEBHOOK_CREDENTIAL_STORE;
    expect((await relay("issues", issue(), secret, "github")).body.triggeredRuns).toHaveLength(1);
    // A pointed-to value never goes back to plain text.
    const next = await api("POST", "/intake-sources/github", {});
    expect(JSON.stringify(await configOf())).not.toContain(next.body.secret);
  });

  // ── ENT-07 (2)
  it.each([
    ["PATCH /:id", "", { config: { niche: "mine" } }, "niche"],
    ["budget", "/budget", { monthlyBudgetUsd: 12 }, "monthlyBudgetUsd"],
    ["model mode", "/model-mode", { modelMode: "CASCADE" }, "modelMode"],
  ])("company write (%s): another change within the same millisecond is kept", async (_name, path, body, key) => {
    const { updatedAt } = await owner.company.findUniqueOrThrow({ where: { id: a.companyId } });
    h.afterCompanyRead = () => owner.company.update({ where: { id: a.companyId }, data: { config: { webhookSecret: companySecret, other: 1 }, updatedAt } });
    const r = await fetch(`${base}/api/companies/${a.companyId}${path}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect(h.afterCompanyRead).toBeUndefined();
    expect(r.status).toBe(200); // read again, merged onto the other change
    expect(await configOf()).toMatchObject({ webhookSecret: companySecret, other: 1, [key]: expect.anything() });
    // A writer that read the old row and compares updatedAt only loses as well.
    expect((await owner.company.findUniqueOrThrow({ where: { id: a.companyId } })).updatedAt.getTime()).toBeGreaterThan(updatedAt.getTime());
  });

  // ── ENT-07 (3)
  it("a template install that fails on the company leaves the pipeline as it was", async () => {
    const fn = `t_${made()}`;
    await owner.$executeRawUnsafe(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic'; END $$`);
    await changeSchema(owner, `CREATE TRIGGER ${fn} BEFORE UPDATE ON companies FOR EACH ROW WHEN (OLD.id = '${a.companyId}') EXECUTE FUNCTION ${fn}()`);
    const install = () => api("POST", "/templates/github-push/install", { pipelineId: a.pipelineId });
    try {
      expect((await install()).status).toBe(500);
      expect(await owner.pipeline.findUnique({ where: { id: a.pipelineId } })).toMatchObject({ trigger: "MANUAL", config: {} });
      expect(await owner.activityLog.count({ where: { tenantId: a.tenantId, action: "webhook.template.install" } })).toBe(0);
    } finally {
      await changeSchema(owner, `DROP FUNCTION ${fn}() CASCADE`);
    }
    // Many at once: every answer is a full install or a clean refusal.
    const all = await Promise.all(Array.from({ length: 6 }, install));
    const ok = all.filter((r) => r.status === 201);
    expect(ok.length).toBeGreaterThan(0);
    expect(all.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(ok.map((r) => r.body.webhookSecret)).toContain((await configOf()).webhookSecret);
    expect(await owner.activityLog.count({ where: { tenantId: a.tenantId, action: "webhook.template.install" } })).toBe(ok.length);
  });

  it("a template install that the database ends for another transaction is made again", async () => {
    await owner.pipeline.update({ where: { id: a.pipelineId }, data: { trigger: "MANUAL", enabled: false } });
    await owner.activityLog.deleteMany({ where: { tenantId: a.tenantId, action: "webhook.template.install" } });
    let first!: ReturnType<typeof api>;
    // The other one holds the pipeline and then wants the tenant, which the install holds: the install waited first, so it is the one that ends.
    await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL deadlock_timeout = '20s'`;
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await tx.$queryRaw`SELECT 1 FROM pipelines WHERE id = ${a.pipelineId} FOR UPDATE`;
      first = api("POST", "/templates/github-push/install", { pipelineId: a.pipelineId });
      await vi.waitFor(async () => expect(await owner.$queryRaw`SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).toHaveLength(1), { timeout: 5_000, interval: 10 });
      await tx.$queryRaw`SELECT 1 FROM tenants WHERE id = ${a.tenantId} FOR UPDATE`;
    }, { timeout: 15_000 });
    expect((await first).status).toBe(201);
    expect(await owner.pipeline.findUniqueOrThrow({ where: { id: a.pipelineId } })).toMatchObject({ trigger: "WEBHOOK", enabled: true });
    expect(await owner.activityLog.count({ where: { tenantId: a.tenantId, action: "webhook.template.install" } })).toBe(1);
  });

  it("SW-3: with the schedule policy on, installs on different pipelines of one company do not end each other", async () => {
    process.env.SCHEDULE_FAILURE_POLICY = "true";
    try {
      const pipes = [a.pipelineId, ...await Promise.all(Array.from({ length: 4 }, () => hookPipeline({})))];
      for (let round = 0; round < 3; round++) {
        const all = await Promise.all(pipes.map((pipelineId) => api("POST", "/templates/github-push/install", { pipelineId })));
        expect(all.map((r) => r.status)).toEqual(pipes.map(() => 201));
      }
      expect(await owner.activityLog.count({ where: { tenantId: a.tenantId, action: "webhook.template.install" } })).toBe(3 * pipes.length);
    } finally {
      delete process.env.SCHEDULE_FAILURE_POLICY;
    }
  });

  it("while an account is being closed, a webhook change waits for the tenant and holds neither company nor pipeline", async () => {
    const pipe = await hookPipeline({});
    const other = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    const given = await allow(other, "github", "42");
    // An older value, still in the config: the operator's script moves it.
    delete process.env.WEBHOOK_CREDENTIAL_STORE;
    expect((await api("POST", "/intake-sources/slack", {})).status).toBe(201);
    process.env.WEBHOOK_CREDENTIAL_STORE = "true";
    const { sealCredentials } = await import("../../../scripts/ent-07-seal-credentials");
    for (const change of [
      async () => ({ status: (await sealCredentials(true, a.companyId)).moved === 1 ? 200 : 500 }),
      () => api("PUT", `/pipelines/${other}/trigger`, { events: ["issues"], source: "github" }),
      () => api("POST", `/pipelines/${other}/senders/${given.body.id}/revoke`, {}),
      () => api("POST", "/intake-sources/github", {}),
      () => api("POST", "/templates/github-push/install", { pipelineId: pipe }),
      () => allow(pipe, "github"), // the install just made it a github pipeline
    ]) {
      let answer: Promise<{ status: number }> | undefined;
      await owner.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM tenants WHERE id = ${a.tenantId} FOR UPDATE`;
        const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
        answer = change();
        await vi.waitFor(async () => expect(await owner.$queryRaw<unknown[]>`
          SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`).toHaveLength(1), { timeout: 10_000 });
        // Closing an account goes on to these two; before, the waiting change held them: a deadlock.
        await tx.$queryRaw`SELECT 1 FROM companies WHERE id = ${a.companyId} FOR UPDATE NOWAIT`;
        await tx.$queryRaw`SELECT 1 FROM pipelines WHERE id IN (${pipe}, ${other}) FOR UPDATE NOWAIT`;
      }, { timeout: 20_000 });
      expect([200, 201]).toContain((await answer!).status);
    }
  });

  // ── ENT-07 (4)
  it("a relay with event names of its own is refused until an admin says what feeds it", async () => {
    const pipe = await hookPipeline({ webhookEvents: ["helpdesk.new_entry"] });
    expect((await relay("helpdesk.new_entry", { text: "hi" }, companySecret)).body.triggeredRuns).toEqual([]);
    expect(await reasons()).toEqual(["intake_source_undeclared"]);
    expect((await api("PUT", `/pipelines/${pipe}/trigger`, { events: ["helpdesk.new_entry"], source: "none" })).status).toBe(200);
    expect((await relay("helpdesk.new_entry", { text: "hi" }, companySecret)).body.triggeredRuns).toHaveLength(1);
    // Named as Jira: the company secret no longer reaches it.
    expect((await api("PUT", `/pipelines/${pipe}/trigger`, { events: ["helpdesk.new_entry"], source: "jira" })).status).toBe(200);
    expect((await relay("helpdesk.new_entry", { text: "hi" }, companySecret)).body.triggeredRuns).toEqual([]);
    expect((await reasons()).at(-1)).toBe("intake_source_unverified");
    h.auth = { ...h.auth, role: "MEMBER" };
    expect((await api("PUT", `/pipelines/${pipe}/trigger`, { events: ["x"], source: "none" })).status).toBe(403);
  });

  it("an issue sent under an unrelated event name does not start a generic pipeline", async () => {
    await hookPipeline({ webhookEvents: ["order.created"] });
    expect((await relay("order.created", { id: 1 }, companySecret)).body.triggeredRuns).toHaveLength(1);
    expect((await relay("order.created", issue(), companySecret)).body.triggeredRuns).toEqual([]);
    expect(await reasons()).toEqual(["intake_payload_undeclared"]);
  });

  // ── ENT-07 (5), OTO-09 (5)
  it("inside one source only the allowed people start a pipeline", async () => {
    const pipe = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    const { body: { secret } } = await api("POST", "/intake-sources/github", {});
    const from = async (id: number) => (await relay("issues", issue(id), secret, "github")).body.triggeredRuns.length;
    expect(await from(42)).toBe(0);
    const given = await allow(pipe, "github", "42");
    expect(given.status).toBe(201);
    expect((await allow(pipe, "github", "42")).status).toBe(409);
    expect((await allow(pipe, "github", "octocat")).status).toBe(400);
    expect((await allow(pipe, "email", "*")).status).toBe(400);
    expect([await from(42), await from(43)]).toEqual([1, 0]);
    const row = await owner.webhookSenderGrant.findFirstOrThrow({ where: { tenantId: a.tenantId, pipelineId: pipe } });
    expect(row.senderHash).toMatch(/^[a-f0-9]{64}$/);
    const list = await fetch(`${base}/api/pipelines/${pipe}/senders?companyId=${a.companyId}`).then((r) => r.json()) as any;
    expect(list.senders).toMatchObject([{ id: row.id, source: "github", sender: "42" }]);
    expect((await api("POST", `/pipelines/${pipe}/senders/${row.id}/revoke`, {})).status).toBe(200);
    expect(await from(42)).toBe(0);
    expect((await api("POST", `/pipelines/${pipe}/senders/${row.id}/revoke`, {})).status).toBe(404);
    await allow(pipe, "github", "*");
    expect(await from(43)).toBe(1);
    expect(new Set(await reasons())).toEqual(new Set(["intake_sender_not_allowed"]));
    expect(JSON.stringify(await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: { startsWith: "webhook.sender" } } }))).not.toContain('"42"');
  });

  it("the consent counts only on a proven source, and of the person who acted", async () => {
    delete process.env.SOURCE_INTAKE_AUTH;
    const slack = await hookPipeline({ webhookSource: "slack", webhookEvents: ["message"] });
    await allow(slack, "slack", "T0000001:U0000001");
    const said = { type: "event_callback", team_id: "T0000001", event: { type: "message", user: "U0000001" } };
    expect((await relay("message", said, companySecret)).body.triggeredRuns).toEqual([]);
    const { body: { secret } } = await api("POST", "/intake-sources/slack", {});
    expect((await relay("message", said, secret, "slack")).body.triggeredRuns).toHaveLength(1);

    const intercom = await hookPipeline({ webhookSource: "intercom", webhookEvents: ["conversation.user.replied"] });
    await allow(intercom, "intercom", "contact-a");
    const { body: { secret: other } } = await api("POST", "/intake-sources/intercom", {});
    const reply = (id: string) => ({ topic: "conversation.user.replied", data: { item: { source: { author: { id: "contact-a" } }, conversation_parts: { conversation_parts: [{ author: { id } }] } } } });
    expect((await relay("conversation.user.replied", reply("contact-b"), other, "intercom")).body.triggeredRuns).toEqual([]);
    expect((await relay("conversation.user.replied", reply("contact-a"), other, "intercom")).body.triggeredRuns).toHaveLength(1);
    expect(await reasons()).toEqual(expect.arrayContaining(["intake_source_unverified", "intake_sender_not_allowed"]));
  });

  it("the limit of senders holds for two grants at once", async () => {
    const pipe = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    await owner.webhookSenderGrant.createMany({ data: Array.from({ length: 499 }, (_, i) => ({
      tenantId: a.tenantId, pipelineId: pipe, senderHash: crypto.createHash("sha256").update(`${pipe}${i}`).digest("hex"), senderSealed: "v4:synthetic", grantedBy: h.auth.userId,
    })) });
    const both = await Promise.all([allow(pipe, "github", "1"), allow(pipe, "github", "2")]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it("another tenant's pipeline can neither be read nor given a sender", async () => {
    const pipe = await hookPipeline({ webhookSource: "github", webhookEvents: ["issues"] });
    const mine = { ...h.auth };
    const b = await seedTenant(owner, "ent07wb");
    tenants.push(b.tenantId);
    h.auth = { tenantId: b.tenantId, userId: mine.userId, role: "OWNER" };
    const other = (body: Record<string, unknown>, path: string) => api("POST", path, { ...body, companyId: b.companyId });
    expect((await other({ source: "github", sender: "1" }, `/pipelines/${pipe}/senders`)).status).toBe(404);
    expect((await allow(pipe, "github", "1")).status).toBe(404);
    expect((await fetch(`${base}/api/pipelines/${pipe}/senders?companyId=${b.companyId}`)).status).toBe(404);
  });

  // ── OTO-09 (1)
  it("own scheme: the first copy is not a duplicate of itself when the marker's answer is lost", async () => {
    const pipe = await hookPipeline({ webhookEvents: ["order.created"] });
    const body = JSON.stringify({ id: 1 });
    const headers = ownScheme(companySecret, body);
    h.faults.push("marker_reply");
    const first = await post("order.created", body, headers);
    expect(h.faults).toEqual([]);
    expect(first.body.triggeredRuns).toHaveLength(1);
    expect((await post("order.created", body, headers)).body).toMatchObject({ duplicate: true });
    expect(await runsOf(pipe)).toHaveLength(1);
  });

  // ── OTO-09 (2)
  const push = () => JSON.stringify({ ref: "refs/heads/main", before: "a", after: made(), repository: { full_name: "acme/app", pushed_at: Math.floor(Date.now() / 1000) } });
  const github = (event: string, body: string) => post(event, body, {
    "content-type": "application/json", "x-hub-signature-256": `sha256=${crypto.createHmac("sha256", companySecret).update(body).digest("hex")}`, "x-github-event": event,
  });
  const quota = async () => Number((await owner.usageMeter.findFirst({ where: { tenantId: a.tenantId, metric: "runs" } }))?.value ?? 0);

  it("insert and closing update both without a reply: copies wait for that run's outcome, one unit is used", async () => {
    const pipe = await hookPipeline({ webhookEvents: ["push"] });
    const body = push();
    h.faults.push("insert_reply", "close_reply");
    expect((await github("push", body)).status).toBe(503);
    const [left] = await runsOf(pipe);
    expect(left.status).toBe("PENDING");
    expect((await github("push", body)).status).toBe(503);
    expect(h.enqueueRun).not.toHaveBeenCalled();
    expect(await quota()).toBe(0);
    // What the repeated closing update does; then the next copy starts it.
    await owner.run.update({ where: { id: left.id }, data: { status: "FAILED", error: "enqueue_failed" } });
    expect((await github("push", body)).body.triggeredRuns).toHaveLength(1);
    expect((await runsOf(pipe)).map((r) => r.status)).toEqual(["FAILED", "PENDING"]);
    expect(await quota()).toBe(1);
  });

  it("two copies at once without a marker: one run, one unit, and a failed start is not reported as done", async () => {
    const pipe = await hookPipeline({ webhookEvents: ["push"] });
    const body = push();
    let second: { status: number } | undefined;
    // The second copy comes between the first one's insert and its enqueue, which then fails.
    h.enqueueRun.mockImplementationOnce(async () => { await forgetMarkers(); second = await github("push", body); throw new Error("queue down"); });
    expect((await github("push", body)).status).toBe(503);
    expect(second?.status).toBe(503);
    expect(await quota()).toBe(0);
    await forgetMarkers();
    expect((await github("push", body)).body.triggeredRuns).toHaveLength(1);
    expect(await quota()).toBe(1);
    expect((await runsOf(pipe)).map((r) => r.status)).toEqual(["FAILED", "PENDING"]);
  });

  it("two copies and two pipelines: neither copy ends the retries while a start is open", async () => {
    const pipes = [await hookPipeline({ webhookEvents: ["push"] }), await hookPipeline({ webhookEvents: ["push"] })];
    const body = push();
    let second: { status: number } | undefined;
    h.enqueueRun.mockRejectedValueOnce(new Error("queue down"));
    h.enqueueRun.mockImplementationOnce(async () => { await forgetMarkers(); second = await github("push", body); throw new Error("queue down"); });
    expect((await github("push", body)).status).toBe(503);
    expect(second?.status).toBe(503);
    // A worker took the one that was started.
    await owner.run.updateMany({ where: { tenantId: a.tenantId, status: "PENDING" }, data: { status: "COMPLETED" } });
    expect((await github("push", body)).body.triggeredRuns).toHaveLength(1);
    const states = await Promise.all(pipes.map(async (p) => (await runsOf(p)).map((r) => r.status).join()));
    expect(states.sort()).toEqual(["FAILED,COMPLETED", "FAILED,PENDING"]);
    expect(await quota()).toBe(2);
    const text = "null";
    expect((await post("push", text, ownScheme(companySecret, text))).status).toBe(400);
  });

  it.each(["github", "own scheme"])("an insert that arrives after the closing update finds its place taken (%s)", async (scheme) => {
    const pipe = await hookPipeline({ webhookEvents: ["push"] });
    const body = push();
    const send = () => (scheme === "github" ? github("push", body) : post("push", body, ownScheme(companySecret, body)));
    h.faults.push("insert_late");
    expect((await send()).body.triggeredRuns ?? []).toEqual([]);
    expect(h.late).toHaveLength(1);
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    await expect(runWithoutTenant("webhook:external", () => h.late[0]())).rejects.toMatchObject({ code: "P2002" });
    expect((await runsOf(pipe)).map((r) => [r.status, r.error])).toEqual([["FAILED", "enqueue_failed"]]);
    expect(await quota()).toBe(0);
    expect((await send()).body.triggeredRuns).toHaveLength(1);
    expect((await runsOf(pipe)).map((r) => r.status)).toEqual(["FAILED", "PENDING"]);
  });

  it("a redelivery after Redis lost the marker starts nothing again", async () => {
    const pipe = await hookPipeline({ webhookEvents: ["push"] });
    const body = push();
    expect((await github("push", body)).body.triggeredRuns).toHaveLength(1);
    await owner.run.updateMany({ where: { pipelineId: pipe }, data: { status: "COMPLETED" } });
    await forgetMarkers();
    expect(await github("push", body)).toMatchObject({ status: 200, body: { triggeredRuns: [] } });
    expect(await runsOf(pipe)).toHaveLength(1);
    expect(await quota()).toBe(1);
  });

  // ── OTO-09 (3)
  type Signed = { body: string; headers: Record<string, string> };
  const seconds = () => String(Math.floor(Date.now() / 1000));
  const mac = (hash: string, value: string, data: string) => crypto.createHmac(hash, value).update(data);
  const json = { "content-type": "application/json" };
  const form = { "content-type": "application/x-www-form-urlencoded" };
  const PROVIDERS: Record<string, { event: string; config: unknown; sign: (value: string, url: string) => Signed }> = {
    slack: {
      event: "message", config: { webhookTemplate: { templateId: "slack-message-posted", provider: "Slack", eventType: "message" } },
      sign: (value) => {
        const t = seconds();
        const body = JSON.stringify({ type: "event_callback", team_id: "T0000001", event_id: `Ev${made()}`, event: { type: "message", user: "U0000001", text: "hi" } });
        return { body, headers: { ...json, "x-slack-request-timestamp": t, "x-slack-signature": `v0=${mac("sha256", value, `v0:${t}:${body}`).digest("hex")}` } };
      },
    },
    twilio: {
      event: "sms.received", config: { webhookTemplate: { templateId: "twilio-sms-received", provider: "Twilio", eventType: "sms.received" } },
      sign: (value, url) => {
        const fields: Record<string, string> = { To: "+15550000001", From: "+15550000002", MessageSid: `SM${made()}`, Body: "hi there & more" };
        const data = url + Object.keys(fields).sort().map((k) => k + fields[k]).join("");
        return { body: new URLSearchParams(fields).toString(), headers: { ...form, "x-twilio-signature": mac("sha1", value, data).digest("base64") } };
      },
    },
    jira: {
      event: "jira_issue_created", config: { webhookTemplate: { templateId: "jira-issue-created", provider: "Jira", eventType: "jira:issue_created" } },
      sign: (value) => {
        const body = JSON.stringify({ timestamp: Date.now(), webhookEvent: "jira:issue_created", user: { accountId: "99:27935d01" }, issue: { key: "A-1", fields: {} } });
        return { body, headers: { ...json, "x-hub-signature": `sha256=${mac("sha256", value, body).digest("hex")}` } };
      },
    },
    intercom: {
      event: "user.created", config: { webhookTemplate: { templateId: "intercom-user-created", provider: "Intercom", eventType: "user.created" } },
      sign: (value) => {
        const body = JSON.stringify({ type: "notification_event", topic: "user.created", id: `notif_${made()}`, created_at: Number(seconds()), data: { item: {} } });
        return { body, headers: { ...json, "x-hub-signature": `sha1=${mac("sha1", value, body).digest("hex")}` } };
      },
    },
    hubspot: {
      event: "deal.propertychange", config: { webhookTemplate: { templateId: "hubspot-deal-stage-changed", provider: "HubSpot", eventType: "deal.propertyChange" } },
      sign: (value, url) => {
        const t = String(Date.now());
        const body = JSON.stringify([{ eventId: 1, subscriptionType: "deal.propertyChange", objectId: 7, occurredAt: Date.now(), attemptNumber: 0 }]);
        return { body, headers: { ...json, "x-hubspot-request-timestamp": t, "x-hubspot-signature": "0".repeat(64), "x-hubspot-signature-v3": mac("sha256", value, `POST${url}${body}${t}`).digest("base64") } };
      },
    },
    "hubspot (v1)": {
      event: "contact.creation", config: { webhookTemplate: { templateId: "hubspot-contact-created", provider: "HubSpot", eventType: "contact.creation" } },
      sign: (value) => {
        const body = JSON.stringify([{ eventId: 2, subscriptionType: "contact.creation", objectId: 8, occurredAt: Date.now(), attemptNumber: 0 }]);
        return { body, headers: { ...json, "x-hubspot-signature-version": "v1", "x-hubspot-signature": crypto.createHash("sha256").update(value + body).digest("hex") } };
      },
    },
    typeform: {
      event: "form_response", config: { webhookTemplate: { templateId: "typeform-form-submitted", provider: "Typeform", eventType: "form_response" } },
      sign: (value) => {
        const body = JSON.stringify({ event_id: made(), event_type: "form_response", form_response: { token: made(), submitted_at: new Date().toISOString() } });
        return { body, headers: { ...json, "typeform-signature": `sha256=${mac("sha256", value, body).digest("base64")}` } };
      },
    },
    calendly: {
      event: "invitee.created", config: { webhookTemplate: { templateId: "calendly-booking-created", provider: "Calendly", eventType: "invitee.created" } },
      sign: (value) => {
        const t = seconds();
        const body = JSON.stringify({ event: "invitee.created", created_at: new Date().toISOString(), payload: { uri: `https://api.example.test/${made()}` } });
        return { body, headers: { ...json, "calendly-webhook-signature": `t=${t},v1=${mac("sha256", value, `${t}.${body}`).digest("hex")}` } };
      },
    },
    mailchimp: {
      event: "subscribe", config: { webhookSource: "mailchimp", webhookEvents: ["subscribe"] },
      sign: (value) => {
        const t = seconds();
        const body = new URLSearchParams({ type: "subscribe", fired_at: "2026-12-23 05:00:00", "data[email]": "a@example.test" }).toString();
        return { body, headers: { ...form, "x-mailchimp-signature": `t=${t},v1=${mac("sha256", value, `${t}.${body}`).digest("hex")}` } };
      },
    },
  };

  it.each(Object.keys(PROVIDERS))("%s: its own signature starts its own pipeline, once", async (name) => {
    const { event, config, sign } = PROVIDERS[name];
    const provider = name.split(" ")[0];
    const pipe = await hookPipeline(config);
    const generic = await hookPipeline({ webhookSource: "none", webhookEvents: [event] });
    if (["slack", "twilio", "jira"].includes(provider)) await allow(pipe, provider);
    const value = made();
    const url = `${appUrl}/hooks/${slug}/${event}`;
    const good = sign(value, url);
    expect((await post(event, good.body, good.headers)).status).toBe(401); // nothing stored yet
    expect((await api("POST", `/provider-signatures/${provider}`, { credential: value })).status).toBe(201);
    expect(JSON.stringify(await configOf())).not.toContain("v4:");
    const wrong = sign(made(), url);
    expect((await post(event, wrong.body, wrong.headers)).status).toBe(401);
    expect((await post(event, `${good.body} `, good.headers)).status).toBe(401);

    expect((await post(event, good.body, good.headers)).body.triggeredRuns).toHaveLength(1);
    expect((await post(event, good.body, good.headers)).body).toMatchObject({ duplicate: true });
    await owner.run.updateMany({ where: { pipelineId: pipe }, data: { status: "COMPLETED" } });
    await forgetMarkers();
    expect((await post(event, good.body, good.headers)).body.triggeredRuns).toEqual([]);
    expect(await runsOf(pipe)).toHaveLength(1);
    expect(await runsOf(generic)).toHaveLength(0);

    expect((await api("POST", `/provider-signatures/${provider}/revoke`, {})).status).toBe(200);
    const later = sign(value, url);
    expect((await post(event, later.body, later.headers)).status).toBe(401);
  });

  it("a mixed HubSpot batch is cut to the events of its URL; a Twilio status starts only its own URL, a SendGrid label nothing", async () => {
    const value = made();
    for (const p of ["hubspot", "twilio"]) await api("POST", `/provider-signatures/${p}`, { credential: value });
    const deals = await hookPipeline(PROVIDERS.hubspot.config);
    const at = String(Date.now());
    const batch = JSON.stringify(["deal.propertyChange", "ticket.creation"].map((subscriptionType, i) => ({ eventId: i, subscriptionType, occurredAt: Date.now() })));
    const url = (event: string) => `${appUrl}/hooks/${slug}/${event}`;
    await post("deal.propertychange", batch, { ...json, "x-hubspot-request-timestamp": at, "x-hubspot-signature-v3": mac("sha256", value, `POST${url("deal.propertychange")}${batch}${at}`).digest("base64") });
    const [run] = await runsOf(deals);
    expect((run.input as any).payload.map((e: any) => e.subscriptionType)).toEqual(["deal.propertyChange"]);

    const texts = await hookPipeline({ webhookSource: "twilio", webhookEvents: ["sms.delivered"] });
    await allow(texts, "twilio");
    const sid = `SM${made()}`;
    const status = (MessageStatus: string) => {
      const fields: Record<string, string> = { From: "+15550000001", MessageSid: sid, MessageStatus };
      const data = url("sms.delivered") + Object.keys(fields).sort().map((k) => k + fields[k]).join("");
      return post("sms.delivered", new URLSearchParams(fields).toString(), { ...form, "x-twilio-signature": mac("sha1", value, data).digest("base64") });
    };
    expect((await status("sent")).body).toMatchObject({ ignored: "event_mismatch" });
    expect((await status("delivered")).body.triggeredRuns).toHaveLength(1);

    const label = await hookPipeline({ webhookSource: "sendgrid", webhookEvents: ["delivered"] });
    // Written last, but the oldest: the record follows the age, not the place in the table.
    await owner.pipeline.updateMany({ where: { id: label, companyId: a.companyId }, data: { createdAt: new Date(0) } });
    expect((await relay("delivered", { id: 1 }, companySecret)).body.triggeredRuns).toEqual([]);
    const [last] = await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: "webhook.origin_gate" }, orderBy: { createdAt: "desc" }, take: 1 });
    expect((last.details as any).refused).toEqual([
      { pipelineId: label, reason: "email_origin_unverified" },
      { pipelineId: deals, reason: "event_not_bound" },
      { pipelineId: texts, reason: "event_not_bound" },
    ]);
  });

  it("Jira's published example: this phrase over this text gives this signature", async () => {
    const { readNativeSignature, verifyNativeSignature } = await import("../provider-signature");
    const mac = "a4771c39fbe90f317c7824e83ddef3caae9cb3d976c214ace1f2937e133263c9";
    const holds = (hex: string) => {
      const native = readNativeSignature({ "x-hub-signature": `sha256=${hex}` });
      return native !== null && native !== "invalid" && native.provider === "jira" && verifyNativeSignature(native, "It's a Secret to Everybody", Buffer.from("Hello World!"));
    };
    expect([holds(mac), holds(mac.replace("a4", "a5"))]).toEqual([true, false]);
  });

  it("Slack's address check is answered only when it is signed; a HubSpot retry is the same delivery", async () => {
    const value = made();
    await api("POST", "/provider-signatures/slack", { credential: value });
    const body = JSON.stringify({ type: "url_verification", challenge: "synthetic" });
    const t = seconds();
    const signed = (v: string) => ({ ...json, "x-slack-request-timestamp": t, "x-slack-signature": `v0=${mac("sha256", v, `v0:${t}:${body}`).digest("hex")}` });
    expect(await post("message", body, signed(value))).toEqual({ status: 200, body: { challenge: "synthetic" } });
    expect((await post("message", body, signed(made()))).status).toBe(401);

    const pipe = await hookPipeline(PROVIDERS.hubspot.config);
    await api("POST", "/provider-signatures/hubspot", { credential: value });
    const at = Date.now();
    const attempt = (n: number) => {
      const b = JSON.stringify([{ eventId: 1, subscriptionType: "deal.propertyChange", objectId: 7, occurredAt: at, attemptNumber: n }]);
      const ms = String(Date.now());
      return post("deal.propertychange", b, { ...json, "x-hubspot-request-timestamp": ms, "x-hubspot-signature-v3": mac("sha256", value, `POST${appUrl}/hooks/${slug}/deal.propertychange${b}${ms}`).digest("base64") });
    };
    await attempt(0);
    expect((await attempt(1)).body).toMatchObject({ duplicate: true });
    expect(await runsOf(pipe)).toHaveLength(1);
  });

  // ── OTO-09 (6)
  const MAILBOX = "tasks@in.acme.test";
  const signer = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const publish = (domain = "sender.test") => h.txt.set(`s1._domainkey.${domain}`, `v=DKIM1; k=rsa; p=${signer.publicKey.export({ format: "der", type: "spki" }).toString("base64")}`);
  function mail(o: { from?: string; to?: string; body?: string; id?: string; domain?: string; date?: Date } = {}): string {
    const headers = [
      ["From", o.from ?? "Ada <ada@sender.test>"], ["To", o.to ?? MAILBOX], ["Subject", "Please  look"],
      ["Date", (o.date ?? new Date()).toUTCString().replace("GMT", "+0000")], ["Message-ID", `<${o.id ?? made()}@sender.test>`],
    ];
    const body = o.body ?? "Hello,\r\n\r\nplease look at this.\r\n";
    const relaxed = (n: string, v: string) => `${n.toLowerCase()}:${v.replace(/\s+/g, " ").trim()}`;
    const bh = crypto.createHash("sha256").update(body).digest("base64");
    const tag = `v=1; a=rsa-sha256; c=relaxed/simple; d=${o.domain ?? "sender.test"}; s=s1; h=from:to:cc:subject:date:message-id; bh=${bh}; b=`;
    const data = [...headers.map(([n, v]) => relaxed(n, v)), relaxed("DKIM-Signature", tag)].join("\r\n");
    const b = crypto.sign("sha256", Buffer.from(data), signer.privateKey).toString("base64");
    return [`DKIM-Signature: ${tag}${b}`, ...headers.map(([n, v]) => `${n}: ${v}`), "", body].join("\r\n");
  }
  const sendMail = (raw: string, extra: Record<string, unknown> = {}) => relay("email.received", { rawEmail: Buffer.from(raw).toString("base64"), ...extra }, companySecret);
  async function mailPipeline() {
    const pipe = await hookPipeline({});
    expect((await api("PUT", `/pipelines/${pipe}/trigger`, { events: ["email.received"], source: "email", mailbox: MAILBOX })).status).toBe(200);
    return pipe;
  }

  it("a mail starts a pipeline on its own signature and consent, once, with only what was signed", async () => {
    const pipe = await mailPipeline();
    publish();
    const raw = mail();
    expect((await sendMail(raw)).body.triggeredRuns).toEqual([]); // no consent
    const given = await allow(pipe, "email", "Ada@Sender.test");
    expect(given.body.sender).toBe("ada@sender.test");
    const started = await sendMail(`X-Relay-Note: do something else\r\n${raw}`, { note: "from the relay" });
    expect(started.body.triggeredRuns).toHaveLength(1);
    const [run] = await runsOf(pipe);
    expect((run.input as any).payload.email).toMatchObject({ from: "ada@sender.test", signedBy: "sender.test", subject: "Please  look" });
    expect(JSON.stringify(run.input)).not.toMatch(/relay/i);
    // The same mail in a new delivery: while the run waits nothing is touched, afterwards nothing starts.
    expect((await sendMail(raw)).status).toBe(503);
    expect(h.enqueueRun).toHaveBeenCalledTimes(1);
    await owner.run.update({ where: { id: run.id }, data: { status: "COMPLETED" } });
    expect((await sendMail(raw)).body.triggeredRuns).toEqual([]);
    expect(await runsOf(pipe)).toHaveLength(1);
    const audit = await owner.activityLog.findMany({ where: { tenantId: a.tenantId, action: "webhook.origin_gate" } });
    expect(audit.some((r) => (r.details as any).authenticatedMail?.[0]?.signedBy === "sender.test")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain("ada@");

    await api("POST", `/pipelines/${pipe}/senders/${given.body.id}/revoke`, {});
    expect((await sendMail(mail())).body.triggeredRuns).toEqual([]);
    expect(await reasons()).toEqual(["email_sender_not_allowed", "email_sender_not_allowed"]);
  });

  it("a forged, changed, misaddressed, old or unsigned mail starts nothing", async () => {
    const pipe = await mailPipeline();
    await allow(pipe, "email", "ada@sender.test");
    publish();
    publish("evil.test");
    const cases: Array<[string, string]> = [
      [mail({ domain: "evil.test" }), "email_signature_invalid"],
      [mail().replace("please look", "please pay"), "email_signature_invalid"],
      [mail().replace("Please  look", "Urgent"), "email_signature_invalid"],
      [mail().replace(/^DKIM-Signature.*\r\n/, ""), "email_signature_invalid"],
      [`From: Ada <ada@sender.test>\r\n${mail({ from: "eve@evil.test", domain: "evil.test" })}`, "email_malformed"],
      [mail({ from: "ada@sender.test, eve@evil.test" }), "email_malformed"],
      [mail({ to: "someone@else.test" }), "email_not_addressed"],
      [mail({ date: new Date(Date.now() - 80 * 3_600_000) }), "email_too_old"],
      [mail({ from: "eve@evil.test", domain: "evil.test" }), "email_sender_not_allowed"],
    ];
    for (const [raw] of cases) expect((await sendMail(raw)).body.triggeredRuns).toEqual([]);
    expect(await reasons()).toEqual(cases.map(([, reason]) => reason));
    // A grant of another source never reaches a mail pipeline, whatever it carries.
    const { body: { secret } } = await api("POST", "/intake-sources/slack", {});
    expect((await relay("email.received", { rawEmail: Buffer.from(mail()).toString("base64") }, secret, "slack")).body.triggeredRuns).toEqual([]);
    expect((await reasons()).at(-1)).toBe("source_grant_not_for_pipeline");
    expect((await relay("email.received", { from: "ada@sender.test", dkim: "pass" }, companySecret)).body.triggeredRuns).toEqual([]);
    expect((await reasons()).at(-1)).toBe("email_message_missing");
    expect(await runsOf(pipe)).toHaveLength(0);
  });

  it("no DNS answer is 503 and the same delivery can be sent again; a generic pipeline never takes mail", async () => {
    const pipe = await mailPipeline();
    const generic = await hookPipeline({ webhookSource: "none", webhookEvents: ["email.received"] });
    await allow(pipe, "email", "ada@sender.test");
    h.txt.set("s1._domainkey.sender.test", Object.assign(new Error("timeout"), { code: "ETIMEOUT" }));
    const text = JSON.stringify({ rawEmail: Buffer.from(mail()).toString("base64") });
    const headers = ownScheme(companySecret, text);
    expect((await post("email.received", text, headers)).status).toBe(503);
    publish();
    expect((await post("email.received", text, headers)).body.triggeredRuns).toHaveLength(1);
    expect(await runsOf(generic)).toHaveLength(0);
  });

  it("SendGrid's Inbound Parse form is read from the signed bytes; its claims about the sender are not used", async () => {
    const pipe = await mailPipeline();
    await allow(pipe, "email", "ada@sender.test");
    publish();
    const ec = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const credential = ec.publicKey.export({ format: "der", type: "spki" }).toString("base64");
    expect((await api("POST", "/provider-signatures/sendgrid", { credential, event: "email.received" })).status).toBe(201);
    const parse = (raw: string) => {
      const body = Buffer.from(["--xx", 'Content-Disposition: form-data; name="dkim"', "", "{@sender.test : pass}", "--xx", 'Content-Disposition: form-data; name="email"', "", raw, "--xx--", ""].join("\r\n"));
      const t = seconds();
      return post("email.received", body, {
        "content-type": "multipart/form-data; boundary=xx", "x-twilio-email-event-webhook-timestamp": t,
        "x-twilio-email-event-webhook-signature": crypto.sign("sha256", Buffer.concat([Buffer.from(t), body]), ec.privateKey).toString("base64"),
      });
    };
    expect((await parse(mail({ domain: "evil.test" }))).body.triggeredRuns).toEqual([]);
    expect((await parse(mail())).body.triggeredRuns).toHaveLength(1);
    expect(await runsOf(pipe)).toHaveLength(1);
  });

  it("switches off: mail, provider signatures and sender rules are as before, and no mail pipeline runs on relay evidence", async () => {
    const pipe = await mailPipeline();
    delete process.env.EMAIL_TRIGGER;
    expect((await sendMail(mail())).body.triggeredRuns).toEqual([]);
    expect(await reasons()).toEqual(["email_origin_unverified"]);
    for (const s of SWITCHES) delete process.env[s];
    const { headers, body } = PROVIDERS.jira.sign(made(), "");
    expect(await post("jira_issue_created", body, headers)).toMatchObject({ status: 401, body: { error: "Missing X-Webhook-Signature header" } });
    expect(await runsOf(pipe)).toHaveLength(0);
  });
});
