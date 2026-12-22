/**
 * BRA-408 AJS-08 b: HTTP boundary of the signed phone Stop record. The real
 * claim over this route is in __tests__/db/pairing-executor.db.test.ts.
 */
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

const SECRET = "stop-http-test-only-synthetic-material";
const mocks = vi.hoisted(() => ({ bind: vi.fn(), member: vi.fn(), commit: vi.fn(), read: vi.fn(), reread: vi.fn(), source: vi.fn() }));
vi.mock("../../../config/env", () => ({
  env: { JWT_SECRET: "stop-http-test-only-synthetic-material", AUTH_COOKIE_MODE: false, OFFLINE_MODE: false, NODE_ENV: "test" },
}));
vi.mock("../../../lib/db", () => ({ prisma: { user: { findFirst: mocks.member } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/redis", () => ({ redis: { incr: vi.fn(async () => 1) } }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() } }));
vi.mock("../../auth/pairing-sessions", () => ({ bindPairingRequest: mocks.bind }));
vi.mock("../../approval/paired-approval", () => ({ pairedTaskSource: mocks.source }));
vi.mock("../stop-claim", () => ({
  stopAuditEnabled: () => process.env.PAIRED_PHONE_STOP === "true",
  commitPairedStop: mocks.commit, readPairedStop: mocks.read, rereadPairedStop: mocks.reread,
}));

import { capturePairingHandle } from "../handle";
import { pairedStopRouter } from "../stop-router";

const approvalId = "p16_0b8f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const handle = "c".repeat(64);
const actor = { tenantId: "tenant", userId: "user" };
const phone = { ...actor, sessionId: "phone1" };
const envelope = { protocol: "braavo.signed-stop" };
const record = { approvalId, confirmed: true, envelope };
const nonce = "n".repeat(32);
const attempt = { runId: "run1", nonce };
const tx = { tx: true };

const app = express();
app.set("trust proxy", "loopback");
app.use(capturePairingHandle);
app.use(express.json());
app.use("/s", pairedStopRouter());
let server: ReturnType<typeof app.listen>;
let base: string;
beforeAll(async () => {
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/s`;
});
afterAll(() => { server.close(); vi.unstubAllEnvs(); });
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PAIRED_PHONE_STOP", "true");
  vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "true");
  mocks.member.mockResolvedValue({ ...actor, id: actor.userId, role: "OWNER" });
  mocks.source.mockReturnValue({ transaction: (work: (t: unknown) => unknown) => work(tx) });
  mocks.bind.mockImplementation(async (map, req, side, secret) => {
    if (side !== "phone" || secret !== handle) return false;
    map.set(req, phone);
    return true;
  });
  mocks.read.mockResolvedValue({ runId: "run1" });
  mocks.commit.mockResolvedValue({ receipt: { decision: "STOPPED" }, link: { digest: "private" }, attempt });
  mocks.reread.mockResolvedValue({ receipt: { decision: "STOPPED" }, attempt });
});

const post = (path: string, body: unknown, over: Record<string, string | undefined> = {}) => {
  const headers: Record<string, string | undefined> = { "Content-Type": "application/json", "X-Forwarded-Proto": "https",
    "X-Braavo-Pairing-Handle": handle, Authorization: "Bearer " + jwt.sign({ ...actor, role: "OWNER" }, SECRET), ...over };
  return fetch(base + path, { method: "POST", body: JSON.stringify(body),
    headers: Object.fromEntries(Object.entries(headers).filter((e): e is [string, string] => e[1] !== undefined)) });
};
const untouched = () => { expect(mocks.commit).not.toHaveBeenCalled(); expect(mocks.read).not.toHaveBeenCalled();
  expect(mocks.reread).not.toHaveBeenCalled(); };

it("does not exist unless both flags are exactly true, even without a login", async () => {
  for (const [flag, value] of [["PAIRED_PHONE_STOP", ""], ["PAIRED_PHONE_STOP", "1"], ["PAIRED_APPROVAL_OUTBOX", "false"]] as const) {
    vi.stubEnv("PAIRED_PHONE_STOP", "true");
    vi.stubEnv("PAIRED_APPROVAL_OUTBOX", "true");
    vi.stubEnv(flag, value);
    expect((await post("/record", record)).status).toBe(404);
    expect((await post("/receipt", { approvalId, nonce })).status).toBe(404);
    expect((await post("/review", { approvalId }, { Authorization: undefined })).status).toBe(404);
  }
  untouched();
});

it("takes the actor from the login and the phone session only", async () => {
  const review = await post("/review", { approvalId });
  expect(review.status).toBe(200);
  expect(review.headers.get("cache-control")).toBe("private, no-store");
  expect(await review.json()).toEqual({ fields: { runId: "run1" } });
  expect(mocks.read).toHaveBeenCalledWith(tx, phone, approvalId);
  const recorded = await post("/record", record);
  expect(recorded.status).toBe(200);
  expect(await recorded.json()).toEqual({ recorded: true, receipt: { decision: "STOPPED" }, attempt }); // no chain internals
  expect(mocks.commit).toHaveBeenCalledWith(tx, phone, approvalId, envelope);
  const again = await post("/receipt", { approvalId, nonce });
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ recorded: true, receipt: { decision: "STOPPED" }, attempt });
  expect(mocks.reread).toHaveBeenCalledWith(tx, phone, approvalId, nonce);
  expect(mocks.commit).toHaveBeenCalledTimes(1);
});

it("refuses a missing login, handle, executor, foreign account or other side without touching the claim", async () => {
  expect((await post("/record", record, { Authorization: undefined })).status).toBe(401);
  expect((await post("/record", record, { "X-Braavo-Pairing-Handle": undefined })).status).toBe(404);
  expect((await post("/record", record, { "X-Braavo-Pairing-Handle": "d".repeat(64) })).status).toBe(404);
  expect((await post("/record", record, { "X-Forwarded-Proto": "http" })).status).toBe(404);
  expect((await post("/record?x=1", record)).status).toBe(404);
  mocks.source.mockReturnValueOnce(undefined);
  expect((await post("/record", record)).status).toBe(404);
  for (const other of [{ ...phone, userId: "peer" }, { ...phone, tenantId: "other" }]) {
    mocks.bind.mockImplementationOnce(async (map, req) => { map.set(req, other); return true; });
    expect((await post("/record", record)).status).toBe(404);
  }
  untouched();
});

it("accepts no identity, run or unconfirmed Stop in the body", async () => {
  for (const body of [{ ...record, confirmed: false }, { approvalId, envelope }, { ...record, userId: "peer" },
    { ...record, runId: "run2" }, { ...record, approvalId: "p16_x" }, { ...record, envelope: "x" }, []]) {
    expect((await post("/record", body)).status).toBe(404);
  }
  expect((await post("/review", { approvalId, runId: "run2" })).status).toBe(404);
  for (const body of [{ approvalId }, { approvalId, nonce: "short" }, { approvalId, nonce, userId: "peer" }])
    expect((await post("/receipt", body)).status).toBe(404);
  expect((await post("/record", record, { "Content-Type": "text/plain" })).status).toBe(404);
  untouched();
});

it("answers a refusal or replay with 404 and a rolled back audit with 503, never success", async () => {
  mocks.commit.mockResolvedValueOnce(null);
  expect((await post("/record", record)).status).toBe(404);
  mocks.read.mockResolvedValueOnce(null);
  expect((await post("/review", { approvalId })).status).toBe(404);
  mocks.reread.mockResolvedValueOnce(null);
  expect((await post("/receipt", { approvalId, nonce })).status).toBe(404);
  mocks.commit.mockRejectedValueOnce(new Error("Paired Stop audit failed: secret detail"));
  const failed = await post("/record", record);
  expect(failed.status).toBe(503);
  expect(await failed.json()).toEqual({ error: "Unavailable" });
});
