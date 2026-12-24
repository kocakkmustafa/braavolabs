import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import jwt from "jsonwebtoken";
import type { AddressInfo } from "node:net";

// AJS-12 (BRA-490): the approved external_control call re-verifies its binding after the approval claim, right
// before the credential is decrypted, so a connection changed between the decision check and the call is never
// invoked. Loopback synthetic Make API only.
const m = vi.hoisted(() => ({
  connection: vi.fn(), claim: vi.fn(), lookup: vi.fn(), create: vi.fn(), audit: vi.fn(), steer: vi.fn(), run: vi.fn(),
}));
vi.mock("../../../lib/db", () => {
  const db = {
    $queryRaw: async () => [{ now: new Date(), expiresAt: new Date(Date.now() + 60_000) }],
    company: { findMany: async () => [{ id: "company" }] },
    user: { findFirst: async () => ({ id: "owner", tenantId: "tenant", role: "OWNER" }) },
    externalConnection: { findFirst: m.connection },
    approval: { create: m.create, findUnique: m.lookup, findFirst: m.lookup, findMany: async () => [], updateMany: m.claim },
    activityLog: { create: m.audit }, steeringMessage: { create: m.steer },
    run: { findMany: async () => [], findFirst: m.run, updateMany: async () => ({ count: 1 }) },
  };
  return { prisma: db, tenantTx: (fn: (tx: unknown) => unknown) => fn(db) };
});
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: async () => {} }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: () => {} }));
vi.mock("../../../lib/encryption", () => ({ decrypt: () => "synthetic-key", encrypt: vi.fn() }));

import { env } from "../../../config/env";
import { approvalRouter } from "../../approval/router";
import { executeTool } from "../../agent/tool-executor";
import { errorHandler } from "../../../middleware/error";

const ctx = { tenantId: "tenant", companyId: "company", runId: "job", runStepId: "step" };
const conn = { id: "conn", tenantId: "tenant", companyId: "company", label: "test", platform: "MAKE",
  enabled: true, updatedAt: new Date(), baseUrl: "", encryptedCredentials: "fixture-cipher" };
const calls: string[] = [];
let server: http.Server;
let base: string;
let row: any;

beforeAll(async () => {
  vi.stubEnv("EXTERNAL_ALLOW_INSECURE_HTTP", "true");
  const app = express();
  app.use(express.json());
  app.use("/approvals", approvalRouter);
  app.post("/api/v2/scenarios/:id/run", (req, res) => { calls.push(req.path); res.json({}); });
  app.use(errorHandler);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  conn.baseUrl = base + "/scenarios/42/logs";
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });

function decide() {
  return fetch(base + "/approvals/" + row.id + "/decide", {
    method: "POST", body: JSON.stringify({ decision: "APPROVED" }),
    headers: { Authorization: "Bearer " + jwt.sign({ tenantId: "tenant", userId: "owner", role: "OWNER" }, env.JWT_SECRET, { expiresIn: "1m" }),
      "Content-Type": "application/json" },
  });
}

beforeEach(async () => {
  vi.resetAllMocks();
  calls.length = 0;
  m.connection.mockResolvedValue(conn);
  m.run.mockResolvedValue({ status: "RUNNING" });
  m.create.mockImplementation(({ data }) => {
    row = { ...data, id: "approval", createdAt: new Date(), consumedAt: null, run: { id: "job",
      pipeline: { id: "pipeline", company: { id: "company", tenantId: "tenant", config: {} } } } };
    return row;
  });
  m.lookup.mockImplementation(async () => structuredClone(row));
  m.claim.mockImplementation(({ where, data }) => {
    if (where.status !== row.status) return { count: 0 };
    Object.assign(row, data);
    return { count: 1 };
  });
  expect((await executeTool("external_control", { connectionId: "conn", action: "TRIGGER", targetId: "42" }, ctx as never)).status)
    .toBe("PENDING_APPROVAL");
  m.run.mockResolvedValue({ status: "WAITING_APPROVAL" });
});

it("invokes the verified scenario once when nothing changed", async () => {
  expect((await decide()).status).toBe(200);
  expect(calls).toEqual(["/api/v2/scenarios/42/run"]);
  expect(m.steer.mock.calls[0][0].data.content).toBe("External control TRIGGER executed: Scenario run triggered");
});

it.each([
  ["re-keyed", { encryptedCredentials: "rotated-cipher" }],
  ["moved to tenant scope", { companyId: null }],
  ["re-pointed", { baseUrl: "http://127.0.0.1:1/scenarios/42/logs" }],
])("makes no call when the connection is %s after the decision check", async (_label, change) => {
  m.connection.mockReset();
  m.connection.mockResolvedValueOnce(conn).mockResolvedValue({ ...conn, ...change });
  expect((await decide()).status).toBe(200);
  expect(row.status).toBe("APPROVED"); // the approval itself is spent only in the last check (control-live-run.db.test.ts)
  expect(calls).toEqual([]);
  expect(m.steer.mock.calls[0][0].data.content).toBe("External control TRIGGER was not run: control target changed. This approval sent nothing to the platform.");
  expect(JSON.stringify(m.steer.mock.calls)).not.toContain("synthetic-key");
});
