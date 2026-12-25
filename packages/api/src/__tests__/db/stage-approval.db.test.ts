/**
 * AJS-09, a person's approval as a gate before a stage, with MILESTONE_EVIDENCE_GATE ON: the real run, approval and
 * pipeline routes over HTTP, the real queue and worker, executor and agent loop on a real Postgres, and the real verifier
 * script. Stand-ins: the socket to the provider, the push, the seats that were bought and the place of the verifier's
 * directory. Runs as the schema owner and as aicos_app.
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
const seats = vi.hoisted(() => ({ active: [] as string[] }));
vi.mock("../../modules/team-seats/store", async original => ({
  ...await original<typeof import("../../modules/team-seats/store")>(),
  readSeats: async () => ({ match: { tier: "TEAM", active: seats.active }, capacity: 1 }),
}));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const LONG = 120_000;
type Answer = { status: number; body: Record<string, any> };
type Who = { userId: string; tenantId: string; role: string };
const gate = { approveBefore: true };
const first = { name: "design", agentRole: "writer", order: 0, config: gate };
const design = { name: "design", agentRole: "writer", order: 0 };
const deliver = { name: "deliver", agentRole: "writer", order: 1, config: gate };

describe.skipIf(!hasTestDb || !TEST_REDIS_URL)("AJS-09 a person approves before a stage, switch on", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let server: Server;
  let base: string;
  let admin: Who, second: Who, outsider: Who, stranger: Who, reader: Who;
  let publish: (dir: string, args: string[], verifier: string) => Promise<string | undefined>;
  let closeWorkers: (() => Promise<void>) | undefined;
  let releaseLock: (() => Promise<void>) | undefined;

  const call = async (method: string, path: string, body?: unknown, who: Who = admin): Promise<Answer> => {
    const answer = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign(who, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  const plan = (steps: unknown[], more: object = {}) => db.pipeline.update({ where: { id: seed.pipelineId },
    data: { steps: steps as never, pipelineType: "SEQUENTIAL", managerAgentId: null, ...more } });
  const start = async () => {
    wire.calls = 0;
    const r = await call("POST", `/pipelines/${seed.pipelineId}/run`, {});
    expect(r.status, JSON.stringify(r.body)).toBeLessThan(300);
    return r.body.id as string;
  };
  const run = (id: string) => db.run.findUniqueOrThrow({ where: { id }, include: { steps: { orderBy: { createdAt: "asc" } } } });
  const events = async (id: string) => (await import("../../lib/runEvents")).getBufferedRunEvents(id) as Promise<Array<Record<string, any>>>;
  const until = async <T>(read: () => Promise<T | null | undefined | false>, what: string): Promise<T> => {
    for (const end = Date.now() + 30_000; ;) {
      const v = await read();
      if (v) return v;
      if (Date.now() > end) throw new Error(`timeout waiting for ${what}`);
      await new Promise(r => setTimeout(r, 50));
    }
  };
  const cards = (id: string) => db.approval.findMany({ where: { runId: id }, orderBy: { createdAt: "asc" } });
  /** The n-th time the worker left the run waiting for a person. The event is the last thing it does. */
  const asked = (id: string, n = 1) => until(async () =>
    (await events(id)).filter(e => e.type === "RUN_STATUS" && e.status === "WAITING_APPROVAL").length >= n && cards(id), `question ${n}`);
  const ends = (id: string, type: string) => until(async () => (await events(id)).find(e => e.type === type), type);
  const decide = (id: string, decision = "APPROVED", who?: Who) => call("POST", `/approvals/${id}/decide`, { decision }, who);
  const person = async (tenantId: string, role: "ADMIN" | "MEMBER", companyId: string): Promise<Who> => {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, name: "Test Person", role, email: `${userId}@example.invalid` } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: role === "ADMIN" ? "OWNER" : "MEMBER" } });
    return { userId, tenantId, role };
  };

  beforeAll(async () => {
    releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!, 600_000);
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    place.dir = await mkdtemp(join(tmpdir(), "ajs09s-"));
    ({ publish } = await import("../../../../../scripts/milestone-verification.mjs" as string));
    db = makeClient();
    seed = await seedTenant(db, "ajs09s");
    other = await seedTenant(db, "ajs09o");
    const { tenantId, companyId } = seed;
    admin = await person(tenantId, "ADMIN", companyId);
    second = await person(tenantId, "ADMIN", companyId);
    reader = await person(tenantId, "MEMBER", companyId);
    outsider = await person(other.tenantId, "ADMIN", other.companyId);
    // Same workspace, a member of another company only.
    const company = await db.company.create({ data: { tenantId, name: "Other company", slug: `other-${randomUUID()}` } });
    stranger = await person(tenantId, "ADMIN", company.id);
    await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "t", tools: [], autonomy: "AUTONOMOUS" } });
    const { encryptForTenant } = await import("../../lib/encryption");
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encryptForTenant(randomUUID(), tenantId) } });
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { runRouter } = await import("../../modules/run/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    const { authMiddleware } = await import("../../middleware/auth");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use("/approvals", authMiddleware, approvalRouter);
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
    if (seed && other) await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
    if (place.dir) await rm(place.dir, { recursive: true, force: true });
    await releaseLock?.();
    vi.unstubAllEnvs();
  }, LONG);

  it("S1 the plan, then the delivery: nothing runs before each approval, and one approval opens one stage once", async () => {
    const draft = await db.draft.create({ data: { companyId: seed.companyId, type: "EMAIL", title: "Unrelated draft", content: "of another run" } });
    await plan([first, deliver, { name: "notify", agentRole: "writer", order: 1 }]);
    const id = await start();
    const one = await asked(id);
    expect(one).toHaveLength(1);
    expect(one[0]).toMatchObject({ type: "SPEND", status: "PENDING", tenantId: seed.tenantId, description: "Plan needs your approval before it starts: design",
      metadata: { gate: "step", stage: { number: 1, of: 2, steps: ["design"] } }, actionHash: expect.any(String), expiresAt: expect.any(Date) });
    expect((await run(id)).steps).toEqual([]);
    expect(wire.calls).toBe(0);
    const inbox = JSON.stringify((await call("GET", "/approvals")).body);
    expect(inbox).toContain(one[0]!.id);
    expect(inbox).not.toContain(draft.title);

    expect((await decide(one[0]!.id)).status).toBe(200);
    const two = await asked(id, 2);
    expect(two).toHaveLength(2);
    expect(two[1]).toMatchObject({ status: "PENDING", description: "Delivery needs your approval: deliver, notify",
      metadata: { stage: { number: 2, of: 2, steps: ["deliver", "notify"] } } });
    expect((await run(id)).steps.map(s => [s.name, s.status])).toEqual([["design", "COMPLETED"]]);
    expect(wire.calls).toBe(1);
    expect((await decide(two[1]!.id, "APPROVED", second)).status).toBe(200);
    await ends(id, "RUN_COMPLETED");
    expect((await run(id)).steps.map(s => s.name).sort()).toEqual(["deliver", "design", "notify"]);
    expect(wire.calls).toBe(3);
    const done = await cards(id);
    expect(done.map(c => [c.status, !!c.consumedAt])).toEqual([["APPROVED", true], ["APPROVED", true]]);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: { in: done.map(c => c.id) }, action: "approval.consumed" } })).toBe(2);
  }, LONG);

  it("S2 a refusal ends the run; a second answer is not taken", async () => {
    await plan([first, deliver]);
    const id = await start();
    const [card] = await asked(id);
    expect((await decide(card!.id, "REJECTED")).status).toBe(200);
    expect(await run(id)).toMatchObject({ status: "CANCELLED", steps: [] });
    expect((await decide(card!.id)).status).toBe(409);
    expect(wire.calls).toBe(0);
  }, LONG);

  it("S3 an expired question cannot be approved", async () => {
    await plan([first]);
    const id = await start();
    const [card] = await asked(id);
    await db.approval.update({ where: { id: card!.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await decide(card!.id)).toMatchObject({ status: 409, body: { error: expect.stringMatching(/expired/i) } });
    expect(await run(id)).toMatchObject({ status: "WAITING_APPROVAL", steps: [] });
    expect(wire.calls).toBe(0);
    expect((await call("POST", `/runs/${id}/stop`)).status).toBeLessThan(300);
  }, LONG);

  it("S4 a plan that changed makes the approval void", async () => {
    await plan([design, deliver]);
    const id = await start();
    const [card] = await asked(id);
    await plan([design, { ...deliver, config: { ...gate, prompt: "something else" } }]);
    expect((await decide(card!.id)).status).toBe(200);
    expect(await ends(id, "RUN_FAILED")).toMatchObject({ error: expect.stringContaining("changed while the run was in progress") });
    expect((await run(id)).steps.map(s => s.name)).toEqual(["design"]);
    expect((await cards(id))[0]).toMatchObject({ status: "APPROVED", consumedAt: null });
    expect(wire.calls).toBe(1);

    // Taking the gate out of the plan does not open the stage either.
    await plan([design, deliver]);
    const next = await start();
    const [open] = await asked(next);
    await plan([design, { ...deliver, config: {} }]);
    await decide(open!.id);
    await ends(next, "RUN_FAILED");
    expect((await run(next)).steps).toHaveLength(1);
  }, LONG);

  it("S5 an agent or an earlier result that changed after the question is asked about again", async () => {
    await plan([design, deliver]);
    const id = await start();
    const [card] = await asked(id);
    const agent = await db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "writer" } });
    await db.agent.update({ where: { id: agent.id }, data: { systemPrompt: "changed" } });
    await decide(card!.id);
    const two = await asked(id, 2);
    expect(two.map(c => [c.status, c.consumedAt])).toEqual([["APPROVED", null], ["PENDING", null]]);
    expect(two[1]!.actionHash).not.toBe(two[0]!.actionHash);
    await db.runStep.updateMany({ where: { runId: id }, data: { output: { text: "another result" } } });
    await decide(two[1]!.id);
    const three = await asked(id, 3);
    expect(wire.calls).toBe(1);
    await decide(three[2]!.id);
    await ends(id, "RUN_COMPLETED");
    expect(wire.calls).toBe(2);
  }, LONG);

  it("S6 only a member of the company who may decide can answer; deciding needs no seat, starting does", async () => {
    await plan([first]);
    const id = await start();
    const [card] = await asked(id);
    expect((await decide(card!.id, "APPROVED", outsider)).status).toBe(404);
    expect((await decide(card!.id, "APPROVED", stranger)).status).toBe(404);
    expect((await decide(card!.id, "APPROVED", reader)).status).toBe(403);
    expect((await cards(id))[0]!.status).toBe("PENDING");
    vi.stubEnv("TEAM_SEATS", "true");
    seats.active = [admin.userId];
    try {
      // entitlement-match.md: stopping, pausing and deciding approvals stay open without a seat. The other ways to go on do not.
      for (const path of [`/runs/${id}/resume`, `/pipelines/${seed.pipelineId}/run`]) {
        expect(await call("POST", path, {}, second)).toMatchObject({ status: 403, body: { code: "SEAT_REQUIRED" } });
      }
      expect((await call("POST", `/runs/${id}/resume`)).status).toBe(409); // with a seat, but the question is open
      expect((await decide(card!.id, "APPROVED", second)).status).toBe(200);
    } finally { vi.stubEnv("TEAM_SEATS", ""); }
    await ends(id, "RUN_COMPLETED");
    expect((await cards(id))[0]).toMatchObject({ decidedBy: second.userId });
  }, LONG);

  it("S7 Stop while it waits closes the question", async () => {
    await plan([first]);
    const id = await start();
    const [card] = await asked(id);
    expect((await call("POST", `/runs/${id}/stop`)).status).toBeLessThan(300);
    expect((await decide(card!.id)).status).toBe(409);
    expect(await run(id)).toMatchObject({ status: "CANCELLED", steps: [] });
    expect((await cards(id)).map(c => c.status)).not.toContain("PENDING");
    expect(wire.calls).toBe(0);
  }, LONG);

  it("S8 two approvals at the same moment: one counts and the stage runs once", async () => {
    await plan([first]);
    const id = await start();
    const [card] = await asked(id);
    const answers = await Promise.all([decide(card!.id), decide(card!.id, "APPROVED", second)]);
    expect(answers.map(a => a.status).sort()).toEqual([200, 409]);
    await ends(id, "RUN_COMPLETED");
    expect((await run(id)).steps).toHaveLength(1);
    expect(await cards(id)).toHaveLength(1);
    expect(wire.calls).toBe(1);
  }, LONG);

  it("S9 two workers at the same stage ask once and open it with the same approval; another attempt asks again", async () => {
    const { passStageApproval } = await import("../../modules/pipeline/stage-approval");
    const steps = [first];
    await plan(steps);
    const { id } = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "RUNNING", input: {} } });
    const pass = () => passStageApproval({ tenantId: seed.tenantId, runId: id, firstIndex: 0, steps });
    expect((await Promise.all([pass(), pass()])).map(r => r.kind).sort()).toEqual(["stopped", "waiting"]);
    const asks = await cards(id);
    expect(asks).toHaveLength(1);
    await db.approval.update({ where: { id: asks[0]!.id }, data: { status: "APPROVED", decidedAt: new Date(), decidedBy: admin.userId } });
    await db.run.update({ where: { id }, data: { status: "RUNNING", state: null } });
    expect((await Promise.all([pass(), pass()])).map(r => r.kind)).toEqual(["open", "open"]);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: asks[0]!.id, action: "approval.consumed" } })).toBe(1);
    // Another tenant's call does not see the run.
    expect(await passStageApproval({ tenantId: other.tenantId, runId: id, firstIndex: 0, steps })).toEqual({ kind: "stopped" });
    // A recovery after a crash is the same attempt; a retry by a person is another one.
    await db.run.update({ where: { id }, data: { retryCount: 1 } });
    expect((await pass()).kind).toBe("open");
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: admin.userId, action: "run.retry", resource: "run", resourceId: id } });
    expect((await pass()).kind).toBe("waiting");
    expect(await cards(id)).toHaveLength(2);
  }, LONG);

  it("S9 b (APPROVALS_WAIT) a stage that was opened stays open while a question inside it waits for days", async () => {
    vi.stubEnv("APPROVALS_WAIT", "true");
    try {
      const { passStageApproval } = await import("../../modules/pipeline/stage-approval");
      const steps = [first];
      await plan(steps);
      const { id } = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "RUNNING", input: {} } });
      const pass = () => passStageApproval({ tenantId: seed.tenantId, runId: id, firstIndex: 0, steps });
      expect((await pass()).kind).toBe("waiting");
      const [card] = await cards(id);
      await db.approval.update({ where: { id: card!.id }, data: { status: "APPROVED", decidedAt: new Date(), decidedBy: admin.userId, expiresAt: new Date(Date.now() + 60_000) } });
      await db.run.update({ where: { id }, data: { status: "RUNNING", state: null } });
      expect((await pass()).kind).toBe("open");
      const days = new Date(Date.now() - 3 * 24 * 60 * 60_000);
      await db.approval.update({ where: { id: card!.id }, data: { decidedAt: days, consumedAt: days, expiresAt: days } });
      expect((await pass()).kind).toBe("open");
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: admin.userId, action: "run.retry", resource: "run", resourceId: id } });
      expect((await pass()).kind).toBe("waiting");
    } finally { vi.stubEnv("APPROVALS_WAIT", "false"); }
  }, LONG);

  it("S10 the evidence of the milestone comes first, then the question; the run says what it waits for", async () => {
    await plan([{ ...design, config: { milestone: true } }, deliver]);
    const id = await start();
    await until(async () => (await events(id)).some(e => e.type === "RUN_STATUS" && e.status === "PAUSED"), "milestone");
    expect(await cards(id)).toEqual([]);
    const shown = await call("GET", `/runs/${id}`);
    expect(shown.body.waitingFor).toEqual({ kind: "milestone", name: "design" });
    const snapshot = join(place.dir, "run.json"), proof = join(place.dir, "proof.txt");
    await writeFile(snapshot, JSON.stringify(shown.body));
    await writeFile(proof, "checked");
    await publish(place.dir, ["pass", seed.tenantId, seed.companyId, id, "0", snapshot, proof], "outside-verifier");
    expect((await call("POST", `/runs/${id}/resume`)).status).toBe(200);
    const [card] = await asked(id);
    expect((await call("GET", `/runs/${id}`)).body.waitingFor).toBeUndefined();
    await decide(card!.id);
    await ends(id, "RUN_COMPLETED");
    const last = (await run(id)).steps.find(s => s.name === "deliver")!;
    await db.runStep.update({ where: { id: last.id }, data: { status: "ROLLED_BACK" } });
    expect(await call("POST", `/runs/steps/${last.id}/rerun`, {})).toMatchObject({ status: 409, body: { code: "stage_approval_requires_retry" } });
    expect(await cards(id)).toHaveLength(1);
    expect(wire.calls).toBe(2);
  }, LONG);

  it("S11 what is saved is what is checked: true or false, in a pipeline with an order", async () => {
    const save = (steps: unknown[], who?: Who) => call("PATCH", `/pipelines/${seed.pipelineId}`, { steps }, who);
    await plan([design]);
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body.stageGates).toBe(true);
    expect((await save([{ ...design, config: { milestone: true, approveBefore: true, needsApproval: true } }])).status).toBe(200);
    expect((await save([{ ...design, config: { milestone: false } }])).status).toBe(200);
    for (const config of [{ milestone: "yes" }, { approveBefore: 1 }]) {
      expect(await save([{ ...design, config }])).toMatchObject({ status: 422, body: { code: "stage_gate_invalid" } });
    }
    await plan([design], { pipelineType: "HIERARCHICAL" });
    expect(await save([deliver])).toMatchObject({ status: 422, body: { code: "stage_gate_needs_order" } });
    await plan([design]);
    expect((await save([deliver], stranger)).status).toBe(404);
  }, LONG);

  it("S12 switch off: nothing is asked, shown or refused, also for odd stored data", async () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "");
    try {
      await plan([first, { ...deliver, config: "approveBefore" }, { ...deliver, order: 2 }]);
      expect("stageGates" in (await call("GET", `/pipelines/${seed.pipelineId}`)).body).toBe(false);
      const id = await start();
      await ends(id, "RUN_COMPLETED");
      expect(await cards(id)).toEqual([]);
      expect((await run(id)).steps).toHaveLength(3);
      expect("waitingFor" in (await call("GET", `/runs/${id}`)).body).toBe(false);
      expect((await call("PATCH", `/pipelines/${seed.pipelineId}`, { steps: [{ ...design, config: { approveBefore: "later" } }] })).status).toBe(200);
    } finally { vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true"); }
  }, LONG);
});
