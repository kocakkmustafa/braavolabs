/**
 * MAL-02, the whole path with RUN_COST_CONSENT and PROVIDER_SPEND_CAP ON: the real plan, quote, start and run-detail routes
 * over HTTP, the real queue and worker (processRun), executor, agent loop, provider client and spend store on a real
 * Postgres. Stand-ins: the socket to the provider and the push. Runs as the schema owner and as aicos_app.
 *
 *   C1  a pipeline: no consent → nothing exists; the approved quote → the run completes and shows what was approved
 *   C2  a plan card: the same, with the budget the start sets by itself; a repeated key needs no second consent
 *   C3  an approved limit that is too small ends the run before anything is sent
 *   C4  the worker refuses a run whose approved "verified" limit nothing enforces any more, and only that one
 *   C5  a consent belongs to its person, tenant and run, and cannot be changed
 *   C6  a handover to an address the limit does not cover is refused before the claim, at a retry or resume and by the worker
 *   C7  a digest is quoted at its own ceiling, and raising it later does not move an approved run
 *   C8  a provider added while a job works is not used by its next step
 *   C9  a run is never seen as refused without the record that says why
 */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const wire = vi.hoisted(() => ({ calls: 0, during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { model: string };
    wire.calls += 1;
    await wire.during?.();
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 120_000;
const MSG = "Müşteri raporunu hazırla";
type Answer = { status: number; body: Record<string, any> };
type Person = Seed & { userId: string };

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("MAL-02 the whole path of a cost consent, switch on", () => {
  let db: PrismaClient;
  let a: Person;
  let b: Person;
  let server: Server;
  let base: string;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;

  const call = async (who: Person, method: string, path: string, body?: unknown): Promise<Answer> => {
    const answer = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: who.userId, tenantId: who.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  const ended = async (id: string) => {
    for (const end = Date.now() + 60_000; ;) {
      const r = await db.run.findUniqueOrThrow({ where: { id }, include: { steps: true } });
      if (["FAILED", "COMPLETED", "CANCELLED"].includes(r.status) && r.steps.every(s => s.status !== "RUNNING")) return r;
      if (Date.now() > end) throw new Error(`timeout: run is ${r.status}`);
      await new Promise(done => setTimeout(done, 50));
    }
  };
  const enqueue = async (who: Person, runId: string) => {
    const { enqueueRun } = await import("../../modules/pipeline/runner");
    const { runWithTenant } = await import("../../lib/tenant-context");
    await runWithTenant(who.tenantId, () => enqueueRun(runId));
  };
  const echo = (quote: { quoteId: string; upperBoundUsd: string | null }) => ({ quoteId: quote.quoteId, upperBoundUsd: quote.upperBoundUsd });
  const counts = async (tenantId: string) => ({
    runs: await db.run.count({ where: { tenantId } }), pipelines: await db.pipeline.count({ where: { company: { tenantId } } }),
    consents: await db.runCostConsent.count({ where: { tenantId } }),
    quota: (await db.usageMeter.findMany({ where: { tenantId } })).map(m => Number(m.value)),
  });
  /** A PENDING run with a stored consent, not in the queue yet. */
  const waiting = async (status: "verified" | "unverified" | null) => {
    const runId = await seedRun(db, a, "PENDING");
    await db.run.update({ where: { id: runId }, data: { jobBudget: { maxUsd: 5, warnRatio: 0.8 } } });
    if (status) await db.runCostConsent.create({ data: { runId, tenantId: a.tenantId, userId: a.userId, quoteId: randomBytes(32).toString("hex"),
      status, upperBoundUsd: status === "verified" ? 5 : null, taskBudgetUsd: 5 } });
    return runId;
  };

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    db = makeClient();
    const { encryptForTenant } = await import("../../lib/encryption");
    const person = async (label: string): Promise<Person> => {
      const seed = await seedTenant(db, label);
      const { tenantId, companyId, pipelineId } = seed;
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, name: "Test Admin", role: "ADMIN", email: `${userId}@example.invalid` } });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
      await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "t", tools: [], autonomy: "AUTONOMOUS" } });
      await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
      await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
      return { ...seed, userId };
    };
    a = await person("mal02w");
    b = await person("mal02x");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { jobsRouter } = await import("../../modules/jobs/router");
    const { runRouter } = await import("../../modules/run/router");
    const { authMiddleware } = await import("../../middleware/auth");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/jobs", authMiddleware, jobsRouter);
    app.use("/runs", runRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, LONG);
  beforeEach(() => {
    vi.stubEnv("RUN_COST_CONSENT", "true");
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    wire.calls = 0;
    wire.during = undefined;
  });
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (a && b) await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllEnvs();
  }, LONG);

  it("C1 a pipeline starts only with the approved quote, completes under it and shows it", async () => {
    const before = await counts(a.tenantId);
    const refused = await call(a, "POST", `/pipelines/${a.pipelineId}/run`, { budget: { maxUsd: 5 } });
    expect(refused).toMatchObject({ status: 409, body: { code: "cost-consent-required" } });
    expect(await counts(a.tenantId)).toEqual(before);

    const { quote } = (await call(a, "POST", `/pipelines/${a.pipelineId}/cost-quote`, { budget: { maxUsd: 5 } })).body;
    expect(quote).toMatchObject({ status: "verified", upperBoundUsd: "5.000000" });
    const started = await call(a, "POST", `/pipelines/${a.pipelineId}/run`, { budget: { maxUsd: 5 }, costConsent: echo(quote) });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = await ended(started.body.id);
    expect(run, run.error ?? "").toMatchObject({ status: "COMPLETED", ownerUserId: a.userId });
    expect(wire.calls).toBe(1);
    expect(Number(run.costUsd)).toBeLessThanOrEqual(5);
    expect((await call(a, "GET", `/runs/${run.id}`)).body.costConsent).toEqual({
      status: "verified", upperBoundUsd: "5.000000", taskBudgetUsd: "5.000000", consentedAt: expect.stringMatching(/Z$/) });
    vi.stubEnv("RUN_COST_CONSENT", "false");
    expect((await call(a, "GET", `/runs/${run.id}`)).body).not.toHaveProperty("costConsent");
  }, LONG);

  it("C2 a plan card starts only with the approved quote of exactly this card", async () => {
    const { planHash } = (await call(a, "POST", "/jobs/plan", { message: MSG })).body;
    const body = { message: MSG, planHash, idempotencyKey: randomUUID() };
    const before = await counts(a.tenantId);
    expect(await call(a, "POST", "/jobs/start", body)).toMatchObject({ status: 409, body: { code: "cost-consent-required" } });
    const { quote, consentRequired } = (await call(a, "POST", "/jobs/cost-quote", { message: MSG, planHash })).body;
    expect({ consentRequired, status: quote.status, pipelineId: quote.pipelineId }).toEqual({ consentRequired: true, status: "verified", pipelineId: null });
    // Another tenant cannot use it: the plan hash is bound to the tenant.
    expect((await call(b, "POST", "/jobs/cost-quote", { message: MSG, planHash })).status).toBe(409);
    expect((await call(b, "POST", "/jobs/start", { ...body, costConsent: echo(quote) })).status).toBe(409);
    expect(await counts(a.tenantId)).toEqual(before);

    const started = await call(a, "POST", "/jobs/start", { ...body, costConsent: echo(quote) });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = await ended(started.body.runId);
    expect(run.status, run.error ?? "").toBe("COMPLETED");
    expect((run.jobBudget as { maxUsd: number }).maxUsd).toBe(Number(quote.upperBoundUsd));
    expect(await db.runCostConsent.findUniqueOrThrow({ where: { runId: run.id } })).toMatchObject({ tenantId: a.tenantId, userId: a.userId, quoteId: quote.quoteId });
    expect((await call(a, "GET", `/runs/${run.id}`)).body.costConsent).toMatchObject({ status: "verified", upperBoundUsd: quote.upperBoundUsd });
    expect(await call(a, "POST", "/jobs/start", body)).toMatchObject({ status: 200, body: { runId: run.id } });
    expect((await counts(a.tenantId)).runs).toBe(before.runs + 1);
  }, LONG);

  it("C3 an approved limit below the worst case of one call sends nothing", async () => {
    const budget = { maxUsd: 0.000001 };
    const { quote } = (await call(a, "POST", `/pipelines/${a.pipelineId}/cost-quote`, { budget })).body;
    expect(quote.upperBoundUsd).toBe("0.000001");
    const started = await call(a, "POST", `/pipelines/${a.pipelineId}/run`, { budget, costConsent: echo(quote) });
    expect(started.status).toBe(201);
    const run = await ended(started.body.id);
    expect(run.status).toBe("FAILED");
    expect(Number(run.costUsd)).toBe(0);
    expect(wire.calls).toBe(0);
  }, LONG);

  it("C4 the worker refuses a run whose approved limit is no longer enforced; other runs go on", async () => {
    const refused = async (runId: string) => {
      await enqueue(a, runId);
      const run = await ended(runId);
      expect(run, run.error ?? "no reason").toMatchObject({ status: "FAILED", steps: [] });
      expect(run.error).toContain("approved cost limit can no longer be guaranteed");
      expect(await db.activityLog.findFirstOrThrow({ where: { tenantId: a.tenantId, resourceId: runId, action: "run.failed" } }))
        .toMatchObject({ details: { reason: "cost-limit-not-enforced" } });
      expect(wire.calls).toBe(0);
    };
    const [capOff, risk, promisesNothing, noRecord, flagOff] = [await waiting("verified"), await waiting("verified"),
      await waiting("unverified"), await waiting(null), await waiting("verified")];
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    await refused(capOff);
    // A step rerun does not pass the worker, so the route checks by itself.
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: a.companyId } });
    const step = await db.runStep.create({ data: { runId: capOff, agentId: agent.id, stepIndex: 0, reasoning: "", name: "write", status: "FAILED" } });
    const rerun = await call(a, "POST", `/runs/steps/${step.id}/rerun`, {});
    expect(rerun.status).toBe(409);
    expect(JSON.stringify(rerun.body)).toContain("cost-limit-not-enforced");
    expect(await db.runStep.count({ where: { runId: capOff } })).toBe(1);
    expect(wire.calls).toBe(0);
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    const added = await db.userAIConfig.create({ data: { tenantId: a.tenantId, provider: "CUSTOM", model: "x", baseUrl: "https://example.invalid", isDefault: false } });
    try {
      await refused(risk);
    } finally {
      await db.userAIConfig.delete({ where: { id: added.id } });
    }
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    for (const runId of [promisesNothing, noRecord]) {
      await enqueue(a, runId);
      const run = await ended(runId);
      expect(run.status, run.error ?? "").toBe("COMPLETED");
    }
    vi.stubEnv("RUN_COST_CONSENT", "false");
    await enqueue(a, flagOff);
    const off = await ended(flagOff);
    expect(off.status, off.error ?? "").toBe("COMPLETED");
  }, LONG);

  it("C5 a consent belongs to its person, tenant and run", async () => {
    const { quote } = (await call(a, "POST", `/pipelines/${a.pipelineId}/cost-quote`, {})).body;
    expect(quote).toMatchObject({ status: "unbounded", upperBoundUsd: null });
    const colleague: Person = { ...a, userId: randomUUID() };
    await db.user.create({ data: { id: colleague.userId, tenantId: a.tenantId, role: "ADMIN", email: `${colleague.userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: colleague.userId, role: "OWNER" } });
    expect(await call(colleague, "POST", `/pipelines/${a.pipelineId}/run`, { costConsent: echo(quote) }))
      .toMatchObject({ status: 409, body: { code: "cost-consent-stale" } });

    const runId = await waiting("verified");
    expect((await call(b, "GET", `/runs/${runId}`)).status).toBe(404);
    const { readRunCostConsent, costConsentRefusal, storeRunCostConsent } = await import("../../modules/spend-cap/run-cost-consent");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { tenantTx } = await import("../../lib/db");
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    expect(await runWithTenant(b.tenantId, () => readRunCostConsent(b.tenantId, runId))).toBeNull();
    expect(await runWithTenant(b.tenantId, () => costConsentRefusal(b.tenantId, runId))).toBeNull();
    expect(await runWithTenant(a.tenantId, () => costConsentRefusal(a.tenantId, runId))).toBe("cost-limit-not-enforced");
    // Neither a second consent on the same run nor one written by another tenant.
    for (const who of [a, b]) {
      await expect(runWithTenant(who.tenantId, () => tenantTx(tx => storeRunCostConsent(tx, who, runId, quote)))).rejects.toThrow();
    }
    expect((await db.runCostConsent.findUniqueOrThrow({ where: { runId } })).status).toBe("verified");
  }, LONG);

  it("C6 a handover to an address outside the approved limit does not go on, and nothing is written", async () => {
    const { costConsentRefusal } = await import("../../modules/spend-cap/run-cost-consent");
    const handover = (runId: string, status: "OPEN" | "CLAIMED", toProvider: "CUSTOM" | "OLLAMA" | null = null, claimBaseUrl?: string) =>
      db.handoffLedger.create({ data: { tenantId: a.tenantId, runId, stepIndex: 0, fromProvider: "CEREBRAS", fromModel: "gpt-oss-120b", reason: "MANUAL",
        status, toProvider, checkpoint: { messages: [], turn: 0, ...(claimBaseUrl ? { claimBaseUrl } : {}) } } });
    const outside = { provider: "OLLAMA", baseUrl: "https://ollama.example.com/v1" };
    const paused = async (status: "PAUSED" | "FAILED" = "PAUSED") => {
      const runId = await waiting("verified");
      await db.run.update({ where: { id: runId }, data: { status } });
      return runId;
    };

    // /continue: refused before the claim, so the handoff stays open for another target.
    const open = await paused();
    const ledger = await handover(open, "OPEN");
    expect(await costConsentRefusal(a.tenantId, open)).toBeNull(); // an open handoff has no address yet
    const refused = await call(a, "POST", `/runs/${open}/continue`, outside);
    expect(refused).toMatchObject({ status: 409, body: { code: "cost-limit-not-enforced" } });
    expect(await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).toMatchObject({ status: "OPEN", toProvider: null });
    expect((await db.run.findUniqueOrThrow({ where: { id: open } })).status).toBe("PAUSED");

    // A claim made before the switch went on: resume, retry and the worker all refuse.
    const claimed = await paused("FAILED");
    await handover(claimed, "CLAIMED", "OLLAMA", outside.baseUrl);
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); // /retry exists only with it
    expect(await call(a, "POST", `/runs/${claimed}/retry`, {})).toMatchObject({ status: 409, body: { code: "cost-limit-not-enforced" } });
    expect(await db.run.findUniqueOrThrow({ where: { id: claimed } })).toMatchObject({ status: "FAILED", retryCount: 0 });
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "false");
    await db.run.update({ where: { id: claimed }, data: { status: "PAUSED" } });
    expect(await call(a, "POST", `/runs/${claimed}/resume`, {})).toMatchObject({ status: 409, body: { code: "cost-limit-not-enforced" } });
    await db.run.update({ where: { id: claimed }, data: { status: "PENDING" } });
    await enqueue(a, claimed);
    const ran = await ended(claimed);
    expect(ran).toMatchObject({ status: "FAILED", steps: [] });
    expect(ran.error).toMatch(/^cost-limit-not-enforced: /);
    expect(wire.calls).toBe(0);

    // A person's own computer costs nothing; an own endpoint is never metered; another tenant's handoff does not count.
    const home = await paused();
    await handover(home, "CLAIMED", "OLLAMA", "http://192.168.1.5:11434/v1");
    expect(await costConsentRefusal(a.tenantId, home)).toBeNull();
    expect(await costConsentRefusal(a.tenantId, home, { provider: "CUSTOM", baseUrl: "http://192.168.1.5:8000" })).toBe("cost-limit-not-enforced");
    expect(await costConsentRefusal(a.tenantId, home, { provider: "CEREBRAS" })).toBeNull();
    // With the switch off the routes ask nothing.
    vi.stubEnv("RUN_COST_CONSENT", "false");
    const { assertCostLimitEnforced } = await import("../../modules/spend-cap/run-cost-consent");
    await expect(assertCostLimitEnforced(a.tenantId, claimed)).resolves.toBeUndefined();
  }, LONG);

  it("C7 a digest is quoted at its own ceiling, the limit its run is held to", async () => {
    const digest = await db.pipeline.create({ data: { companyId: a.companyId, name: "Digest", steps: [{ name: "write", agentRole: "writer", order: 0 }],
      config: { digest: { maxCostUsd: 0.5 } } } });
    const { quote } = (await call(a, "POST", `/pipelines/${digest.id}/cost-quote`, { budget: { maxUsd: 5 } })).body;
    expect(quote).toMatchObject({ status: "verified", upperBoundUsd: "0.500000", taskBudgetUsd: "0.500000" });
    const { runQueue } = await import("../../lib/queue");
    await runQueue.pause(); // the worker has not started when the ceiling is raised
    let started: Answer;
    try {
      started = await call(a, "POST", `/pipelines/${digest.id}/run`, { budget: { maxUsd: 5 }, costConsent: echo(quote) });
      await db.pipeline.update({ where: { id: digest.id }, data: { config: { digest: { maxCostUsd: 4 } } } });
    } finally {
      await runQueue.resume();
    }
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const run = await ended(started.body.id);
    expect((run.jobBudget as { maxUsd: number }).maxUsd).toBe(0.5);
  }, LONG);

  it("C8 a provider added while a job works never serves its next step", async () => {
    const steps = ["one", "two"].map((name, order) => ({ name, agentRole: "writer", order }));
    const two = await db.pipeline.create({ data: { companyId: a.companyId, name: "Two steps", steps } });
    const start = async () => {
      const { quote } = (await call(a, "POST", `/pipelines/${two.id}/cost-quote`, { budget: { maxUsd: 5 } })).body;
      const started = await call(a, "POST", `/pipelines/${two.id}/run`, { budget: { maxUsd: 5 }, costConsent: echo(quote) });
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      return ended(started.body.id);
    };
    expect((await start()).status).toBe("COMPLETED");
    expect(wire.calls).toBe(2);
    wire.calls = 0;
    let added: { id: string } | undefined;
    wire.during = async () => {
      added ??= await db.userAIConfig.create({ data: { tenantId: a.tenantId, provider: "CUSTOM", model: "x", baseUrl: "https://example.invalid", isDefault: false } });
    };
    const run = await start().finally(() => added && db.userAIConfig.delete({ where: { id: added.id } }));
    expect(run.status).toBe("FAILED");
    expect(run.error).toContain("cost-limit-not-enforced");
    expect(wire.calls).toBe(1);
  }, LONG);

  it("C9 the end of a refused run and the record of its reason are one write", async () => {
    const runId = await waiting("verified");
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    await db.$transaction(async tx => {
      // Every record names the tenant: while its row is held here, the record cannot be written. The run itself can.
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${a.tenantId} FOR UPDATE`;
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await enqueue(a, runId);
      for (const end = Date.now() + 30_000; ;) {
        const [{ held }] = await db.$queryRaw<{ held: boolean }[]>`
          SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS held`;
        if (held) break;
        if (Date.now() > end) throw new Error("the worker never came to its record");
        await new Promise(done => setTimeout(done, 20));
      }
      expect((await db.run.findUniqueOrThrow({ where: { id: runId } })).status).toBe("PENDING");
    }, { timeout: 60_000 });
    expect(await ended(runId)).toMatchObject({ status: "FAILED", steps: [] });
    expect(await db.activityLog.findMany({ where: { tenantId: a.tenantId, resourceId: runId, action: "run.failed" } }))
      .toMatchObject([{ details: { reason: "cost-limit-not-enforced" } }]);
  }, LONG);
});
