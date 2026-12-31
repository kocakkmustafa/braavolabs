/** EKP-10: the wider personal file and the file of a company, over real HTTP, authentication, rate limits and Postgres. */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;
if (redisUrl) process.env.REDIS_URL = redisUrl;

const key = "ghp" + "_" + randomBytes(12).toString("hex");
const pass = randomBytes(9).toString("hex");
const day = (n: number, ms = 0) => new Date(Date.UTC(2026, 0, n) + ms);

describe.skipIf(!hasTestDb || !redisUrl)("EKP-10 the wider data export", () => {
  let db: PrismaClient;
  let seed: Seed;
  let foreign: Seed;
  let base: string;
  let stop: () => Promise<void>;
  const [owner, admin, member, stranger] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const role: Record<string, string> = { [owner]: "OWNER", [admin]: "ADMIN", [member]: "MEMBER", [stranger]: "OWNER" };

  const call = (path: string, userId: string, body?: unknown) => fetch(base + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json",
      Authorization: `Bearer ${jwt.sign({ userId, tenantId: userId === stranger ? foreign.tenantId : seed.tenantId, role: role[userId] }, process.env.JWT_SECRET!)}` },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const newRun = (s: Seed, ownerUserId: string | null, more: Record<string, unknown> = {}) => db.run.create({ data: {
    // No tenant on the row: the shape of older runs, found through their workflow.
    pipelineId: s.pipelineId, status: "COMPLETED", ownerUserId, ...more } });
  const said = (s: Seed, runId: string, role: "USER" | "ASSISTANT" | "SYSTEM", authorUserId: string | null, content: string, more: Record<string, unknown> = {}) =>
    db.jobMessage.create({ data: { tenantId: s.tenantId, runId, role, authorUserId, content, ...more } });

  beforeAll(async () => {
    db = makeClient();
    [seed, foreign] = [await seedTenant(db, "ekp10"), await seedTenant(db, "ekp10-other")];
    for (const [id, s] of [[owner, seed], [admin, seed], [member, seed], [stranger, foreign]] as const) {
      await db.user.create({ data: { id, tenantId: s.tenantId, email: `${id}@example.invalid`, role: role[id] as "OWNER" } });
      await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId: id } });
    }
    const { userRouter } = await import("../../modules/user/user.router");
    const { exportRouter } = await import("../../modules/export/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    const app = express();
    app.use(express.json());
    app.use("/users", userRouter);
    app.use("/export", exportRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    stop = async () => {
      const keys = await redis.keys(`rl:*${seed.tenantId}*`);
      if (keys.length) await redis.del(...keys);
      server.closeAllConnections();
      server.close();
      redis.disconnect();
      await prisma.$disconnect();
    };
  });
  const newHour = async () => {
    const { redis } = await import("../../lib/redis");
    const keys = await redis.keys(`rl:*${seed.tenantId}*`);
    if (keys.length) await redis.del(...keys);
  };
  beforeEach(async () => {
    process.env.FULL_DATA_EXPORT = "true";
    await newHour();
  });
  afterAll(async () => {
    delete process.env.FULL_DATA_EXPORT;
    await stop?.();
    await dropTenants(db, [seed.tenantId, foreign.tenantId]);
    await db.$disconnect();
  });

  it("adds the own chats and instructions, and nobody else's, for a client that asks", async () => {
    const alone = await newRun(seed, member), shared = await newRun(seed, member), gone = await newRun(seed, member);
    const theirs = await newRun(seed, owner), far = await newRun(foreign, stranger);
    await said(seed, alone.id, "USER", member, "MINE first", { editedContent: "MINE edited", createdAt: day(1) });
    await said(seed, alone.id, "ASSISTANT", null, `ANSWER to me ${key}`, { createdAt: day(2) });
    await said(seed, alone.id, "SYSTEM", null, "SYSTEM line", { createdAt: day(3) });
    await said(seed, shared.id, "USER", member, "MINE in a shared run", { createdAt: day(4) });
    await said(seed, shared.id, "USER", owner, "OTHER person", { createdAt: day(5) });
    await said(seed, shared.id, "ASSISTANT", null, "ANSWER to both", { createdAt: day(6) });
    await said(seed, gone.id, "USER", null, "OTHER whose account is gone", { createdAt: day(7) });
    await said(seed, gone.id, "ASSISTANT", null, "ANSWER to the one who is gone", { createdAt: day(8) });
    await said(seed, theirs.id, "USER", member, "MINE in the run of another", { createdAt: day(9) });
    await said(seed, theirs.id, "ASSISTANT", null, "ANSWER in the run of another", { createdAt: day(10) });
    await said(foreign, far.id, "USER", stranger, "OTHER workspace", { createdAt: day(11) });
    await db.steeringMessage.createMany({ data: [
      { runId: shared.id, kind: "STEER", content: `Go on password=${pass}`, createdBy: member, createdAt: day(2) },
      { runId: shared.id, kind: "STEER", content: "OTHER instruction", createdBy: owner, createdAt: day(3) },
      { runId: shared.id, kind: "INPUT", content: "OTHER without a person", createdAt: day(4) },
    ] });

    const read = async (query: string) => {
      await newHour();
      const response = await call(`/users/me/export${query}`, member);
      expect(response.status).toBe(200);
      return response.json();
    };
    // An app that does not know the lists gets exactly what it got before, and so does everybody while the switch is off.
    for (const query of ["", "?paged=1", "?chats=1"]) expect(Object.keys(await read(query))).not.toEqual(expect.arrayContaining(["chatMessages"]));
    delete process.env.FULL_DATA_EXPORT;
    const off = await read("?paged=1&chats=1");
    expect(off).not.toHaveProperty("chatMessages");
    expect(off).not.toHaveProperty("runInstructions");
    process.env.FULL_DATA_EXPORT = "true";

    const { chatMessages, runInstructions, exportLimits } = await read("?paged=1&chats=1");
    expect(chatMessages.map((m: { role: string; content: string }) => [m.role, m.content])).toEqual([
      ["USER", "MINE in the run of another"], ["USER", "MINE in a shared run"], ["ASSISTANT", "ANSWER to me ***REDACTED***"], ["USER", "MINE edited"],
    ]);
    expect(Object.keys(chatMessages[0]).sort()).toEqual(["content", "createdAt", "role", "runId"]);
    expect(runInstructions).toEqual([{ runId: shared.id, kind: "STEER", content: "Go on ***REDACTED***", createdAt: day(2).toISOString() }]);
    expect(exportLimits).toMatchObject({ page: 1, truncatedLists: [], nextCursor: null });

    // Who has left the company keeps the own words; the answers and the instructions stay with the company.
    await db.companyMember.deleteMany({ where: { userId: member } });
    const left = await read("?paged=1&chats=1");
    expect(left.chatMessages.map((m: { content: string }) => m.content)).toEqual(["MINE in the run of another", "MINE in a shared run", "MINE edited"]);
    expect(left.runInstructions).toEqual([]);
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: member } });
  });

  it("pages long chats without losing or repeating one, and ends when the switch is turned off", async () => {
    const run = await newRun(seed, admin);
    // Two instants only, so that the boundary of a page falls between rows of the same time.
    await db.jobMessage.createMany({ data: Array.from({ length: 2_100 }, (_, i) => ({ id: `${run.id}-${String(i).padStart(4, "0")}`, tenantId: seed.tenantId, runId: run.id,
      role: "USER" as const, authorUserId: admin, content: `n${i}`, createdAt: day(i % 2 + 1) })) });
    const seen: string[] = [];
    let page = await (await call("/users/me/export?paged=1&chats=1", admin)).json();
    const first = page.exportLimits.nextCursor;
    for (let n = 1; ; n++) {
      expect(page.exportLimits.page).toBe(n);
      seen.push(...page.chatMessages.map((m: { content: string }) => m.content));
      if (!page.exportLimits.nextCursor) break;
      expect(page.exportLimits.truncatedLists).toEqual(["chatMessages"]);
      page = await (await call("/users/me/export/page", admin, { cursor: page.exportLimits.nextCursor })).json();
      expect(page).not.toHaveProperty("runInstructions");
    }
    expect(seen).toHaveLength(2_100);
    expect(new Set(seen).size).toBe(2_100);
    delete process.env.FULL_DATA_EXPORT;
    expect((await call("/users/me/export/page", admin, { cursor: first })).status).toBe(400);
  });

  it("gives the owner the whole company in pages, without a key and without another company", async () => {
    const { companyId, tenantId } = seed;
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { name: "Weekly report" } });
    const second = await db.company.create({ data: { tenantId, name: "Second", slug: `second-${companyId}`, status: "ACTIVE" } });
    const run = await newRun(seed, member, { output: { report: "RESULT", apiKey: "short", note: `see ${key}` }, error: `failed with password=${pass}`, createdAt: day(1) });
    await db.runStep.createMany({ data: Array.from({ length: 101 }, (_, i) => ({ id: `${run.id}-s${String(i).padStart(3, "0")}`, runId: run.id, stepIndex: i, name: `Step ${i}`,
      status: "COMPLETED" as const, reasoning: "WHY", input: { given: "INPUT" }, output: { text: `STEP ${i}` }, createdAt: day(1) })) });
    await db.memoryItem.createMany({ data: [
      { companyId, type: "SEMANTIC", content: `REMEMBER ${key}`, metadata: { internal: true }, createdAt: day(1) },
      { companyId, type: "SEMANTIC", content: "LIMITED", roleLimited: true, agentRoles: ["writer"], createdAt: day(2) },
      { companyId: second.id, type: "SEMANTIC", content: "OTHER company" }, { companyId: foreign.companyId, type: "SEMANTIC", content: "OTHER workspace" },
    ] });
    await db.contact.createMany({ data: [
      { companyId, email: "person@example.invalid", name: "PERSON", phone: "+90 555 000 00 00", tags: ["vip"], properties: { city: "Izmir", access_token: pass } },
      { companyId: foreign.companyId, email: "other@example.invalid", name: "OTHER contact" },
    ] });

    const path = `/export/${companyId}/data`;
    expect(await (await call(path, owner)).json()).toEqual({ available: true });
    const first = await call(path, owner, {});
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    let page = await first.json();
    const cursor = page.nextCursor;
    // Written after the start: not in this file.
    await db.memoryItem.create({ data: { companyId, type: "SEMANTIC", content: "LATER", createdAt: new Date(Date.now() + 60_000) } });
    const pages = [page];
    while (page.nextCursor) {
      const response = await call(`${path}/page`, owner, { cursor: page.nextCursor });
      expect(response.status).toBe(200);
      pages.push(page = await response.json());
    }
    expect(pages.map(p => p.page)).toEqual(pages.map((_, i) => i + 1));
    expect(pages.map(p => [p.list, p.items.length])).toEqual([["runs", expect.any(Number)], ["runSteps", 50], ["runSteps", 50], ["runSteps", 1], ["memory", 2], ["contacts", 1]]);
    const items = (list: string) => pages.filter(p => p.list === list).flatMap(p => p.items);
    expect(items("runs").find(r => r.id === run.id)).toMatchObject({ workflow: "Weekly report", status: "COMPLETED",
      output: { report: "RESULT", apiKey: "***REDACTED***", note: "see ***REDACTED***" }, error: "failed with ***REDACTED***" });
    expect(new Set(items("runSteps").map(s => s.output.text)).size).toBe(101);
    expect(items("memory")).toMatchObject([{ content: "REMEMBER ***REDACTED***", agentRoles: null }, { content: "LIMITED", agentRoles: ["writer"] }]);
    expect(items("contacts")[0]).toMatchObject({ email: "person@example.invalid", name: "PERSON", phone: "+90 555 000 00 00", tags: ["vip"], properties: { city: "Izmir", access_token: "***REDACTED***" } });
    expect(JSON.parse(pages[0].workflows.teamFile)).toMatchObject({ format: "braavo.team.v1", snapshot: { pipelines: [{ trigger: "MANUAL" }] } });
    expect(pages.slice(1).every(p => !("workflows" in p))).toBe(true);
    // Neither key, nor chats, reasoning, input, metadata, later rows or another company.
    expect(JSON.stringify(pages)).not.toMatch(new RegExp([key, pass, "MINE", "WHY", "INPUT", "internal", "LATER", "OTHER"].join("|")));
    expect(await db.activityLog.findMany({ where: { tenantId, action: "company.data_export" }, select: { actor: true, resourceId: true } })).toEqual([{ actor: owner, resourceId: companyId }]);

    // The file of a team that the format cannot hold says so and does not stop the rest.
    await db.schedulePolicy.upsert({ where: { pipelineId: seed.pipelineId }, update: { threshold: 3 }, create: { pipelineId: seed.pipelineId, tenantId, companyId, threshold: 3 } });
    expect((await (await call(path, owner, {})).json()).workflows).toEqual({ teamFile: null });

    // The continuation is good for this person, workspace and company, and nothing else.
    const cursorFor = (company: string, who: string, value: unknown = cursor) => call(`/export/${company}/data/page`, who, { cursor: value });
    await db.companyMember.create({ data: { tenantId, companyId: second.id, userId: owner } });
    expect((await cursorFor(second.id, owner)).status).toBe(400);
    expect((await cursorFor(companyId, owner, cursor.slice(0, -8) + "AAAAAAA=")).status).toBe(400);
    expect((await cursorFor(foreign.companyId, stranger)).status).toBe(400);
    const personal = await (await call("/users/me/export?paged=1&chats=1", admin)).json();
    expect((await cursorFor(companyId, owner, personal.exportLimits.nextCursor)).status).toBe(400);
    expect((await call(`${path}/page`, owner, { cursor, page: 9 })).status).toBe(400);

    // The owner who leaves the company, and the one who is an owner no longer, get no further page.
    await db.companyMember.deleteMany({ where: { companyId, userId: owner } });
    expect((await cursorFor(companyId, owner)).status).toBe(404);
    await db.companyMember.create({ data: { tenantId, companyId, userId: owner } });
    await db.user.update({ where: { id: owner }, data: { role: "ADMIN" } });
    expect((await cursorFor(companyId, owner)).status).toBe(403);
    await db.user.update({ where: { id: owner }, data: { role: "OWNER" } });
    expect((await cursorFor(companyId, owner)).status).toBe(200);
  });

  it("refuses everybody but the owner, and everybody while the switch is off", async () => {
    const paths = [["", undefined], ["", {}], ["/page", { cursor: "x" }]] as const;
    const statuses = (who: string) => Promise.all(paths.map(async ([tail, body]) => (await call(`/export/${seed.companyId}/data${tail}`, who, body)).status));
    expect(await statuses(member)).toEqual([403, 403, 403]);
    expect(await statuses(admin)).toEqual([403, 403, 403]);
    // The owner of another workspace learns nothing, not even that the company exists.
    expect(await statuses(stranger)).toEqual([404, 404, 404]);
    delete process.env.FULL_DATA_EXPORT;
    expect(await statuses(owner)).toEqual([404, 404, 404]);
    expect(await statuses(member)).toEqual([404, 404, 404]);
  });

  it("starts five times an hour and no more", async () => {
    const path = `/export/${seed.companyId}/data`;
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await call(path, owner, {})).status);
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});
