import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, seedRun } from "../../../__tests__/db/db-harness";
import { runWithTenant, runWithoutTenant } from "../../../lib/tenant-context";


const embed = vi.hoisted(() => vi.fn());
vi.mock("../embed-background", () => ({ embedInBackground: embed }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("binds one capture to the authorized scope and consumes it atomically", async t => {
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL);
  const { memoryRouter } = await import("../router");
  const { executeTool } = await import("../../agent/tool-executor");
  const { env } = await import("../../../config/env");
  const { prisma } = await import("../../../lib/db");
  const { redis } = await import("../../../lib/redis");
  const { errorHandler } = await import("../../../middleware/error");
  const db = makeClient();
  const server = express().use(express.json(), memoryRouter, errorHandler).listen(0, "127.0.0.1");
  const tenants: string[] = [];
  t.onTestFinished(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
    redis.disconnect();
    vi.unstubAllEnvs();
  });
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const own = await seedTenant(db, "capture");
  const foreign = await seedTenant(db, "foreign");
  const { tenantId, companyId } = own;
  tenants.push(tenantId, foreign.tenantId);
  const runId = await seedRun(db, own, "RUNNING");
  const otherRun = await seedRun(db, own, "RUNNING");
  const userId = randomUUID();
  const peer = randomUUID();
  const outsider = randomUUID();
  await db.user.createMany({ data: [userId, peer, outsider].map(id => ({
    id, tenantId, role: "ADMIN" as const, email: `${id}@example.invalid`,
  })) });
  await db.companyMember.createMany({ data: [userId, peer].map(id => ({
    tenantId, companyId, userId: id, role: "OWNER" as const,
  })) });
  const send = async (path: string, body: object, user: string = userId) => {
    const response = await fetch(url + path, {
      method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${jwt.sign({ userId: user, tenantId }, env.JWT_SECRET)}` },
    });
    expect(response.headers.get("cache-control")).toContain("no-store");
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const decide = (data: object, user?: string) => send("/capture-consent", data, user);
  const scope = { version: "memory-capture.v1", companyId, type: "SEMANTIC", origin: "manual" };
  const candidate = { content: "  private memory\n", metadata: { tag: "private tag" }, source: "private source" };
  const body = { companyId, type: scope.type, ...candidate };
  const allow = { ...scope, action: "ACCEPT", confirmed: true, revision: null, candidate };
  const count = () => db.memoryItem.count({ where: { companyId } });
  expect((await send("/", body)).status).toBe(400);
  expect((await send("/", { ...body, confirmed: true, captureRevision: randomUUID() })).status).toBe(400);
  expect((await decide({ ...allow, confirmed: false })).status).toBe(400);
  expect((await decide({ ...allow, companyId: foreign.companyId })).status).toBe(404);
  expect((await decide(allow, outsider)).status).toBe(404);
  const reject = await decide({ ...scope, confirmed: true, revision: null, action: "REJECT" });
  expect(reject.body.state).toBe("REJECT");
  expect((await send("/", { ...body, captureRevision: reject.body.revision })).status).toBe(403);
  expect((await decide(allow)).status).toBe(409);
  const first = await decide({ ...allow, revision: reject.body.revision });
  expect(first.body.state).toBe("ACCEPT");
  const write = { ...body, captureRevision: first.body.revision };
  for (const change of [
    { content: "other" }, { confidence: 1 }, { type: "EPISODIC" }, { metadata: {} },
    { source: "other" }, { captureRevision: randomUUID() },
  ]) expect((await send("/", { ...write, ...change })).status).toBe(403);
  expect((await send("/", { ...write, companyId: foreign.companyId })).status).toBe(404);
  expect((await send("/", body, outsider)).status).toBe(404);
  expect((await send("/", write, peer)).status).toBe(403);
  const cancelled = await decide({ ...scope, revision: first.body.revision, action: "REVOKE", confirmed: true });
  expect(cancelled.body.state).toBe("REVOKE");
  expect((await send("/", write)).status).toBe(403);
  expect(await count()).toBe(0);
  expect(embed).not.toHaveBeenCalled();
  const second = await decide({ ...allow, revision: cancelled.body.revision });
  const save = { ...write, captureRevision: second.body.revision };
  const raced = await Promise.all([send("/", save), send("/", save)]);
  expect(raced.filter(r => r.status === 201)).toHaveLength(1);
  expect(raced.filter(r => [403, 409].includes(r.status))).toHaveLength(1);
  expect(await count()).toBe(1);
  expect(embed).toHaveBeenCalledTimes(1);
  expect(await db.memoryItem.findFirst({ where: { companyId } })).toMatchObject({
    ...body, status: "CANDIDATE", confidence: 0.5,
  });
  const third = await decide({ ...allow, candidate: { ...candidate, confidence: "0" }, revision:
    (await decide({ ...scope, action: "STATUS" })).body.revision });
  const zero = await send("/", { ...body, confidence: "0", captureRevision: third.body.revision });
  expect(zero.status).toBe(201);
  expect(await db.memoryItem.count({ where: { companyId, confidence: 0 } })).toBe(1);

  const automatic = { ...scope, origin: "store_memory", runId, action: "ACCEPT", revision: null, confirmed: true };
  const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "capture", reasoning: "test" } });
  const invoke = (tool: string, input: object, run = runId) => runWithTenant(tenantId, () =>
    executeTool(tool, input, { tenantId, companyId, runId: run, runStepId: run === runId ? step.id : undefined, autonomy: "AUTONOMOUS" }));
  const args = { companyId, type: "SEMANTIC", content: candidate.content };
  const denied = { status: "FAILED" };
  expect(await invoke("store_memory", { ...args, confirmed: true, userId })).toMatchObject(denied);
  expect((await decide({ ...automatic, runId: await seedRun(db, foreign, "RUNNING") })).status).toBe(404);
  expect((await decide(automatic)).status).toBe(404);
  await db.run.updateMany({ where: { tenantId, id: { in: [runId, otherRun] } }, data: { ownerUserId: userId } });
  const grant = await decide(automatic);
  expect(grant.body.state).toBe("ACCEPT");
  expect(await invoke("store_memory", args, otherRun)).toMatchObject(denied);
  expect(await invoke("store_memory", { ...args, type: "PROCEDURAL" })).toMatchObject(denied);
  expect(await invoke("store_memory", { ...args, companyId: foreign.companyId })).toMatchObject(denied);
  const profile = { companyId, niche: "synthetic" };
  expect(await invoke("generate_brand_voice", profile)).toMatchObject(denied);
  expect(await invoke("generate_icp", profile)).toMatchObject(denied);
  expect(await count()).toBe(2);
  const worker = () => executeTool("store_memory", args, { tenantId, companyId, runId, runStepId: step.id, autonomy: "AUTONOMOUS" });
  expect(await runWithTenant(foreign.tenantId, worker)).toMatchObject(denied);
  expect(await runWithoutTenant("worker:other", worker)).toMatchObject(denied);
  expect(await runWithoutTenant("worker:pipeline-runs", worker))
    .toMatchObject({ status: "COMPLETED", output: { status: "CANDIDATE" } });
  expect(await invoke("store_memory", args)).toMatchObject(denied);
  for (const origin of ["generate_brand_voice", "generate_icp"]) {
    expect((await decide({ ...automatic, origin })).status).toBe(200);
    expect(await invoke(origin, profile)).toMatchObject({ status: "COMPLETED", output: { status: "generated" } });
    expect(await invoke(origin, profile)).toMatchObject(denied);
  }
  expect(await count()).toBe(5);
  expect((await decide({ ...automatic, runId: otherRun })).status).toBe(200);
  await db.run.update({ where: { tenantId, id: otherRun }, data: { ownerUserId: peer } });
  expect(await invoke("store_memory", args, otherRun)).toMatchObject(denied);
  await db.run.update({ where: { tenantId, id: otherRun }, data: { ownerUserId: userId } });
  await db.companyMember.deleteMany({ where: { companyId, tenantId, userId } });
  expect(await invoke("store_memory", args, otherRun)).toMatchObject(denied);
  await db.companyMember.create({ data: { companyId, tenantId, userId, role: "OWNER" } });
  expect(await invoke("store_memory", args, otherRun)).toMatchObject(denied);
  const readback = await decide({ ...scope, origin: "store_memory", runId: otherRun, action: "STATUS" });
  expect(readback.body.state).toBe("EXPIRED");
  const calls = await db.toolCall.findMany({ where: { runStepId: step.id, toolName: "store_memory" } });
  expect(new Set(calls.map(c => c.status))).toEqual(new Set(["FAILED", "COMPLETED"]));
  for (const call of calls) expect(call.input).toEqual({ redacted: true });
  expect(JSON.stringify(calls)).not.toContain("private");

  const { createHandoff } = await import("../../run/handoff.service");
  for (const granted of [false, true]) {
    const failed = await seedRun(db, own, "FAILED");
    await db.run.update({ where: { id: failed }, data: { ownerUserId: userId } });
    if (granted) expect((await decide({ ...automatic, origin: "handoff", type: "EPISODIC", runId: failed })).status).toBe(200);
    const handoff = () => runWithTenant(tenantId, () =>
      createHandoff({ runId: failed, reason: "MANUAL", fromProvider: "ANTHROPIC", fromModel: "test" }));
    const ledger = await handoff();
    expect((await handoff()).id).toBe(ledger.id);
    expect(await count()).toBe(granted ? 6 : 5);
  }

  const consent = await decide(allow, peer);
  const [revocation, creation] = await Promise.all([
    decide({ ...scope, revision: consent.body.revision, action: "REVOKE", confirmed: true }, peer),
    send("/", { ...body, captureRevision: consent.body.revision }, peer),
  ]);
  expect([[200, 403], [200, 409], [409, 201]]).toContainEqual([revocation.status, creation.status]);
  const expected = creation.status === 201 ? 7 : 6;
  await db.user.update({ where: { id: userId, tenantId }, data: { role: "MEMBER" } });
  expect((await decide({ ...scope, action: "STATUS" })).status).toBe(403);
  expect(await count()).toBe(expected);
  const logs = await db.activityLog.findMany({ where: { tenantId } });
  expect(logs.filter(l => l.action === "memory.create")).toHaveLength(expected);
  expect(JSON.stringify(logs)).not.toContain("private");
}, 20_000);
