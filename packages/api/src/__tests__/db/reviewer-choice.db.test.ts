/**
 * EKP-08: a person chooses the reviewers of a step. The real pipeline routes over HTTP on a real Postgres, as the schema
 * owner and as the restricted runtime role. That a run is only signed by people who may still sign is proven where the
 * runner is tested (ordered-review tests); here: who is offered, what is refused when it is saved, restored or started.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const enqueued = vi.hoisted(() => [] as string[]);
vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: async (id: string) => { enqueued.push(id); return "job"; }, registerSchedule: async () => undefined, removeSchedule: async () => undefined,
}));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

type Role = "OWNER" | "ADMIN" | "MEMBER";
type Who = { userId: string; tenantId: string; role: Role };
type Answer = { status: number; body: Record<string, any> };

describe.skipIf(!hasTestDb)("EKP-08 choosing the reviewers of a step (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let server: http.Server;
  let base: string;
  let author: Who, first: Who, second: Who, member: Who, stranger: Who, foreign: Who, unconfirmed: Who;

  const call = async (method: string, path: string, body?: unknown, who: Who = author): Promise<Answer> => {
    const res = await fetch(base + path, { method, ...(body ? { body: JSON.stringify(body) } : {}), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign(who, process.env.JWT_SECRET!, { expiresIn: "5m" })}` } });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  async function person(tenantId: string, companyId: string, role: Role, confirmed = true): Promise<Who> {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, name: `Name ${userId.slice(0, 4)}`, email: `${userId}@example.invalid`, role, emailVerifiedAt: confirmed ? new Date() : null } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: role === "MEMBER" ? "MEMBER" : "OWNER" } });
    return { userId, tenantId, role };
  }
  const steps = (...ids: string[]) => [{ name: "draft", agentRole: "w", order: 0 }, { name: "send", agentRole: "w", order: 1, config: { orderedApprovers: ids } }];
  const save = (body: unknown, who?: Who) => call("PATCH", `/pipelines/${seed.pipelineId}`, body, who);
  const start = (who?: Who) => call("POST", `/pipelines/${seed.pipelineId}/run`, {}, who);
  const stored = async () => (await db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } })).steps;
  const choice = async (who?: Who) => (await call("GET", `/pipelines/${seed.pipelineId}/reviewers`, undefined, who)).body as unknown as { candidates: Array<{ userId: string; name: string }>; lost: Array<{ userId: string; name: string | null }> };

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "ekp08c");
    other = await seedTenant(db, "ekp08o");
    const { tenantId, companyId } = seed;
    author = await person(tenantId, companyId, "OWNER");
    first = await person(tenantId, companyId, "ADMIN");
    second = await person(tenantId, companyId, "ADMIN");
    member = await person(tenantId, companyId, "MEMBER");
    unconfirmed = await person(tenantId, companyId, "ADMIN", false);
    const company = await db.company.create({ data: { tenantId, name: "Second company", slug: `s-${randomUUID()}` } });
    stranger = await person(tenantId, company.id, "ADMIN");
    foreign = await person(other.tenantId, other.companyId, "ADMIN");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/pipelines", pipelineRouter);
    app.use("/companies", (await import("../../modules/company/router")).companyRouter);
    app.use("/webhooks", (await import("../../modules/webhook/router")).webhookTemplateRouter);
    app.use("/automation-imports", (await import("../../modules/automation-importer/router")).automationImporterRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await new Promise<void>(done => server.once("listening", done));
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(async () => {
    enqueued.length = 0;
    vi.stubEnv("ORDERED_REVIEW_GATE", "true");
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: steps(first.userId), trigger: "MANUAL", enabled: true, schedule: null, pipelineType: "SEQUENTIAL" } });
  });
  afterAll(async () => {
    server?.close();
    vi.unstubAllEnvs();
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  it("offers exactly the members who may approve now", async () => {
    const offered = await choice();
    const ids = offered.candidates.map(one => one.userId);
    for (const who of [author, first, second]) expect(ids).toContain(who.userId);
    for (const who of [member, unconfirmed, stranger, foreign]) expect(ids).not.toContain(who.userId);
    expect(offered.lost).toEqual([]);
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body.stepReviewers).toBe(true);
    for (const who of [stranger, foreign]) expect((await call("GET", `/pipelines/${seed.pipelineId}/reviewers`, undefined, who)).status).toBe(404);
  });

  it("saves them in their order, and refuses everybody who may not approve", async () => {
    expect((await save({ steps: steps(second.userId, first.userId) })).status).toBe(200);
    expect(await stored()).toEqual(steps(second.userId, first.userId));
    for (const who of [member, unconfirmed, stranger, foreign, { userId: "nobody" }]) {
      expect(await save({ steps: steps(first.userId, who.userId) })).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } });
    }
    for (const list of [[], [first.userId, first.userId]]) {
      expect(await save({ steps: steps(...list) })).toMatchObject({ status: 422, body: { code: "reviewers_invalid" } });
    }
    const create = (reviewer: string, more = {}) => call("POST", "/pipelines", { companyId: seed.companyId, name: "New", steps: steps(reviewer), ...more });
    expect(await create(member.userId)).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } });
    expect((await create(first.userId)).status).toBe(201);
    expect(await stored()).toEqual(steps(second.userId, first.userId));
  });

  it("somebody who lost the right is shown as lost and stops the start, the restore and every new list", async () => {
    expect((await save({ steps: steps(second.userId) })).status).toBe(200);
    expect((await save({ steps: steps(first.userId) })).status).toBe(200);
    await db.user.update({ where: { id: second.userId }, data: { role: "MEMBER" } });
    try {
      const { revisions } = (await call("GET", `/pipelines/${seed.pipelineId}/revisions`)).body;
      const old = revisions.find((r: { id: string }) => r.id === revisions[0].id);
      expect(await call("POST", `/pipelines/${seed.pipelineId}/revisions/restore`, { revisionId: old.id })).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } });
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: steps(second.userId, "gone") } });
      const { candidates, lost } = await choice();
      expect(candidates.some(one => one.userId === second.userId)).toBe(false);
      expect(lost).toEqual([{ userId: second.userId, name: expect.stringContaining("Name") }, { userId: "gone", name: null }]);
      // Another edit of the same steps is not blocked by it; a new list with that person is.
      const kept = steps(second.userId, "gone");
      expect((await save({ steps: [...kept, { name: "more", agentRole: "dev", order: 9 }], enabled: false })).status).toBe(200);
      expect(await save({ steps: steps(first.userId, second.userId) })).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } });
      expect((await save({ steps: kept, enabled: true })).status).toBe(200);
      const used = await db.usageMeter.findMany({ where: { tenantId: seed.tenantId } });
      expect(await start()).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } });
      expect(await db.usageMeter.findMany({ where: { tenantId: seed.tenantId } })).toEqual(used);
      expect(await db.run.count({ where: { pipelineId: seed.pipelineId, status: "PENDING", trigger: "manual" } })).toBe(0);
      expect(enqueued).toEqual([]);
    } finally {
      await db.user.update({ where: { id: second.userId }, data: { role: "ADMIN" } });
    }
  });

  it("a list with somebody who lost the right cannot be copied, nor start by itself", async () => {
    await db.user.update({ where: { id: second.userId }, data: { role: "MEMBER" } });
    const refused = { status: 422, body: { code: "reviewer_not_allowed" } };
    try {
      const kept = steps(second.userId);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: kept } });
      expect(await save({ steps: [...kept, { ...kept[1]!, name: "again", order: 2 }] })).toMatchObject(refused);
      expect((await save({ name: "Renamed" })).status).toBe(200);
      const timed = { trigger: "SCHEDULED", schedule: "0 5 * * *" };
      expect(await save(timed)).toMatchObject(refused);
      expect((await save({ ...timed, enabled: false })).status).toBe(200);
      expect(await save({ enabled: true })).toMatchObject(refused);
      expect(await call("POST", `/pipelines/${seed.pipelineId}/schedule/resume`, {})).toMatchObject(refused);
      // What already starts by itself can still be edited.
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { enabled: true } });
      expect((await save({ name: "Again", steps: [...kept, { name: "more", agentRole: "w", order: 2 }] })).status).toBe(200);
    } finally {
      await db.user.update({ where: { id: second.userId }, data: { role: "ADMIN" } });
    }
  });

  it("an older copy of the steps does not remove what somebody chose since", async () => {
    const read = (await call("GET", `/pipelines/${seed.pipelineId}`)).body.stepsRevision;
    expect(read).toMatch(/^[0-9a-f]{64}$/);
    expect((await save({ steps: steps(second.userId), stepsRevision: read })).status).toBe(200);
    expect(await save({ steps: steps(first.userId), stepsRevision: read })).toMatchObject({ status: 409, body: { code: "pipeline_steps_changed" } });
    expect(await stored()).toEqual(steps(second.userId));
    const now = (await call("GET", `/pipelines/${seed.pipelineId}`)).body.stepsRevision;
    expect((await save({ steps: steps(first.userId), stepsRevision: now })).status).toBe(200);
    // Saved without a change, the keys in another order: no new version, so nobody took part in a run by it.
    const versions = () => db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: seed.pipelineId, action: "pipeline.revision" } });
    const count = await versions();
    expect((await save({ steps: steps(first.userId).map(step => Object.fromEntries(Object.entries(step).reverse())) })).status).toBe(200);
    expect(await versions()).toBe(count);
    // Two at one moment, both held behind the row until each has read it: one is stored, and its answer has the new state.
    let both: Array<Promise<Answer>> = [];
    await db.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM pipelines WHERE id = ${seed.pipelineId} FOR UPDATE`;
      both = [0, 1].map(i => save({ steps: [...steps(second.userId), { name: `more ${i}`, agentRole: "w", order: 2 }] }));
      // Everybody who waits for this transaction, directly or behind the other save; other test files share the server.
      await expect.poll(async () => (await tx.$queryRaw<{ waiting: number }[]>`
        WITH RECURSIVE w(pid) AS (
          SELECT pg_backend_pid()
          UNION SELECT l.pid FROM pg_locks l JOIN w ON w.pid = ANY(pg_blocking_pids(l.pid)) WHERE NOT l.granted
        ) SELECT count(*)::int - 1 AS waiting FROM w`)[0]!.waiting, { timeout: 15_000 }).toBe(2);
    }, { timeout: 20_000 });
    const answers = (await Promise.all(both)).sort((a, b) => a.status - b.status);
    expect(answers).toMatchObject([{ status: 200 }, { status: 409, body: { code: "pipeline_steps_changed" } }]);
    expect(answers[0]!.body.stepsRevision).toBe((await call("GET", `/pipelines/${seed.pipelineId}`)).body.stepsRevision);
    // Clients that do not send it save as before.
    expect((await save({ steps: steps(second.userId) })).status).toBe(200);
  });

  it("a reviewer does not switch their own pipelines on by resuming the company", async () => {
    const { tenantId, companyId, pipelineId } = seed;
    const before = await db.pipeline.findUniqueOrThrow({ where: { id: pipelineId } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { trigger: "SCHEDULED", enabled: true, steps: steps(first.userId) } });
    await db.company.update({ where: { id: companyId }, data: { status: "PAUSED" } });
    expect(await call("POST", `/companies/${companyId}/resume`, {}, first)).toMatchObject({ status: 422, body: { code: "reviewer_is_requester" } });
    expect((await db.company.findUniqueOrThrow({ where: { id: companyId } })).status).toBe("PAUSED");
    expect((await call("POST", `/companies/${companyId}/resume`, {}, second)).status).toBe(200);
    await db.pipeline.update({ where: { id: pipelineId }, data: { trigger: before.trigger, enabled: before.enabled, steps: before.steps as object } });
    await db.activityLog.deleteMany({ where: { tenantId, resourceId: companyId, action: "company.resume" } });
  });

  it("a starter without a confirmed address hears it before anything runs", async () => {
    expect(await start(unconfirmed)).toMatchObject({ status: 422, body: { code: "reviewer_requester_unconfirmed" } });
    expect(enqueued).toEqual([]);
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "draft", agentRole: "w", order: 0 }] } });
    expect((await start(unconfirmed)).status).toBe(201);
  });

  it("a reviewer cannot make the pipeline start on a webhook, open its source or allow a sender", async () => {
    const hook = `/webhooks/pipelines/${seed.pipelineId}`;
    const install = (who: Who) => call("POST", "/webhooks/templates/shopify-order-created/install", { companyId: seed.companyId, pipelineId: seed.pipelineId }, who);
    const open = (who: Who) => call("PUT", `${hook}/trigger`, { companyId: seed.companyId, events: ["order.created"], source: "none" }, who);
    const allow = (who: Who) => call("POST", `${hook}/senders`, { companyId: seed.companyId, source: "email", sender: `${randomUUID()}@example.invalid` }, who);
    const own = { status: 422, body: { code: "reviewer_is_requester" } };
    const trigger = async () => (await db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } })).trigger;
    expect(await install(first)).toMatchObject(own);
    expect(await trigger()).toBe("MANUAL");
    await db.user.update({ where: { id: first.userId }, data: { role: "MEMBER" } });
    try { expect(await install(author)).toMatchObject({ status: 422, body: { code: "reviewer_not_allowed" } }); }
    finally { await db.user.update({ where: { id: first.userId }, data: { role: "ADMIN" } }); }
    expect(await trigger()).toBe("MANUAL");
    expect((await install(author)).status).toBeLessThan(300);
    expect(await trigger()).toBe("WEBHOOK");
    for (const act of [open, allow]) {
      expect(await act(first)).toMatchObject(own);
      expect((await act(author)).body.code).not.toBe("reviewer_is_requester");
    }
    expect(await db.webhookSenderGrant.count({ where: { tenantId: seed.tenantId, grantedBy: first.userId } })).toBe(0);
  });

  it("an import cannot name reviewers, and one without them comes in as before", async () => {
    const bring = (config: unknown) => call("POST", "/automation-imports", { companyId: seed.companyId, source: "generic", payload: JSON.stringify({ nodes: [{ id: "a", type: "note", config }], edges: [] }) });
    const count = () => db.pipeline.count({ where: { companyId: seed.companyId } });
    const before = await count();
    expect(await bring({ orderedApprovers: [first.userId] })).toMatchObject({ status: 422, body: { code: "reviewers_invalid" } });
    expect(await count()).toBe(before);
    expect((await bring({ note: "x" })).status).toBe(201);
    expect(await count()).toBe(before + 1);
  });

  it("nobody reviews a run they answer for: by hand the starter, by itself the last one who changed it", async () => {
    expect(await start(first)).toMatchObject({ status: 422, body: { code: "reviewer_is_requester" } });
    expect((await start(second)).status).toBe(201);
    expect(enqueued).toHaveLength(1);
    // By hand anybody may save it, also a reviewer.
    expect((await save({ steps: steps(first.userId) }, first)).status).toBe(200);
    const timed = { trigger: "SCHEDULED", schedule: "0 5 * * *" };
    expect(await save(timed, first)).toMatchObject({ status: 422, body: { code: "reviewer_is_requester" } });
    expect((await save(timed, author)).status).toBe(200);
    expect(await save({ name: "Renamed" }, first)).toMatchObject({ status: 422, body: { code: "reviewer_is_requester" } });
    // Switching it off is always possible; switching it on makes this person answer for it.
    expect((await save({ enabled: false }, first)).status).toBe(200);
    expect(await call("POST", `/pipelines/${seed.pipelineId}/schedule/resume`, {}, first)).toMatchObject({ status: 422, body: { code: "reviewer_is_requester" } });
    expect((await call("POST", `/pipelines/${seed.pipelineId}/schedule/resume`, {}, author)).status).toBe(200);
  });

  it("the switch OFF: nothing is offered or checked, as before", async () => {
    vi.stubEnv("ORDERED_REVIEW_GATE", "");
    expect((await call("GET", `/pipelines/${seed.pipelineId}/reviewers`)).status).toBe(404);
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body).not.toHaveProperty("stepReviewers");
    expect((await save({ steps: steps("nobody") })).status).toBe(200);
    expect((await start(first)).status).toBe(201);
    expect((await call("GET", `/pipelines/${seed.pipelineId}`)).body).not.toHaveProperty("stepsRevision");
    expect((await save({ steps: steps("nobody", "else"), stepsRevision: "0".repeat(64) })).status).toBe(200);
    expect((await call("POST", "/webhooks/templates/shopify-order-created/install", { companyId: seed.companyId, pipelineId: seed.pipelineId }, first)).status).toBeLessThan(300);
  });
});
