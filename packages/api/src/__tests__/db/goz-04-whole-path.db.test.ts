/**
 * MAL-03 (BRA-392) and GOZ-04 (BRA-394), the whole path with the switches ON (RUN_RECEIPT_USAGE and PROVIDER_SPEND_CAP). Real
 * Postgres, real Redis queue and worker, real executor, hierarchical runner, agent loop, provider client, spend holds and HTTP
 * routes. Stand-in: only the socket of the provider. Nothing leaves the machine. Runs as the schema owner and as aicos_app.
 *
 *   W1  two steps on two models: the finished run is covered, matched, and matched per model; the open stream shows it before it ends
 *   W2  a manager and its worker: the manager has its own figure beside the run-level one
 *   W3  a model without a price: outside the receipts, told apart as an unpriced call, never "covered"
 *   W4  a lost cost write is shown as unexplained
 *   W5  with the switch OFF nothing is written and nothing is shown
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

type Body = { model: string; messages: { role: string }[]; tools?: { function: { name: string } }[] };
const wire = vi.hoisted(() => ({ models: [] as string[], answer: undefined as undefined | ((body: never) => object | Promise<object>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as Body;
    wire.models.push(body.model);
    const message = await wire.answer?.(body as never) ?? { content: "done" };
    return new Response(JSON.stringify({ model: body.model, usage: { prompt_tokens: 3000, completion_tokens: 1000 },
      choices: [{ message, finish_reason: "tool_calls" in message ? "tool_calls" : "stop" }] }),
    { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 180_000;
const SMALL = "gpt-oss-120b"; // 3000 in, 1000 out = 1800 micro-USD
const LARGE = "glm-4.7"; // 4000 micro-USD

async function waitFor<T>(fn: () => Promise<T | null | undefined | false>, what: string, ms = 90_000): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timeout waiting for ${what}`);
    await new Promise(r => setTimeout(r, 100));
  }
}

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("GOZ-04 / MAL-03 the whole path of coverage and match", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  const agents = {} as Record<"small" | "large", string>;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;
  const signing = randomUUID() + randomUUID();
  const http = globalThis.fetch;

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    for (const flag of ["RUN_RECEIPT_USAGE", "PROVIDER_SPEND_CAP"]) vi.stubEnv(flag, "true");
    vi.stubEnv("JWT_SECRET", signing);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    db = makeClient();
    seed = await seedTenant(db, "goz04w");
    const { tenantId, companyId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: userId + "@example.invalid", aiConsentAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: SMALL, isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
    for (const [role, model] of [["small", SMALL], ["large", LARGE]] as const) {
      ({ id: agents[role] } = await db.agent.create({ data: { companyId, name: role, role, systemPrompt: "t", model } }));
    }
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    ({ closeWorkers } = await import("../../lib/queue"));
    (await import("../../modules/pipeline/runner")).initPipelineRunner();
  }, 600_000);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    server?.closeAllConnections();
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
    await releaseLock?.();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }, LONG);
  beforeEach(async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    wire.models = [];
    wire.answer = undefined;
    await shape([{ name: "one", agentRole: "small", order: 0 }, { name: "two", agentRole: "large", order: 1 }]);
  });

  const shape = (steps: object[], managerAgentId: string | null = null) => db.pipeline.update({ where: { id: seed.pipelineId },
    data: { steps: steps as never, managerAgentId, pipelineType: managerAgentId ? "HIERARCHICAL" : "SEQUENTIAL" } });
  const headers = () => ({ "Content-Type": "application/json",
    Authorization: "Bearer " + jwt.sign({ userId, tenantId: seed.tenantId, role: "OWNER" }, signing) });
  const start = async () => {
    const answer = await http(`${base}/pipelines/${seed.pipelineId}/run`, { method: "POST", body: "{}", headers: headers() });
    const body = await answer.json() as { id: string };
    expect(answer.status, JSON.stringify(body)).toBeLessThan(300);
    return body.id;
  };
  const finish = async (runId: string) => {
    const run = await waitFor(async () => {
      const r = await db.run.findUniqueOrThrow({ where: { id: runId } });
      return ["FAILED", "COMPLETED", "CANCELLED"].includes(r.status) && r;
    }, "the end of the run");
    expect(run.status, JSON.stringify(run.error)).toBe("COMPLETED");
  };
  const detail = async (runId: string) => {
    const answer = await http(`${base}/runs/${runId}`, { headers: headers() });
    expect(answer.status).toBe(200);
    return await answer.json() as { receiptUsage?: Record<string, never> };
  };
  const rows = async (runId: string) => (await db.runModelCost.findMany({ where: { runId } }))
    .map(r => [r.stepId === null ? "manager" : "step", r.model, r.costUsd.toFixed(6)]).sort();

  it("W1: covers and matches two models, and the open stream shows it before it ends", async () => {
    let release!: () => void;
    const gate = new Promise<void>(done => { release = done; });
    wire.answer = async () => { await gate; return { content: "done" }; };
    const runId = await start();
    const stream = await http(`${base}/runs/${runId}/stream`, { headers: headers() });
    expect(stream.status).toBe(200);
    release();
    const frames = (await stream.text()).split("\n\n");
    await finish(runId);
    const receipts = frames.filter(f => f.startsWith("event: run-receipts")).map(f => JSON.parse(f.split("data: ")[1]));
    const body = await detail(runId);
    expect(body.receiptUsage).toMatchObject({
      coverage: { heldCalls: 2, pending: 0, outsideMicroUsd: "0", covered: true },
      match: { status: "matched", settledMicroUsd: "5800", runRecordedMicroUsd: "5800" },
      causes: { status: "none", modelStatus: "matched", manager: null },
    });
    expect(await rows(runId)).toEqual([["step", LARGE, "0.004000"], ["step", SMALL, "0.001800"]].sort());
    expect(frames.some(f => f.startsWith("event: done"))).toBe(true);
    expect(receipts.at(-1)).toEqual(body.receiptUsage);
  }, LONG);

  it("W2: gives the manager its own figure beside the run-level one", async () => {
    await shape([{ name: "w", agentRole: "small", order: 0 }], agents.large);
    wire.answer = (body: Body) => body.model === LARGE && !body.messages.some(m => m.role === "tool")
      ? { content: "", tool_calls: [{ id: "d1", type: "function", function: { name: "delegate", arguments: JSON.stringify({ agentId: agents.small, task: "research" }) } }] }
      : { content: "done" };
    const runId = await start();
    await finish(runId);
    expect(wire.models).toEqual([LARGE, SMALL, LARGE]);
    expect(await rows(runId)).toEqual([["manager", LARGE, "0.008000"], ["step", SMALL, "0.001800"]]);
    expect((await detail(runId)).receiptUsage).toMatchObject({
      coverage: { outsideMicroUsd: "0", covered: true }, match: { status: "matched" },
      causes: { status: "none", modelStatus: "matched", manager: { agentId: agents.large, ownMicroUsd: "8000", runLevelMicroUsd: "8000" } },
    });
  }, LONG);

  it("W3: tells a model without a price apart from a recording error", async () => {
    const model = "unlisted-model";
    const config = await db.userAIConfig.findFirstOrThrow({ where: { tenantId: seed.tenantId } });
    await db.userAIConfig.update({ where: { id: config.id }, data: { model } });
    await db.agent.update({ where: { id: agents.large }, data: { model: "claude-other-provider" } }); // not this provider's: the stored default is used
    try {
      const runId = await start();
      await finish(runId);
      expect(wire.models).toEqual([SMALL, model]);
      expect((await detail(runId)).receiptUsage).toMatchObject({
        coverage: { heldCalls: 1, unpricedCalls: 1, covered: false },
        causes: { status: "expected", unexplainedMicroUsd: "0", toolMicroUsd: "0", modelStatus: "differs" },
      });
    } finally {
      await db.userAIConfig.update({ where: { id: config.id }, data: { model: SMALL } });
      await db.agent.update({ where: { id: agents.large }, data: { model: LARGE } });
    }
  }, LONG);

  it("W4: shows a cost that never reached the step as unexplained", async () => {
    const runId = await start();
    await finish(runId);
    // The write that recorded the second step's cost is lost, on the step and on the run.
    const step = await db.runStep.findFirstOrThrow({ where: { runId, agentId: agents.large } });
    await db.runStep.update({ where: { id: step.id }, data: { costUsd: "0" } });
    await db.run.update({ where: { id: runId }, data: { costUsd: "0.0018" } });
    expect((await detail(runId)).receiptUsage).toMatchObject({
      match: { status: "differs" }, causes: { status: "unexplained", unexplainedMicroUsd: "4000", modelStatus: "differs" },
    });
  }, LONG);

  it("W5: writes and shows nothing with the switch off", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    const runId = await start();
    await finish(runId);
    expect(await rows(runId)).toEqual([]);
    expect(await detail(runId)).not.toHaveProperty("receiptUsage");
    // Read later with the switch on: the per-model part is unknown, never matched.
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    expect((await detail(runId)).receiptUsage).toMatchObject({ match: { status: "matched" }, causes: { status: "none", modelStatus: "unknown" } });
  }, LONG);
});
