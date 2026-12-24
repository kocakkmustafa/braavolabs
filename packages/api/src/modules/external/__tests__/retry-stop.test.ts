import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

// OTO-03: RETRY and STOP of one n8n execution, each through its own approval,
// against a loopback fake n8n. Synthetic only; no live provider.
const m = vi.hoisted(() => ({
  authority: vi.fn(), connection: vi.fn(), claim: vi.fn(), lookup: vi.fn(), list: vi.fn(),
  create: vi.fn(), effect: vi.fn(), audit: vi.fn(), steer: vi.fn(), run: vi.fn(), enqueue: vi.fn(),
  snapshot: (() => () => {}) as () => () => void,
}));
vi.mock("../n8n-authority", () => ({ currentN8nAuthority: m.authority, authorityIn: (_tx: unknown, scope: unknown) => m.authority(scope) }));
vi.mock("../../../lib/db", () => {
  const db = {
    $queryRaw: async () => [{ now: new Date(), expiresAt: new Date(Date.now() + 60_000) }],
    user: { findFirst: async () => ({ id: "owner", tenantId: "tenant", role: "OWNER" }) },
    company: { findMany: async () => [{ id: "company" }] },
    externalConnection: { findFirst: m.connection }, externalRun: { findFirst: async () => ({ workflowId: "wf" }) },
    approval: { create: m.create, findUnique: m.lookup, findFirst: m.lookup, findMany: m.list, updateMany: m.claim },
    activityLog: { create: m.audit, findMany: async () => [] }, steeringMessage: { create: m.steer },
    taskEffect: { createMany: m.effect, updateMany: async () => ({ count: 1 }), findFirst: async () => null },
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
import { reviewFor } from "../n8n-approval";
import { capabilitiesFor, runControlAction } from "../control";
import { controlInput } from "../webhook";

const actor = { tenantId: "tenant", userId: "owner" };
const ctx = { tenantId: "tenant", companyId: "company", runId: "job", runStepId: "step" };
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
  app.get("/api/v1/executions/:id", (req, res) => void res.json({ id: req.params.id, workflowId: "wf", status: req.params.id === "42" ? "running" : "error" }));
  app.post(["/api/v1/workflows/:id/:action", "/api/v1/executions/:id/:action"], (req, res) => {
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
async function pend(action: string, targetId: string) {
  return executeTool("external_control", { connectionId: "conn", action, targetId }, ctx);
}
async function decide(extra: Record<string, unknown> = {}) {
  return request("/approvals/" + row.id + "/decide", { decision: "APPROVED", controlReview: reviewFor(row, actor.userId), ...extra });
}
beforeEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
  row = undefined;
  vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
  // The real issuer binds the action into the revision; mirror that here.
  m.authority.mockImplementation(async (s: { action: string; targetId: string }) => ({ userId: "owner", revision: `${s.action}:${s.targetId}` }));
  m.connection.mockResolvedValue(conn);
  m.effect.mockResolvedValue({ count: 1 });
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
});

it("stays OFF: no RETRY/STOP request, capability or dispatch without the flag", async () => {
  vi.stubEnv("EXTERNAL_RETRY_STOP", "false");
  for (const action of ["RETRY", "STOP"]) expect((await pend(action, "41")).status).toBe("FAILED");
  expect(m.create).not.toHaveBeenCalled();
  expect(capabilitiesFor("N8N")).toEqual({ discover: true, trigger: false, pauseResume: true, stopExecution: false });
  expect(controlInput("external_control", { connectionId: "conn", action: "RETRY", targetId: "41" })).toEqual({});
  vi.stubEnv("EXTERNAL_RETRY_STOP", "true");
  expect(controlInput("external_control", { connectionId: "conn", action: "RETRY", targetId: "41" }))
    .toEqual({ connectionId: "conn", action: "RETRY", targetId: "41" });
  vi.stubEnv("EXTERNAL_RETRY_STOP", "false");
  const beforeSend = vi.fn(async () => ({}));
  await expect(runControlAction({ beforeSend, conn, actor: "owner", type: "RETRY", targetId: "41" })).rejects.toThrow(/Fresh approval/);
  expect(beforeSend).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it("RETRY runs once on the failed execution through its own approval, never as a trigger", async () => {
  expect((await pend("RETRY", "41")).status).toBe("PENDING_APPROVAL");
  expect(row.metadata).toMatchObject({ action: "RETRY", targetId: "41", reversible: false });
  expect(row.metadata.destructive).toBeUndefined();
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
  const replies = await Promise.all([decide(), decide()]);
  expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
  expect(calls).toEqual(["/api/v1/executions/41/retry"]);
  expect(m.steer.mock.calls[0][0].data.content).toMatch(/RETRY executed/);
  expect(m.effect).toHaveBeenCalledTimes(1);
  expect((await decide()).status).toBe(409);
  expect(calls).toHaveLength(1);
});

it("the list grouped by run carries the same review as the flat list", async () => {
  await pend("RETRY", "41");
  const flat = await (await request("/approvals")).json() as any[];
  const grouped = await (await request("/approvals?groupBy=run")).json() as any;
  expect(flat[0].controlReview).toMatchObject({ action: "RETRY", targetId: "41", userId: "owner" });
  expect(grouped.groups[0].approvals[0].controlReview).toEqual(flat[0].controlReview);
});

it("a RETRY review is never accepted as STOP, PAUSE or another execution", async () => {
  await pend("RETRY", "41");
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
  const review = reviewFor(row, actor.userId)!;
  for (const swap of [{ action: "STOP" }, { action: "PAUSE" }, { targetId: "42" }]) {
    expect((await decide({ controlReview: { ...review, ...swap } })).status).toBe(409);
  }
  expect(m.claim).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it("STOP is destructive: needs a written reason before any transition, then stops once", async () => {
  expect((await pend("STOP", "42")).status).toBe("PENDING_APPROVAL");
  expect(row.metadata).toMatchObject({ action: "STOP", targetId: "42", reversible: false, destructive: true });
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
  // Somebody who may not approve it is told so, not asked for a reason first.
  const foreign = await decide({ controlReview: { ...reviewFor(row, actor.userId)!, userId: "other-admin" } });
  expect([foreign.status, await foreign.json()]).toEqual([409, expect.objectContaining({ code: "CONTROL_REFUSED" })]);
  expect((await decide()).status).toBe(400);
  expect((await decide({ reason: "   " })).status).toBe(400);
  expect(m.claim).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
  expect((await decide({ reason: "Runaway loop, sending duplicates" })).status).toBe(200);
  expect(calls).toEqual(["/api/v1/executions/42/stop"]);
});

// The real issuer also refuses with the flag OFF (409 at decide, see the PG18
// test); this proves the second line of defence at dispatch on its own.
it("dispatch refuses RETRY with the flag OFF even if an earlier check passed", async () => {
  await pend("RETRY", "41");
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
  vi.stubEnv("EXTERNAL_RETRY_STOP", "false");
  expect((await decide()).status).toBe(200);
  // Refused before the spend: the approval is not used up (ENT-10).
  expect(row).toMatchObject({ status: "APPROVED", consumedAt: null });
  expect(calls).toEqual([]);
  expect(m.steer.mock.calls[0][0].data.content).toMatch(/RETRY was not run: Fresh approval required\. This approval sent nothing/);
  expect(m.effect).not.toHaveBeenCalled();
});

it("no direct route, no other platform, no unbound issuer", async () => {
  // The direct route refuses every n8n control before parsing the body.
  expect((await request("/external-connections/conn/control", { type: "RETRY", targetId: "41" })).status).toBe(403);
  expect((await request("/external-connections/conn/control", { type: "STOP", targetId: "41" })).status).toBe(403);
  // Other platforms: RETRY needs an n8n permit; STOP keeps its earlier capability refusal.
  for (const platform of ["MAKE", "GENERIC"]) {
    await expect(runControlAction({ beforeSend: async () => ({}), conn: { ...conn, platform }, actor: "owner", type: "RETRY", targetId: "41" })).rejects.toThrow(/Fresh approval/);
  }
  await expect(runControlAction({ conn: { ...conn, platform: "MAKE" }, actor: "owner", type: "STOP", targetId: "41" })).rejects.toThrow(/does not support STOP/);
  m.connection.mockResolvedValue({ ...conn, platform: "MAKE" });
  expect((await pend("RETRY", "41")).status).toBe("FAILED");
  m.connection.mockResolvedValue(conn);
  m.authority.mockResolvedValue(null);
  expect((await pend("STOP", "42")).status).toBe("FAILED");
  expect(m.create).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it("keeps the earlier synthetic PAUSE evidence: one deactivate, reversible", async () => {
  expect((await pend("PAUSE", "workflow")).status).toBe("PENDING_APPROVAL");
  expect(row.metadata).toMatchObject({ action: "PAUSE", reversible: true });
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
  expect((await decide()).status).toBe(200);
  expect(calls).toEqual(["/api/v1/workflows/workflow/deactivate"]);
});
