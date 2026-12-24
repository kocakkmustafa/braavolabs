import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

const m = vi.hoisted(() => ({
  authority: vi.fn(), connection: vi.fn(), claim: vi.fn(), lookup: vi.fn(), list: vi.fn(),
  create: vi.fn(), audit: vi.fn(), steer: vi.fn(), run: vi.fn(), enqueue: vi.fn(),
  snapshot: (() => () => {}) as () => () => void,
}));
vi.mock("../n8n-authority", () => ({ currentN8nAuthority: m.authority, authorityIn: (_tx: unknown, scope: unknown) => m.authority(scope) }));
vi.mock("../../../lib/db", () => {
  const db = {
    $queryRaw: async () => [{ now: new Date(), expiresAt: new Date(Date.now() + 60_000) }],
    user: { findFirst: async () => ({ id: "owner", tenantId: "tenant", role: "OWNER" }) },
    company: { findMany: async () => [{ id: "company" }] },
    externalConnection: { findFirst: m.connection },
    approval: { create: m.create, findUnique: m.lookup, findFirst: m.lookup, findMany: m.list, updateMany: m.claim },
    activityLog: { create: m.audit, findMany: async () => [] }, steeringMessage: { create: m.steer },
    // One key per control until its outcome is clear (lib/task-effects.ts).
    taskEffect: { createMany: async () => ({ count: 1 }), deleteMany: async () => ({ count: 1 }) },
    run: { findMany: async () => [], findFirst: m.run, updateMany: async () => ({ count: 1 }) },
  };
  // A refused transaction takes the approval's use back, like the database does.
  const tenantTx = async (fn: (tx: unknown) => unknown) => {
    const undo = m.snapshot();
    try { return await fn(db); } catch (err) { undo(); throw err; }
  };
  return { prisma: db, tenantTx };
});
vi.mock("../../pipeline/runner", () => ({ enqueueRun: m.enqueue }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: async () => {} }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: () => {} }));
vi.mock("../../../lib/encryption", () => ({ decrypt: () => "fake", encrypt: vi.fn() }));

import { env } from "../../../config/env";
import { approvalRouter } from "../../approval/router";
import { externalRouter } from "../router";
import { executeTool } from "../../agent/tool-executor";
import { errorHandler } from "../../../middleware/error";
import { matchesN8n, reviewFor } from "../n8n-approval";

const actor = { tenantId: "tenant", userId: "owner" };
const ctx = { tenantId: "tenant", companyId: "company", runId: "job", runStepId: "step" };
const input = { connectionId: "conn", action: "PAUSE", targetId: "workflow" };
const conn = { id: "conn", tenantId: "tenant", companyId: "company", label: "test", platform: "N8N",
  enabled: true, updatedAt: new Date(), baseUrl: "", encryptedCredentials: "fixture" };
