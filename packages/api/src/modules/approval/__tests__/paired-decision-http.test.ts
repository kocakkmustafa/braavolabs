import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { computeActionHash } from "../exact-action";
import { configurePairedApprovals } from "../paired-approval";
import { approvalRouter } from "../router";
import { errorHandler } from "../../../middleware/error";

const mocks = vi.hoisted(() => ({ drop: vi.fn(),
  review: vi.fn(), commit: vi.fn(), legacy: vi.fn(), member: vi.fn(), resolve: vi.fn(),
}));
vi.mock("../../../config/env", () => ({ env: {
  JWT_SECRET: "paired-http-test-only-synthetic-material", AUTH_COOKIE_MODE: false, OFFLINE_MODE: false, NODE_ENV: "test",
} }));
vi.mock("../../../lib/db", () => ({
  prisma: { user: { findFirst: mocks.member }, approval: { findUnique: mocks.legacy } },
  tenantTx: mocks.legacy,
}));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../external/control", () => ({ runControlAction: vi.fn() }));
vi.mock("../../agent/claude", () => ({ runAgentLoop: vi.fn() }));
vi.mock("../../auth/pairing-sessions", () => ({ bindPairingRequest: mocks.resolve }));
vi.mock("../../agent/approval-frame-store", () => ({ dropFrame: mocks.drop }));
vi.mock("../../../lib/paired-outbox", () => ({ readPairedReview: mocks.review, commitPairedDecision: mocks.commit }));

const woken = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/lock-wake", async (orig) => ({ ...await orig<object>(), wakeAfterClose: woken }));
// Real HTTP, auth, permission, handle capture and routing. The authority adapter
// has its own DB + cryptography tests. Here a fake transaction checks wiring.
const actor = { tenantId: "tenant", userId: "user", sessionId: "phone" };
const approvalId = "p16_" + randomUUID();
const handle = "b".repeat(64);
const action = { tenantId: actor.tenantId, runId: "run", toolName: "tool", type: "SPEND",
  input: { name: "exact" }, amountUsd: 1 };
const binding = { ...action, actionHash: computeActionHash(action), approvalId, recipientUserId: actor.userId,
  ownerSessionId: "origin", phoneSessionId: actor.sessionId, claimedAt: new Date(), revokedAt: null, expiresAt: new Date(Date.now() + 60000),
  companyId: "company", pipelineId: "pipeline", localActionId: "original", publicKey: "private-fixture", surface: "cli" };
