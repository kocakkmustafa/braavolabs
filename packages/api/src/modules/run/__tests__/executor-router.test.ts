/**
 * BRA-428 G21 executor HTTP transport. Contract functions are mocked (their
 * behaviour is covered by executor-dispatch.db.test.ts and
 * executor-worker.db.test.ts); this checks the route: 404 while off, owner
 * token required, actor only from req.auth, claim binding only from server
 * offers, generic refusals and no caching.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const m = vi.hoisted(() => ({
  enabled: true,
  enroll: vi.fn(), revoke: vi.fn(), claim: vi.fn(), report: vi.fn(), work: vi.fn(), settle: vi.fn(),
  targetOn: true, computers: vi.fn(), rename: vi.fn(),
  read: vi.fn(), abandon: vi.fn(), offers: vi.fn(), stallsOn: true, stalls: vi.fn(), powerOn: true, power: vi.fn(), verify: vi.fn(), grant: vi.fn(), open: vi.fn(),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (req: any, res: any, next: any) => {
    const h = req.headers.authorization;
    if (!h) return res.status(401).json({ error: "unauthorized" });
    const [tenantId, userId] = String(h).replace("Bearer ", "").split(":");
    req.auth = { tenantId, userId, role: "OWNER" };
    next();
  },
}));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../executor-dispatch", () => ({
  executorContractEnabled: () => m.enabled,
  enrollExecutor: m.enroll, revokeExecutor: m.revoke, claimAssignment: m.claim, reportAssignment: m.report,
  readAssignedWork: m.work, settleEffect: m.settle, readSettlement: m.read, abandonEffect: m.abandon, readOpenEffects: m.open, verifyFetch: m.verify,
}));
vi.mock("../execution-grant-request", () => ({ requestEffectGrant: m.grant, closeGrantAnchor: vi.fn() }));
vi.mock("../computer-target", () => ({ computerTargetEnabled: () => m.targetOn, listComputers: m.computers, renameComputer: m.rename }));
vi.mock("../executor-worker", () => ({ computerOffers: m.offers }));
vi.mock("../executor-power", () => ({ powerEventsEnabled: () => m.enabled && m.powerOn, reportPower: m.power }));
vi.mock("../executor-stall", () => ({ stallEventsEnabled: () => m.enabled && m.stallsOn, readStalls: m.stalls }));

const T = "tenant-1", U = "user-1";
const auth = { authorization: `Bearer ${T}:${U}` };
const A = "0b9a2c1e-1111-4222-8333-444455556666";
const E = "1b9a2c1e-1111-4222-8333-444455556666";
const C = "2b9a2c1e-1111-8222-8333-444455556666";
let server: Server;
let base: string;

beforeAll(async () => {
  const express = (await import("express")).default;
  const { executorRouter } = await import("../executor.router");
  const app = express();
  app.use(express.json());
  app.use("/api/v1/executor/v1", executorRouter());
  app.use((err: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: err.message }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/executor/v1`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  m.enabled = true;
  m.stallsOn = true;
  m.powerOn = true;
  m.power.mockReset();
  for (const f of [m.enroll, m.revoke, m.claim, m.report, m.work, m.settle, m.read, m.abandon, m.offers, m.stalls, m.verify, m.grant, m.open]) f.mockReset();
});

const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = auth) =>
  fetch(base + path, { method, headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("executor router", () => {
  it("the power event: the actor from the token, 404 while its switch is off, one refusal", async () => {
    const post = () => fetch(base + "/power", { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify({ event: "sleep", tenantId: "other" }) });
    m.power.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await post()).status).toBe(200);
    expect(m.power).toHaveBeenCalledWith({ tenantId: T, userId: U }, { event: "sleep", tenantId: "other" });
    expect((await post()).status).toBe(409);
    m.powerOn = false;
    expect((await post()).status).toBe(404);
    expect(m.power).toHaveBeenCalledTimes(2);
  });

  it("is 404 while the contract is off, before authentication", async () => {
    m.enabled = false;
    expect((await call("POST", "/enroll", {}, {})).status).toBe(404);
    expect((await call("GET", "/offers")).status).toBe(404);
    expect(m.enroll).not.toHaveBeenCalled();
  });

  it("requires the owner token and takes the actor only from it", async () => {
    expect((await call("POST", "/enroll", {}, {})).status).toBe(401);
    m.enroll.mockResolvedValue({ computerId: C, keyId: "k" });
    const res = await call("POST", "/enroll", { tenantId: "other", userId: "other", computerId: C });
    expect(res.status).toBe(201);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(m.enroll).toHaveBeenCalledWith({ tenantId: T, userId: U }, { tenantId: "other", userId: "other", computerId: C });
    m.enroll.mockResolvedValue(null);
    const refused = await call("POST", "/enroll", {});
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: "refused" });
  });

  it("claims only against the server's current offer for that step", async () => {
    const attempt = new Date("2026-12-20T10:00:00.000Z");
    const offer = { runId: "run-1", stepId: "step-1", attempt, sessionId: A, revision: 3 };
    const about = { task: "Weekly notes", step: "Write", effect: { app: "com.apple.Notes", op: "type" } };
    m.offers.mockResolvedValue([{ ...offer, about }]);
    const offers = await call("GET", "/offers?runId=run-1");
    expect(await offers.json()).toEqual({ offers: [{ ...offer, about, attempt: attempt.toISOString() }] });
    // BIL-02: a client that does not ask for looks gets a list without them; only the exact value asks.
    expect(m.offers).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, "run-1", false);
    expect((await call("GET", "/offers?runId=run-1&looks=1")).status).toBe(200);
    expect(m.offers).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, "run-1", true);
    expect((await call("GET", "/offers?runId=run-1&looks=true")).status).toBe(409);
    expect((await call("GET", "/offers?runId=run-1&x=1")).status).toBe(409);

    m.claim.mockResolvedValue(A);
    const signed = { computerId: C, keyId: "k", connectionId: E, issuedAtMs: 1, signature: "s" };
    // Body-supplied binding fields are ignored: the server offer is used, and
    // the remaining fields go to the strict signed-claim parser unchanged.
    const res = await call("POST", "/claims", { runId: "run-1", stepId: "step-1", ...signed });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ assignmentId: A });
    // The step to claim is named, so the lookup covers looks too.
    expect(m.offers).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, "run-1", true);
    expect(m.claim).toHaveBeenCalledWith({ tenantId: T, userId: U }, { tenantId: T, userId: U, ...offer }, signed);
    m.claim.mockClear();
    expect((await call("POST", "/claims", { runId: "run-1", stepId: "step-2", ...signed })).status).toBe(409);
    expect((await call("POST", "/claims", { stepId: "step-1", ...signed })).status).toBe(409);
    expect(m.claim).not.toHaveBeenCalled();
  });

  it("reports, reads work, settles, reads back and abandons through the contract", async () => {
    m.report.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await call("POST", "/reports", { a: 1 })).status).toBe(200);
    expect((await call("POST", "/reports", { a: 1 })).status).toBe(409);

    m.work.mockResolvedValueOnce(null).mockResolvedValueOnce({ effectId: E, step: { input: {} } });
    expect((await call("GET", `/assignments/${A}/effect?computerId=${C}`)).status).toBe(204);
    expect((await call("GET", `/assignments/${A}/effect?computerId=${C}`)).status).toBe(200);
    expect(m.work).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, A, C);
    expect((await call("GET", `/assignments/${A}/effect?computerId=nope`)).status).toBe(409);

    m.settle.mockResolvedValue({ status: "settled" });
    expect((await call("POST", "/settlements", { b: 1 })).status).toBe(200);
    m.read.mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "unknown" });
    expect((await call("GET", `/effects/${E}`)).status).toBe(404);
    expect(await (await call("GET", `/effects/${E}`)).json()).toEqual({ status: "unknown" });
    m.abandon.mockResolvedValue({ status: "abandoned" });
    expect((await call("POST", `/effects/${E}/abandon`, { effectHash: "a".repeat(64) })).status).toBe(200);
    expect(m.abandon).toHaveBeenCalledWith({ tenantId: T, userId: U }, E, { effectHash: "a".repeat(64) });
  });

  it("lists the owner's open effects of one run, and never calls a conflict an empty list", async () => {
    m.open.mockResolvedValueOnce([{ status: "unknown", effectId: E }]).mockResolvedValueOnce(null);
    expect(await (await call("GET", "/effects?runId=run_1")).json()).toEqual({ effects: [{ status: "unknown", effectId: E }] });
    expect(m.open).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, "run_1");
    expect((await call("GET", "/effects?runId=run_1")).status).toBe(409);
    for (const bad of ["", "?runId=", "?runId=../x", "?runId=a&runId=b", "?runId=a&userId=b"]) expect((await call("GET", "/effects" + bad)).status, bad).toBe(409);
    expect(m.open).toHaveBeenCalledTimes(2);
  });

  it("MOB-04 c: with EXECUTION_GRANTS on, a bare or forged connection reads nothing", async () => {
    vi.stubEnv("EXECUTION_GRANTS", "true");
    try {
      const X = "3b9a2c1e-1111-4222-8333-444455556666";
      const tx = vi.fn();
      (await import("../../../lib/device-credential-store")).configureCredentialExecutor(tx as never);
      m.verify.mockResolvedValue(null);
      m.work.mockResolvedValue({ effectId: E, step: { input: {} } });
      expect((await call("GET", `/assignments/${A}/effect?computerId=${C}&connectionId=${X}`)).status).toBe(204);
      const signed = `computerId=${C}&keyId=k&connectionId=${X}&issuedAtMs=1&signature=${"A".repeat(86)}`;
      expect((await call("GET", `/assignments/${A}/effect?${signed}`)).status).toBe(204);
      expect(m.verify).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, A,
        { computerId: C, keyId: "k", connectionId: X, issuedAtMs: "1", signature: "A".repeat(86) });
      expect(m.work).not.toHaveBeenCalled();
      expect(tx).not.toHaveBeenCalled();
      expect((await call("GET", `/assignments/${A}/effect?connectionId=${X}`)).status).toBe(409);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("MOB-04 c: grant request from the owner's host, generic refusal otherwise", async () => {
    m.grant.mockResolvedValueOnce({ approvalId: "p16_x", effectId: E, phone: { deviceId: "d", keyId: "k" } })
      .mockResolvedValueOnce(null);
    const ok = await call("POST", `/assignments/${A}/grant`, { relaySessionId: "r" });
    expect(ok.status).toBe(201);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
    expect(await ok.json()).toEqual({ approvalId: "p16_x", effectId: E, phone: { deviceId: "d", keyId: "k" } });
    expect(m.grant.mock.calls[0][1]).toBe(A);
    expect(m.grant.mock.calls[0][0].auth).toEqual({ tenantId: T, userId: U, role: "OWNER" });
    expect((await call("POST", `/assignments/${A}/grant`, {})).status).toBe(409);
    expect((await call("POST", `/assignments/${A}/grant`, {}, {})).status).toBe(401);
    m.enabled = false;
    expect((await call("POST", `/assignments/${A}/grant`, {})).status).toBe(404);
    expect(m.grant).toHaveBeenCalledTimes(2);
  });

  it("revocation: revoked, retryable conflict, otherwise a generic refusal", async () => {
    m.revoke.mockResolvedValueOnce("revoked").mockResolvedValueOnce("conflict").mockResolvedValueOnce("absent");
    expect((await call("DELETE", `/computers/${C}`)).status).toBe(200);
    const busy = await call("DELETE", `/computers/${C}`);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("1");
    expect((await call("DELETE", `/computers/${C}`)).status).toBe(409);
  });

  it("stalls (BIL-01 p): 404 while its flag is off, owner only, strict query, never cached", async () => {
    m.stallsOn = false;
    expect((await call("GET", "/stalls")).status).toBe(404);
    expect(m.stalls).not.toHaveBeenCalled();
    m.stallsOn = true;
    expect((await call("GET", "/stalls", undefined, {})).status).toBe(401);
    const body = { observedAt: "2026-12-21T00:00:00.000Z", pollMs: 5000, stalls: [] };
    m.stalls.mockResolvedValue(body);
    const all = await call("GET", "/stalls");
    expect(all.status).toBe(200);
    expect(all.headers.get("cache-control")).toBe("private, no-store");
    expect(await all.json()).toEqual(body);
    expect(m.stalls).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, undefined);
    expect((await call("GET", `/stalls?computerId=${C}`)).status).toBe(200);
    expect(m.stalls).toHaveBeenLastCalledWith({ tenantId: T, userId: U }, C);
    // Uppercase, repeated, unknown parameters and tenant/user overrides are refused before any read.
    m.stalls.mockClear();
    for (const q of [`computerId=${C.toUpperCase()}`, `computerId=${C}&computerId=${C}`, "userId=other", "computerId=x"])
      expect((await call("GET", `/stalls?${q}`)).status).toBe(409);
    expect(m.stalls).not.toHaveBeenCalled();
  });
});