const calls: string[] = [];
let server: http.Server;
let base: string;
let row: any;
m.snapshot = () => {
  const consumedAt = row?.consumedAt;
  return () => { if (row) row.consumedAt = consumedAt; };
};
beforeAll(async () => {
  vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
  const app = express();
  app.use(express.json());
  app.use("/approvals", approvalRouter);
  app.use("/external-connections", externalRouter);
  app.post("/api/v1/workflows/:id/:action", (req, res) => {
    calls.push(req.path);
    res.json({});
  });
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = conn.baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });
function request(path: string, body?: unknown) {
  return fetch(base + path, {
    headers: { Authorization: "Bearer " + jwt.sign({ ...actor, role: "OWNER" }, env.JWT_SECRET, { expiresIn: "1m" }),
      "Content-Type": "application/json" },
    method: body ? "POST" : "GET", body: JSON.stringify(body),
  });
}
beforeEach(async () => {
  vi.resetAllMocks();
  calls.length = 0;
  m.authority.mockResolvedValue({ userId: "owner", revision: "one" });
  m.connection.mockResolvedValue(conn);
  m.run.mockResolvedValue({ status: "RUNNING" });
  m.create.mockImplementation(({ data }) => {
    row = { ...data, createdAt: new Date(), consumedAt: null, run: { id: "job",
      pipeline: { id: "pipeline", company: { id: "company", tenantId: "tenant", config: {} } } } };
    return row;
  });
  m.lookup.mockImplementation(async () => structuredClone(row));
  m.list.mockImplementation(async () => [structuredClone(row)]);
  m.claim.mockImplementation(({ where, data }) => {
    if (where.status !== row.status || row.consumedAt) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  expect((await executeTool("external_control", input, ctx)).status).toBe("PENDING_APPROVAL");
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
});
it("routes only one winning decision to loopback n8n", async () => {
  const list = await request("/approvals");
  expect(list.status).toBe(200);
  const [card] = await list.json();
  expect(card.controlReview).toEqual(reviewFor(row, actor.userId));
  const decide = () => request("/approvals/" + row.id + "/decide", { decision: "APPROVED", controlReview: card.controlReview });
  const replies = await Promise.all([decide(), decide()]);
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  expect(row.consumedAt).toBeInstanceOf(Date);
  expect(calls, JSON.stringify(m.steer.mock.calls)).toEqual(["/api/v1/workflows/workflow/deactivate"]);
  expect((await decide()).status).toBe(409);
  expect(calls).toHaveLength(1);
});
it("rejects direct control, preferences, legacy approvals and changed authority", async () => {
  expect((await request("/external-connections/conn/control", { type: "PAUSE", targetId: "workflow" })).status).toBe(403);
  const path = "/approvals/" + row.id + "/decide";
  expect((await request(path, { decision: "APPROVED", mode: "allow" })).status).toBe(409);
  m.authority.mockResolvedValue(null);
  expect((await request(path, { decision: "APPROVED", controlReview: reviewFor(row, actor.userId) })).status).toBe(409);
  expect(m.claim).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});
it("rejects substitutions even if the caller rebuilds the visible review", async () => {
  const check = (r = row, c = conn, a = actor) => matchesN8n(r, a, "company", c, reviewFor(r, a.userId) ?? undefined);
  expect(await check()).toBe(true);
  for (const change of [{ id: "other" }, { runId: "other" },
    ...[{ action: "RESUME" }, { targetId: "other" }, { connectionId: "other" }].map(x => ({ metadata: { ...row.metadata, ...x } }))]) {
    expect(await check({ ...row, ...change })).toBe(false);
  }
  for (const change of [{ enabled: false }, { baseUrl: "other" }, { encryptedCredentials: "rotated" },
    { companyId: null }]) expect(await check(row, { ...conn, ...change })).toBe(false);
  // ENT-10 b: poll bookkeeping on the row in hand is not bound (config_version is, via the authority).
  expect(await check(row, { ...conn, updatedAt: new Date(0), lastPolledAt: new Date(), cursor: "c", lastError: "e" } as typeof conn)).toBe(true);
  expect(await check(row, conn, { ...actor, userId: "other" })).toBe(false);
  m.authority.mockResolvedValue({ userId: "owner", revision: "two" });
  expect(await check()).toBe(false);
});
it("rejects a note before any transition and does not send or use up a decision when the credential is rotated before the send", async () => {
  const path = "/approvals/" + row.id + "/decide";
  const body = { decision: "APPROVED", controlReview: reviewFor(row, actor.userId) };
  expect((await request(path, { ...body, note: "note" })).status).toBe(400);
  expect(m.claim).not.toHaveBeenCalled();
  m.connection.mockResolvedValueOnce(conn).mockResolvedValueOnce(conn)
    .mockResolvedValue({ ...conn, encryptedCredentials: "new" });
  await request(path, body);
  expect(row).toMatchObject({ status: "APPROVED", consumedAt: null });
  expect(m.steer.mock.calls[0][0].data.content).toMatch(/PAUSE was not run: control target changed\./);
  expect(calls).toEqual([]);
  expect((await request(path, body)).status).toBe(409);
});
it("cannot pin a hidden workflow or an untrusted issuer", async () => {
  const hidden = { ...input, targetId: "a".repeat(64) };
  expect((await executeTool("external_control", hidden, ctx)).status).toBe("FAILED");
  m.authority.mockResolvedValue(null);
  expect((await executeTool("external_control", input, ctx)).status).toBe("FAILED");
  expect(m.create).toHaveBeenCalledTimes(1);
});
