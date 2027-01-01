import { randomBytes, randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Prisma } from "@prisma/client";
import express from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "../../../__tests__/db/db-harness";
import type { AnswerStatus } from "../proposal-end";

bindEnvToTestDb();

// BIL-08: the page of a run lists what its steps did on a computer. The real route on a real database; the rows are the ones
// computer-proposal.ts writes (computer-proposal.db.test.ts holds the lines against the whole path). Only the sign-in is replaced.
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined), notifyUser: vi.fn() }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../middleware/auth", async original => {
  const { runWithTenant } = await import("../../../lib/tenant-context");
  return { ...(await original<object>()), authMiddleware: (req: any, _res: unknown, next: () => void) => {
    req.auth = { tenantId: req.headers["x-tenant"], userId: req.headers["x-user"], role: "ADMIN" };
    void runWithTenant(req.auth.tenantId, async () => next());
  } };
});

type Person = { tenantId: string; userId: string };
const app = "com.apple.Notes";
// Thirteen digits in a row: a part of a random id has twelve at most, so none can hold them by chance.
const point = 1234123412341, turn = 4321432143214;
const typed = "Hello wörld 👋\r\nsecond line";
const effect = (op: string, value: string, x: number | null = null) => ({ kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app, op, x, y: x, value, pngSha256: null });

