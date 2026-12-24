/**
 * AJS-09, the whole path with MILESTONE_EVIDENCE_GATE ON: the real run, resume, detail and rerun routes over HTTP, the
 * real queue and worker (processRun), executor, agent loop and provider client on a real Postgres, and the real verifier
 * script. Stand-ins: the socket to the provider, the push, and the place of the verifier's directory (a temporary one).
 * Runs as the schema owner and as aicos_app.
 *
 *   M1  milestone done, no record: the run waits as PAUSED; resume without a record waits again and asks no model;
 *       the verifier's record and a resume finish the run, the milestone step is not repeated; a rerun after the record was
 *       taken back is refused and leaves the finished run alone
 *   M2  two steps of the later stage wait together and continue together
 *   M3  a plan changed while the run waits ends it, it does not wait again
 *   M5  a schedule starts nothing while a run waits, and starts again when that run is stopped; the live stream of a run
 *       that was tried again does not end with the end of the earlier try
 *   M4  a manager run says how it ended: refused for its milestone, completed without one
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const place = vi.hoisted(() => ({ dir: "" }));
vi.mock("node:fs/promises", async original => {
  const real = await original<typeof import("node:fs/promises")>();
  const mounted = "/run/braavolabs/milestone-verification/";
  return { ...real, readFile: (path: unknown, ...rest: unknown[]) => (real.readFile as (...a: unknown[]) => Promise<unknown>)(
    typeof path === "string" && path.startsWith(mounted) ? place.dir + "/" + path.slice(mounted.length) : path, ...rest) };
});
const wire = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    wire.calls += 1;
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    return new Response(JSON.stringify({ model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
vi.mock("../../services/push", () => ({ notifyTenantUsers: async () => undefined }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 120_000;
type Answer = { status: number; body: Record<string, any> };
const milestone = { name: "design", agentRole: "writer", order: 0, config: { milestone: true } };
const build = { name: "build", agentRole: "writer", order: 1 };

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("AJS-09 the whole path of a milestone, switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let server: Server;
  let base: string;
  let userId: string;
  let agentId: string;
  let publish: (dir: string, args: string[], verifier: string) => Promise<string | undefined>;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;

  const call = async (method: string, path: string, body?: unknown): Promise<Answer> => {
    const answer = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  const plan = (steps: unknown[], more: object = {}) => db.pipeline.update({ where: { id: seed.pipelineId },
    data: { steps: steps as never, pipelineType: "SEQUENTIAL", managerAgentId: null, ...more } });
  const start = async () => {
    const r = await call("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body.id as string;
  };
  const run = (id: string) => db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { createdAt: "asc" } } } });
  const events = async (id: string) => (await import("../../lib/runEvents")).getBufferedRunEvents(id) as Promise<Array<Record<string, any>>>;
  const until = async <T>(read: () => Promise<T | null | undefined | false>, what: string): Promise<T> => {
    for (const end = Date.now() + 60_000; ;) {
      const v = await read();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise(r => setTimeout(r, 50));
    }
  };
  /** The n-th time the worker left the run waiting. The event is the last thing it does. */
  const waits = (id: string, n: number) => until(async () =>
    (await events(id)).filter(e => e.type === "RUN_STATUS" && e.status === "PAUSED").length >= n && run(id), `wait ${n}`);
  const ends = (id: string, type: string) => until(async () => (await events(id)).find(e => e.type === type), type);
  const missing = (id: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: id, action: "run.milestone_evidence_missing" } });
  /** The verifier reads the run as the API shows it and publishes on its own host. */
  const verify = async (id: string) => {
    const snapshot = join(place.dir, "run.json"), proof = join(place.dir, "proof.txt");
    await writeFile(snapshot, JSON.stringify((await call("GET", `/runs/${id}`)).body));
    await writeFile(proof, "checked");
    await publish(place.dir, ["pass", seed.tenantId, seed.companyId, id, "0", snapshot, proof], "outside-verifier");
  };

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    place.dir = await mkdtemp(join(tmpdir(), "ajs09-"));
    ({ publish } = await import("../../../../../scripts/milestone-verification.mjs" as string));
    db = makeClient();
    seed = await seedTenant(db, "ajs09w");
    const { tenantId, companyId } = seed;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, name: "Test Admin", role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    ({ id: agentId } = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "t", tools: [], autonomy: "AUTONOMOUS" } }));
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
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
  }, LONG);
  afterAll(async () => {
    await closeWorkers?.().catch(() => undefined);
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (seed) await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
    if (place.dir) await rm(place.dir, { recursive: true, force: true });
    await releaseLock?.();
    vi.unstubAllEnvs();
  }, LONG);

  it("M1 waits for the record, twice, then finishes; a rerun without the record is refused", async () => {
    await plan([milestone, build]);
    wire.calls = 0;
    const id = await start();
    const first = await waits(id, 1);
    expect(first).toMatchObject({ status: "PAUSED", completedAt: null, error: null });
    expect(first.steps.map(s => [s.name, s.status])).toEqual([["design", "COMPLETED"]]);
    expect(wire.calls).toBe(1);
    expect((await events(id)).find(e => e.type === "RUN_STATUS")).toMatchObject({ status: "PAUSED", reason: expect.stringContaining('Milestone "design"') });
    expect((await missing(id)).map(r => r.details)).toEqual([{ stepIndex: 1, stepName: "build", parked: true, milestone: "design" }]);

    expect((await call("POST", `/runs/${id}/resume`)).status).toBe(200);
    expect((await waits(id, 2)).steps).toHaveLength(1);
    expect(wire.calls).toBe(1);

    await verify(id);
    expect((await call("POST", `/runs/${id}/resume`)).status).toBe(200);
    await ends(id, "RUN_COMPLETED");
    const finished = await run(id);
    expect(finished).toMatchObject({ status: "COMPLETED", error: null });
    expect(finished.steps.map(s => [s.name, s.status])).toEqual([["design", "COMPLETED"], ["build", "COMPLETED"]]);
    expect(wire.calls).toBe(2);

    await publish(place.dir, ["revoke", seed.tenantId, seed.companyId, id, "0"], "outside-verifier");
    const later = finished.steps.find(s => s.name === "build")!;
    // Taken back, so it may be done again: only a failed or rolled back step can be rerun.
    await db.runStep.update({ where: { id: later.id }, data: { status: "ROLLED_BACK" } });
    const rerun = await call("POST", `/runs/steps/${later.id}/rerun`, {});
    expect(rerun, JSON.stringify(rerun.body)).toMatchObject({ status: 200, body: { status: "FAILED", reasoning: expect.stringContaining('Milestone "design"') } });
    expect((await run(id)).status).toBe("COMPLETED");
    expect(wire.calls).toBe(2);
  }, LONG);

  it("M2 the steps of one later stage wait and continue together", async () => {
    await plan([milestone, build, { name: "docs", agentRole: "writer", order: 1 }]);
    wire.calls = 0;
    const id = await start();
    const parked = await waits(id, 1);
    expect(parked).toMatchObject({ status: "PAUSED", completedAt: null });
    expect(parked.steps).toHaveLength(1);
    expect((await missing(id)).map(r => (r.details as { parked?: boolean }).parked)).toEqual([true, true]);
    await verify(id);
    await call("POST", `/runs/${id}/resume`);
    await ends(id, "RUN_COMPLETED");
    expect((await run(id)).steps.map(s => s.name).sort()).toEqual(["build", "design", "docs"]);
    expect(wire.calls).toBe(3);
  }, LONG);

  it("M3 a plan that changed while the run waited ends the run", async () => {
    await plan([milestone, build]);
    const id = await start();
    await waits(id, 1);
    await plan([{ ...milestone, config: {} }, build]);
    await call("POST", `/runs/${id}/resume`);
    expect(await ends(id, "RUN_FAILED")).toMatchObject({ error: expect.stringContaining("changed while the run was in progress") });
    expect(await run(id)).toMatchObject({ status: "FAILED", completedAt: expect.any(Date) });
  }, LONG);

  it("M5 a schedule does not pay for the first stage again while a run waits", async () => {
    await plan([milestone, build], { trigger: "SCHEDULED", schedule: "0 * * * *", enabled: true });
    wire.calls = 0;
    const id = await start();
    await waits(id, 1);
    const { processScheduledTick } = await import("../../modules/pipeline/runner");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    let slot = Date.now();
    const tick = () => runWithoutTenant("test:ajs-09", () => processScheduledTick(
      { name: "scheduled-run", data: { pipelineId: seed.pipelineId }, timestamp: (slot += 60_000), opts: { delay: 0 } } as never));
    const count = () => db.run.count({ where: { tenantId: seed.tenantId, pipelineId: seed.pipelineId } });
    const before = await count();
    await tick();
    expect(await count()).toBe(before);
    expect(wire.calls).toBe(1);
    expect(await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, resourceId: seed.pipelineId,
      details: { path: ["reason"], equals: "waiting_milestone" } } })).not.toBeNull();
    expect((await call("POST", `/runs/${id}/stop`)).status).toBeLessThan(300);
    await tick();
    expect(await count()).toBe(before + 1);
    const next = await db.run.findFirstOrThrow({ where: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, trigger: "scheduled" } });
    await waits(next.id, 1);
    await plan([milestone, build], { trigger: "MANUAL", schedule: null });
  }, LONG);

  it("M5 the stream of a run that started again is not ended by its earlier end", async () => {
    const { publishRunEvent } = await import("../../lib/runEvents");
    const { id } = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "RUNNING", input: {} } });
    await publishRunEvent(id, { type: "RUN_FAILED", error: "earlier try", costUsd: 0 } as never);
    await publishRunEvent(id, { type: "RUN_STARTED" } as never);
    const { redis } = await import("../../lib/redis");
    expect(await redis.ttl(`run:events:seq:${id}`)).toBeGreaterThan(24 * 3600);
    const stop = new AbortController();
    const answer = await fetch(`${base}/runs/${id}/stream`, { signal: stop.signal, headers: {
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    const reader = answer.body!.getReader();
    let text = "", ended = false;
    const read = (async () => { for (;;) { const r = await reader.read(); if (r.done) { ended = true; return; } text += Buffer.from(r.value).toString(); } })().catch(() => undefined);
    await until(async () => text.includes("RUN_STARTED"), "replay");
    await new Promise(r => setTimeout(r, 500));
    expect(ended).toBe(false);
    expect(text).not.toContain("RUN_FAILED");
    await publishRunEvent(id, { type: "RUN_FAILED", error: "this try", costUsd: 0 } as never);
    await until(async () => text.includes("this try"), "live end");
    stop.abort();
    await read;
  }, LONG);

  it("M4 a manager run says how it ended", async () => {
    await plan([milestone], { pipelineType: "HIERARCHICAL", managerAgentId: agentId });
    wire.calls = 0;
    const refused = await start();
    expect(await ends(refused, "RUN_FAILED")).toMatchObject({ error: expect.stringContaining("Milestone evidence cannot be enforced") });
    expect((await run(refused)).status).toBe("FAILED");
    expect(wire.calls).toBe(0);
    await plan([build], { pipelineType: "HIERARCHICAL", managerAgentId: agentId });
    const fine = await start();
    await ends(fine, "RUN_COMPLETED");
    expect((await run(fine)).status).toBe("COMPLETED");
    for (const id of [refused, fine]) {
      expect((await events(id)).filter(e => e.type === "RUN_COMPLETED" || e.type === "RUN_FAILED")).toHaveLength(1);
    }
  }, LONG);
});
