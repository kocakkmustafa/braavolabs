import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), member: vi.fn() }));
vi.mock("../../../config/env", () => ({
  env: {
    JWT_SECRET: "frame-http-test-only-synthetic-material",
    AUTH_COOKIE_MODE: false,
    OFFLINE_MODE: false,
    NODE_ENV: "test",
  },
}));
vi.mock("../../../lib/db", () => ({ prisma: { user: { findFirst: mocks.member } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/redis", () => ({
  redis: { multi: vi.fn(), incr: vi.fn(async () => 1), pexpire: vi.fn(), pttl: vi.fn(async () => 60000) },
}));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../auth/pairing-sessions", () => ({ bindPairingRequest: mocks.resolve }));
vi.mock("../../../lib/paired-outbox", () => ({ issuePairedGrant: vi.fn(), readPairedReview: vi.fn() }));
vi.mock("../../approval/paired-approval", () => ({ pairedTaskSource: () => undefined }));
const assignment = vi.hoisted(() => ({ enabled: vi.fn(), current: vi.fn(), run: vi.fn(), row: vi.fn() }));
vi.mock("../../run/execution-assignment", () => ({
  enabled: assignment.enabled,
  current: assignment.current,
  scoped: (_tenant: string, work: (tx: unknown) => unknown) =>
    work({ run: { findFirst: assignment.run }, executionAssignment: { findFirst: assignment.row } }),
}));
vi.mock("../../approval/grant-clock", () => ({ grantClockIn: async () => new Date(1000) }));

import { approvalFrameRouter, liveAssignment } from "../approval-frame-router";
import type { FrameDeps } from "../approval-frame";

const APPROVAL = "p16_0b8f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const handle = "c".repeat(64);
const actor = { tenantId: "tenant", userId: "user" };
const service = vi.hoisted(() => ({ deposit: vi.fn(), revoke: vi.fn(), read: vi.fn() }));
vi.mock("../approval-frame", async (original) => ({
  ...(await original<typeof import("../approval-frame")>()),
  approvalFrames: () => service,
}));

let deps: FrameDeps | null = {} as FrameDeps;
const app = express();
app.set("trust proxy", "loopback");
app.use(express.json({ limit: "1mb" }));
app.use(
  "/approval-frames/v1",
  approvalFrameRouter(() => deps),
);
let server: ReturnType<typeof app.listen>;
let base: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/approval-frames/v1/";
});
afterAll(() => {
  server.close();
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.resetAllMocks();
  deps = {} as FrameDeps;
  for (const k of [
    "APPROVAL_FRAMES",
    "PAIRED_PHONE_DECISIONS",
    "PAIRED_APPROVAL_OUTBOX",
    "EXACT_ACTION_APPROVAL",
    "RUN_EXECUTION_HOST",
    "COMPUTER_ASSIGNMENTS",
  ])
    vi.stubEnv(k, "true");
  mocks.member.mockResolvedValue({ id: actor.userId, tenantId: actor.tenantId, role: "OWNER" });
  mocks.resolve.mockImplementation(async (map, req, side, secret) => {
    if (secret !== handle) return false;
    map.set(req, { ...actor, sessionId: side });
    return true;
  });
  service.deposit.mockResolvedValue({ version: "approval-frame.v1", approvalId: APPROVAL });
  service.revoke.mockResolvedValue({ revoked: true });
  service.read.mockResolvedValue({ version: "approval-frame.v1", frame: {}, binding: {}, scope: {} });
});
function post(path: string, data: unknown, pairing: string | null = handle) {
  const token = jwt.sign({ ...actor, role: "OWNER" }, "frame-http-test-only-synthetic-material");
  return fetch(base + path, {
    method: "POST",
    body: JSON.stringify(data),
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
      "X-Forwarded-Proto": "https",
      ...(pairing ? { "X-Braavo-Pairing-Handle": pairing } : {}),
    },
  });
}