describe.skipIf(!hasTestDb)("the computer steps of a run", () => {
  const db = makeClient();
  let server: Server;
  let base: string;
  let seed: Seed;
  let other: Seed;
  let member: Person;
  let colleague: Person;
  let stranger: Person;
  let runId: string;
  let texts: Record<AnswerStatus, string>;
  let clock = 0;

  const person = async (tenantId: string, companyId: string): Promise<Person> => {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "MEMBER" } });
    return { tenantId, userId };
  };
  const read = async (id = runId, who = member) => {
    const r = await fetch(`${base}/runs/${id}`, { headers: { "x-tenant": who.tenantId, "x-user": who.userId } });
    const text = await r.text();
    return { status: r.status, text, cache: r.headers.get("cache-control"), body: JSON.parse(text) as { computerSteps?: { steps: Record<string, unknown>[]; cut?: true } } };
  };
  const lines = async (id = runId) => (await read(id)).body.computerSteps?.steps;

  /** One request of an agent, as the server stores it. `said`: the words its step ended with; null: it is still open. */
  async function asked(input: object, said: string | null, over: { parent?: string; at?: Seed; sight?: "picture" | "open"; run?: Partial<Prisma.RunUncheckedCreateInput>; first?: object } = {}) {
    const at = over.at ?? seed;
    const id = `pca_${randomUUID()}`;
    const createdAt = new Date(Date.UTC(2026, 11, 31, 10) + ++clock * 1000);
    const status = said === null ? "RUNNING" as const : "COMPLETED" as const;
    const marker = { v: 1, parentRunId: over.parent ?? runId, parentStepId: "s", parentAttemptMs: 1, computerId: randomUUID(), window: "Private window",
      ...(over.sight ? { sight: over.sight } : {}) };
    await db.run.create({ data: { id, tenantId: at.tenantId, workspaceId: at.companyId, pipelineId: at.pipelineId, ownerUserId: at === seed ? member.userId : null, trigger: "manual",
      status, input: { computerAction: marker }, createdAt, deadline: new Date(Date.now() + 600_000), completedAt: said === null ? null : new Date(createdAt.getTime() + 500), ...over.run } });
    const steps = [...(over.first ? [{ input: over.first, reasoning: "The owner approved this point on the picture.", status: "COMPLETED" as const }] : []), { input, reasoning: said ?? "It waits.", status }];
    let stepId = "";
    for (const [stepIndex, s] of steps.entries()) stepId = (await db.runStep.create({ data: { runId: id, stepIndex, name: "write", ...s, input: s.input as Prisma.InputJsonObject, startedAt: createdAt } })).id;
    return { id, stepId };
  }
  const reported = async (a: { id: string; stepId: string }, outcome: "succeeded" | "failed", resultHash = randomBytes(32).toString("hex")) => {
    await db.executionAssignment.create({ data: { tenantId: seed.tenantId, userId: member.userId, runId: a.id, stepId: a.stepId, attempt: new Date(), sessionId: randomUUID(), revision: 1n,
      computerId: randomUUID(), connectionId: randomUUID(), sequence: 1n, expiresAt: new Date(), ended: true,
      effect: { create: { tenantId: seed.tenantId, effectHash: randomBytes(32).toString("hex"), dispatchedAt: new Date(), settledAt: new Date(), outcome, resultHash } } } });
  };

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL ?? process.env.REDIS_URL ?? "redis://127.0.0.1:6379");
    seed = await seedTenant(db, "bil08-a");
    other = await seedTenant(db, "bil08-b");
    const { id: second } = await db.company.create({ data: { tenantId: seed.tenantId, name: "Second", slug: `second-${seed.tenantId.slice(0, 8)}`, status: "ACTIVE" } });
    member = await person(seed.tenantId, seed.companyId);
    colleague = await person(seed.tenantId, second);
    stranger = await person(other.tenantId, other.companyId);
    texts = (await import("../proposal-end")).answers;
    const { runRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use("/runs", runRouter);
    web.use(errorHandler);
    server = await new Promise<Server>(r => { const s = web.listen(0, "127.0.0.1", () => r(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  beforeEach(async () => {
    vi.stubEnv("COMPUTER_ACTIONS", "true");
    runId = await seedRun(db, seed, "COMPLETED");
  });
  afterEach(() => { vi.stubEnv("COMPUTER_ACTIONS", "false"); });
  afterAll(async () => {
    server?.close();
    if (seed) await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it("lists kind, app, length of a text and the end of each, in order, and nothing of what was typed, pressed or named", async () => {
    await asked({ kind: "computer.picture", app, number: 1, provider: "anthropic" }, texts.looked, { sight: "picture" });
    await asked({ kind: "computer.open", app }, texts.open_declined, { sight: "open" });
    await asked({ ...effect("click", "281474976710001", point), approvalId: "approval-private", pngSha256: "b".repeat(64) }, texts.done, { first: { kind: "computer.look", app, x: point, y: point } });
    await asked(effect("type", typed), texts.sent);
    await asked(effect("key", "cmd+shift+4"), texts.failed);
    await asked(effect("scroll", `0,-${turn}`, point), texts.expired);
    const r = await read();
    const line = (kind: string, result: string, more = {}) => ({ id: expect.stringMatching(/^pca_/), step: "write", kind, app, at: expect.any(String), endedAt: expect.any(String), result, ...more });
    expect(r.body.computerSteps).toEqual({ steps: [line("look", "looked"), line("open", "declined"), line("click", "done"),
      line("type", "sent", { characters: 26 }), line("key", "failed"), line("scroll", "expired")] });
    expect(r.cache).toBe("private, no-store");
    for (const part of ["Hello", "second line", "cmd+shift", String(turn), String(point), "Private window", "b".repeat(64), "approval-private", "anthropic", "computerId"]) expect(r.text, part).not.toContain(part);
  });

  it("every way an action can end has its word", async () => {
    const own: Partial<Record<AnswerStatus, string>> = { done: "done", sent: "sent", failed: "failed", declined: "declined", look_declined: "declined", open_declined: "declined", expired: "expired",
      not_started: "not_started", unknown: "unknown", looked: "looked", opened: "opened", not_shown: "not_shown", no_picture: "no_picture" };
    const all = Object.keys(texts) as AnswerStatus[];
    // One text for two ends could not be told apart.
    expect(new Set(Object.values(texts)).size).toBe(all.length);
    for (const status of all) await asked(effect("scroll", "0,1", 1), texts[status]);
    expect((await lines())!.map(l => l.result)).toEqual(all.map(status => own[status] ?? "stopped"));
  });

  it("an open one waits; one whose process went away is not known, and a click that was not asked for yet was stopped", async () => {
    await asked(effect("key", "return"), null);
    await asked(effect("key", "return"), null, { run: { deadline: new Date(Date.now() - 1000) } });
    await asked(effect("key", "return"), null, { run: { status: "CANCELLED", completedAt: new Date() } });
    await asked({ kind: "computer.look", app, x: 1, y: 1 }, null, { run: { status: "CANCELLED", completedAt: new Date() } });
    // Words of another release.
    await asked({ kind: "computer.picture", app, number: 1, provider: "p" }, "A picture was made.", { sight: "picture" });
    expect((await lines())!.map(l => [l.kind, l.result, l.endedAt === null])).toEqual([["key", "waiting", true], ["key", "unknown", true], ["key", "unknown", false], ["click", "stopped", false],
      ["look", "unknown", false]]);
  });

  it("what the computer reported after the wait was over counts; an action its owner gave up stays not known", async () => {
    const { abandonedResultHash } = await import("../executor-contract");
    await reported(await asked(effect("key", "return"), texts.unknown), "succeeded");
    await reported(await asked(effect("key", "return"), texts.stopped), "failed");
    await reported(await asked(effect("key", "return"), texts.unknown), "failed", abandonedResultHash);
    await reported(await asked(effect("key", "return"), texts.done), "succeeded");
    await reported(await asked(effect("key", "return"), texts.not_started), "succeeded");
    await reported(await asked(effect("key", "return"), texts.expired), "succeeded");
    expect((await lines())!.map(l => l.result)).toEqual(["sent", "failed", "unknown", "done", "sent", "sent"]);
  });

  it("a run without computer steps answers as before, and so does every run while the switch is off", async () => {
    const without = await read();
    expect(without.status).toBe(200);
    expect(without.body).not.toHaveProperty("computerSteps");
    expect(without.cache).toBeNull();
    await asked(effect("type", typed), texts.sent);
    expect((await lines())!).toHaveLength(1);
    vi.stubEnv("COMPUTER_ACTIONS", "false");
    const off = await read();
    expect(off.body).not.toHaveProperty("computerSteps");
    expect(Object.keys(off.body)).toEqual(Object.keys(without.body));
  });

  it("only the steps of this run, and only for a member of its company", async () => {
    const elsewhere = await seedRun(db, seed, "COMPLETED");
    await asked(effect("type", typed), texts.sent);
    await asked(effect("key", "return"), texts.sent, { parent: elsewhere });
    // Rows that name this run, but lie in another workspace or in another pipeline.
    await asked(effect("scroll", "0,1", 1), texts.sent, { at: other });
    const pipeline = await db.pipeline.create({ data: { companyId: seed.companyId, name: "P2", trigger: "MANUAL", steps: [] } });
    await asked(effect("scroll", "0,1", 1), texts.sent, { at: { ...seed, pipelineId: pipeline.id } });
    await asked(effect("scroll", "0,1", 1), texts.sent, { at: { ...seed, tenantId: other.tenantId } });
    // An ordinary run whose input only looks like one.
    await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "COMPLETED",
      input: { computerAction: { v: 1, parentRunId: runId, parentStepId: "s", parentAttemptMs: 1, computerId: null, window: null } },
      steps: { create: { stepIndex: 0, name: "write", reasoning: "r", input: effect("key", "tab") } } } });
    expect((await lines())!.map(l => l.kind)).toEqual(["type"]);
    expect((await lines(elsewhere))!.map(l => l.kind)).toEqual(["key"]);
    for (const who of [colleague, stranger]) {
      const r = await read(runId, who);
      expect(r.status).toBe(404);
      expect(r.text).not.toContain(app);
    }
  });

  it("a very long list shows the newest and says that older ones are left out", async () => {
    const { maxLines } = await import("../computer-steps");
    const first = await asked(effect("type", "x"), texts.sent);
    const row = await db.run.findUniqueOrThrow({ where: { id: first.id } });
    const ids = Array.from({ length: maxLines - 1 }, () => `pca_${randomUUID()}`);
    await db.run.createMany({ data: ids.map((id, n) => ({ id, tenantId: row.tenantId, workspaceId: row.workspaceId, pipelineId: row.pipelineId, status: "COMPLETED" as const, input: row.input!,
      createdAt: new Date(row.createdAt.getTime() + (n + 1) * 10), completedAt: row.completedAt, deadline: row.deadline })) });
    await db.runStep.createMany({ data: ids.map(id => ({ runId: id, stepIndex: 0, name: "write", reasoning: texts.sent, input: effect("key", "return") })) });
    clock += maxLines;
    const full = (await read()).body.computerSteps!;
    expect([full.steps.length, full.cut, full.steps[0].kind]).toEqual([maxLines, undefined, "type"]);
    await asked(effect("scroll", "0,1", 1), texts.sent);
    const over = (await read()).body.computerSteps!;
    expect([over.steps.length, over.cut, over.steps[0].kind, over.steps.at(-1)!.kind]).toEqual([maxLines, true, "key", "scroll"]);
  });
});