const review = { binding, action, deviceId: "device", keyId: "key", nonce: "a".repeat(32) };
const body = { decision: "REJECTED", confirmed: true, envelope: { signature: "synthetic" } };
const tx = {};
const app = express();
app.set("trust proxy", "loopback");
app.use(express.json());
app.use("/approvals", approvalRouter);
app.use(errorHandler);
let server: ReturnType<typeof app.listen>;
let base: string;
beforeAll(async () => {
  configurePairedApprovals({ transaction: fn => fn(tx as never), lock: vi.fn(), claimAndEnqueue: vi.fn() });
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/approvals/";
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  mocks.resolve.mockImplementation((map, req, side, secret) => {
    if (side !== "phone" || secret !== handle) return false;
    map.set(req, actor);
    return true;
  });
  mocks.member.mockResolvedValue({ id: actor.userId, tenantId: actor.tenantId, role: "ADMIN" });
  mocks.review.mockResolvedValue(review);
});
function post(path: string, data: unknown, phone = handle, id = approvalId, more: Record<string, string> = {}) {
  const token = jwt.sign({ userId: actor.userId, tenantId: actor.tenantId, role: "OWNER" },
    "paired-http-test-only-synthetic-material");
  return fetch(base + id + "/" + path, { method: "POST", body: JSON.stringify(data), headers: {
    Authorization: "Bearer " + token, "Content-Type": "application/json", "X-Forwarded-Proto": "https",
    "X-Braavo-Pairing-Handle": phone, ...more,
  } });
}
it("returns a private exact review without authority records", async () => {
  const response = await post("paired/review", {});
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.json()).toEqual({ companyId: "company", pipelineId: "pipeline", surface: "cli",
    fields: { ...actor, sessionId: "origin", approvalId, deviceId: "device", keyId: "key", runId: "run", actionId: "original",
      actionHash: binding.actionHash, nonce: review.nonce, expiresAtMs: binding.expiresAt.getTime() },
    action: { toolName: "tool", input: action.input, amountUsd: 1 } });
  expect(mocks.commit).not.toHaveBeenCalled();
});
it("BIL-02: discloses a readable review only to an app that shows it, and takes no yes from another", async () => {
  const typed = { ...action, toolName: "run.executor.effect.v1", amountUsd: null, input: { op: "execute", review: { value: "private words" } } };
  mocks.review.mockResolvedValue({ ...review, action: typed, binding: { ...binding, actionHash: computeActionHash(typed) } });
  mocks.commit.mockResolvedValue(true);
  const yes = { ...body, decision: "APPROVED" };
  const shows = (value: string) => ({ "X-Braavo-Shows": value });
  for (const more of [{}, shows(""), shows("computer.input.v2")]) for (const [path, data] of [["paired/review", {}], ["paired/decide", yes]] as const) {
    const response = await post(path, data, handle, approvalId, more);
    expect(response.status).toBe(426);
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({ error: "update_required", message: expect.stringContaining("Update the Braavolabs app") });
    expect(text).not.toContain("private words");
  }
  expect(mocks.commit).not.toHaveBeenCalled();
  // No is always taken.
  expect((await post("paired/decide", body)).status).toBe(200);
  expect(await (await post("paired/review", {}, handle, approvalId, shows("computer.input.v1"))).text()).toContain("private words");
  expect((await post("paired/decide", yes, handle, approvalId, shows("computer.input.v1"))).status).toBe(200);
  expect(mocks.commit).toHaveBeenLastCalledWith(tx, actor, approvalId, "APPROVED", body.envelope, true);
});
it("EK2-04: discloses a command only to an app that shows commands, also in a list", async () => {
  const command = { ...action, toolName: "run.executor.effect.v1", amountUsd: null, input: { op: "execute",
    review: { kind: "computer.command.v1", remote: "ssh", target: "build.example", command: "ssh build.example uptime" } } };
  mocks.review.mockResolvedValue({ ...review, action: command, binding: { ...binding, actionHash: computeActionHash(command) } });
  const ask = (value: string) => post("paired/review", {}, handle, approvalId, { "X-Braavo-Shows": value });
  for (const value of ["", "computer.input.v1", "computer.command.v2", "computer.input.v1 computer.command.v1"]) {
    const refused = await ask(value);
    expect(refused.status, value).toBe(426);
    expect(await refused.text(), value).not.toContain("uptime");
  }
  for (const value of ["computer.command.v1", "computer.input.v1, computer.command.v1"]) expect(await (await ask(value)).text(), value).toContain("ssh build.example uptime");
});
it("BIL-05: a click too: only an app that says it shows clicks reads one and can say yes", async () => {
  const click = { ...action, toolName: "computer.click.v1", amountUsd: null, input: { op: "click", windowTitle: "private title" } };
  mocks.review.mockResolvedValue({ ...review, action: click, binding: { ...binding, actionHash: computeActionHash(click) } });
  mocks.commit.mockResolvedValue(true);
  const yes = { ...body, decision: "APPROVED" };
  const shows = (value: string) => ({ "X-Braavo-Shows": value });
  // The app before this one, and this one with its pictures switched off, name only the first.
  for (const more of [{}, shows("computer.input.v1"), shows("computer.click.v2")]) for (const [path, data] of [["paired/review", {}], ["paired/decide", yes]] as const) {
    const response = await post(path, data, handle, approvalId, more);
    expect(response.status).toBe(426);
    expect(await response.text()).not.toContain("private title");
  }
  expect(mocks.commit).not.toHaveBeenCalled();
  const both = shows("computer.input.v1, computer.click.v1");
  expect(await (await post("paired/review", {}, handle, approvalId, both)).text()).toContain("private title");
  expect(mocks.drop).not.toHaveBeenCalled();
  // Decided either way: the picture goes. The answer does not wait for that.
  mocks.drop.mockReturnValue(new Promise(() => {}));
  expect((await post("paired/decide", body)).status).toBe(200);
  expect((await post("paired/decide", yes, handle, approvalId, both)).status).toBe(200);
  await vi.waitFor(() => expect(mocks.drop.mock.calls).toEqual([[actor.tenantId, approvalId], [actor.tenantId, approvalId]]));
  expect(mocks.commit).toHaveBeenLastCalledWith(tx, actor, approvalId, "APPROVED", body.envelope, true);
});
it("requires the gate, original phone and current permission", async () => {
  vi.stubEnv("PAIRED_PHONE_DECISIONS", "false");
  expect((await post("paired/decide", body)).status).toBe(404);
  vi.stubEnv("PAIRED_PHONE_DECISIONS", "true");
  for (const invalid of ["", "f".repeat(64)]) expect((await post("paired/review", {}, invalid)).status).toBe(404);
  mocks.member.mockResolvedValue({ id: actor.userId, tenantId: actor.tenantId, role: "MEMBER" });
  expect((await post("paired/decide", body)).status).toBe(403);
  expect(mocks.review).not.toHaveBeenCalled();
});
it("rejects missing consent, injected scope and legacy fallback", async () => {
  for (const invalid of [{ ...body, confirmed: false }, { ...body, userId: "peer" }, { decision: "APPROVED" }]) {
    expect((await post("paired/decide", invalid)).status).toBe(404);
  }
  expect((await post("decide", { decision: "APPROVED" })).status).toBe(400);
  expect((await post("decide", body, handle, "ordinary")).status).toBe(400);
  expect(mocks.legacy).not.toHaveBeenCalled();
  expect(mocks.commit).not.toHaveBeenCalled();
});
it("rejects changed input, replaced phone and revoked review", async () => {
  for (const stale of [null, { ...review, action: { ...action, input: {} } },
    { ...review, binding: { ...binding, phoneSessionId: "other" } }]) {
    mocks.review.mockResolvedValue(stale);
    expect((await post("paired/decide", body)).status).toBe(404);
  }
  expect(mocks.commit).not.toHaveBeenCalled();
});
it("requires commit in the review transaction and never reflects an error or retries", async () => {
  mocks.commit.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockRejectedValueOnce(new Error("sensitive"));
  expect(await (await post("paired/decide", body)).json()).toEqual({
    success: true, approvalId, actionHash: binding.actionHash, decision: body.decision });
  expect(mocks.review).toHaveBeenCalledWith(tx, actor, approvalId);
  expect(mocks.commit).toHaveBeenCalledWith(tx, actor, approvalId, body.decision, body.envelope);
  for (let i = 0; i < 2; i++) expect(await (await post("paired/decide", body)).json()).toEqual({ error: "Not found" });
  expect(mocks.commit).toHaveBeenCalledTimes(3);
  expect(mocks.legacy).not.toHaveBeenCalled();
});

it("never commits a grant too large for complete review, even with a matching hash", async () => {
  const oversized = { ...action, input: { name: "ğ".repeat(8192) } };
  mocks.review.mockResolvedValue({ ...review, action: oversized,
    binding: { ...binding, actionHash: computeActionHash(oversized) } });
  expect((await post("paired/review", {})).status).toBe(404);
  expect((await post("paired/decide", body)).status).toBe(404);
  expect(mocks.commit).not.toHaveBeenCalled();
});
it("a decision signed on a phone wakes the phones; a review or a refused decision does not", async () => {
  expect((await post("paired/review", {})).status).toBe(200);
  mocks.commit.mockResolvedValue(false);
  expect((await post("paired/decide", body)).status).toBe(404);
  expect(woken).not.toHaveBeenCalled();
  mocks.commit.mockResolvedValue(true);
  expect((await post("paired/decide", body)).status).toBe(200);
  expect(woken.mock.calls).toEqual([[actor.tenantId]]);
});