it("answers 404 for every route while APPROVAL_FRAMES is OFF or unconfigured", async () => {
  vi.stubEnv("APPROVAL_FRAMES", "false");
  for (const path of ["deposit", "revoke", APPROVAL + "/frame"]) expect((await post(path, {})).status).toBe(404);
  vi.stubEnv("APPROVAL_FRAMES", "true");
  deps = null;
  expect((await post(APPROVAL + "/frame", {})).status).toBe(404);
  expect(mocks.resolve).not.toHaveBeenCalled();
});

it("binds the owner side for deposit and revoke and the phone side for read", async () => {
  const put = await post("deposit", { approvalId: APPROVAL });
  expect(put.status).toBe(201);
  expect(put.headers.get("cache-control")).toContain("no-store");
  expect(service.deposit).toHaveBeenCalledWith({ ...actor, sessionId: "owner" }, { approvalId: APPROVAL });
  expect((await post("revoke", { approvalId: APPROVAL })).status).toBe(200);
  expect(service.revoke).toHaveBeenCalledWith({ ...actor, sessionId: "owner" }, { approvalId: APPROVAL });
  const got = await post(APPROVAL + "/frame", {});
  expect(got.status).toBe(200);
  expect(service.read).toHaveBeenCalledWith({ ...actor, sessionId: "phone" }, APPROVAL);
});

it("denies without a pairing handle, with a body on read, without permission or on service refusal", async () => {
  expect((await post(APPROVAL + "/frame", {}, null)).status).toBe(404);
  expect((await post(APPROVAL + "/frame", { sessionId: "phone" })).status).toBe(404);
  service.read.mockResolvedValueOnce(null);
  expect((await post(APPROVAL + "/frame", {})).status).toBe(404);
  service.read.mockRejectedValueOnce(new Error("boom"));
  const failed = await post(APPROVAL + "/frame", {});
  expect(failed.status).toBe(404);
  expect(await failed.json()).toEqual({ error: "Not found" });
  mocks.member.mockResolvedValue({ id: actor.userId, tenantId: actor.tenantId, role: "VIEWER" });
  expect((await post("deposit", {})).status).toBe(403);
  expect(service.deposit).not.toHaveBeenCalled();
});

it("liveAssignment requires the exact live assignment, revision and host run", async () => {
  const probe = {
    tenantId: "tenant",
    userId: "user",
    companyId: "co",
    pipelineId: "pipe",
    assignmentId: "3f2b8c1a-9d4e-4f6a-8b7c-1d2e3f4a5b6c",
    computerId: "c",
    connectionId: "n",
    sessionId: "s",
    runId: "host",
    stepId: "step",
    attemptMs: 500,
    revision: 9,
  };
  assignment.enabled.mockReturnValue(true);
  assignment.current.mockResolvedValue(9);
  assignment.run.mockResolvedValue({ id: "host" });
  assignment.row.mockResolvedValue({ id: probe.assignmentId });
  expect(await liveAssignment(probe)).toBe(true);
  expect(assignment.current).toHaveBeenCalledWith(expect.anything(), {
    tenantId: "tenant",
    userId: "user",
    runId: "host",
    stepId: "step",
    attempt: new Date(500),
    sessionId: "s",
    revision: 9,
  });
  expect(assignment.run).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: "host",
        tenantId: "tenant",
        workspaceId: "co",
        pipelineId: "pipe",
        status: "RUNNING",
      }),
    }),
  );
  expect(assignment.row).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({
        id: probe.assignmentId,
        tenantId: "tenant",
        revision: 9n,
        ended: false,
        sequence: { gt: 0n },
        computerId: "c",
        connectionId: "n",
        expiresAt: { gt: new Date(1000) },
      }),
    }),
  );
  assignment.current.mockResolvedValueOnce(10);
  expect(await liveAssignment(probe)).toBe(false);
  assignment.run.mockResolvedValueOnce(null);
  expect(await liveAssignment(probe)).toBe(false);
  assignment.row.mockResolvedValueOnce(null);
  expect(await liveAssignment(probe)).toBe(false);
  assignment.enabled.mockReturnValue(false);
  expect(await liveAssignment(probe)).toBe(false);
});
