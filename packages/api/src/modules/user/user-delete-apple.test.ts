/**
 * F04 — DELETE /users/me reports the Sign in with Apple revocation outcome.
 *
 * Erasure happens first and is never undone by a revocation failure. The
 * response carries an explicit `appleRevocation` axis and the
 * `appleAccessRemovalRequired` flag the mobile client already renders.
 * prisma, env and the revocation module are mocked; no network.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";
import { logger } from "../../lib/logger";

const prismaMock = vi.hoisted(() => ({
  user: { findUnique: vi.fn(), count: vi.fn(), delete: vi.fn() },
  tenant: { delete: vi.fn() },
  activityLog: { create: vi.fn() },
}));
const revokeMock = vi.hoisted(() => vi.fn());
const tombstoneMock = vi.hoisted(() => vi.fn());
const qr = vi.hoisted(() => ({ rows: [{ id: "row" }] as unknown[] }));

vi.mock("../../lib/db", () => ({
  prisma: prismaMock,
  // BRA-P2-07: silme tenantTx içinde; sahte tx aynı mock'lara yönlenir, devir adayı/sahiplik yok.
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    $queryRaw: vi.fn(async () => qr.rows),
    companyMember: { findMany: vi.fn().mockResolvedValue([]) },
    user: {
      count: (...a: unknown[]) => prismaMock.user.count(...a),
      delete: (...a: unknown[]) => prismaMock.user.delete(...a),
    },
    tenant: { delete: (...a: unknown[]) => prismaMock.tenant.delete(...a) },
    activityLog: { create: (...a: unknown[]) => prismaMock.activityLog.create(...a) },
  }),
}));
vi.mock("../../middleware/auth", () => ({ authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../services/trial-llm", () => ({ getTrialStatus: vi.fn() }));
vi.mock("../../config/env", () => ({
  env: { APPLE_SIWA_BUNDLE_ID: "com.example.synthetic", APPLE_SIWA_TEAM_ID: "TEAMSYNTH1",
    APPLE_SIWA_KEY_ID: "KEYSYNTH01", APPLE_SIWA_PRIVATE_KEY: "synthetic-pem",
    ERASURE_LEDGER_PATH: "/synthetic/erasure-ledger.jsonl" },
}));
vi.mock("./apple-revocation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./apple-revocation")>()),
  revokeAppleAccess: (...args: unknown[]) => revokeMock(...args),
}));

const ledgerMock = vi.hoisted(() => vi.fn());
const detached = vi.hoisted(() => ({ tenant: vi.fn(), user: vi.fn() }));
vi.mock("./detached-data", () => ({ eraseDetachedTenantData: detached.tenant, eraseDetachedUserData: detached.user }));
vi.mock("./erasure-tombstones", () => ({
  recordErasureTombstones: (...args: unknown[]) => tombstoneMock(...args),
  appendErasureLedger: (...args: unknown[]) => ledgerMock(...args),
}));

const { userRouter } = await import("./user.router");

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void> | void;
}

async function invoke(body: unknown) {
  const res: any = { statusCode: 200, body: undefined, status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; } };
  let nextErr: any;
  await getHandler(userRouter, "delete", "/me")(
    { headers: {}, method: "DELETE", body, query: {}, auth: { userId: "u1", tenantId: "t1" } }, res,
    (err?: any) => { nextErr = err; });
  return { res, nextErr };
}

function user(appleId: string | null) {
  return { email: "synthetic@example.invalid", role: "OWNER", appleId,
    tenant: { plan: "FREE", stripeSubscriptionId: null } };
}

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.user.count.mockResolvedValue(0);
  prismaMock.tenant.delete.mockResolvedValue({});
  prismaMock.activityLog.create.mockResolvedValue({});
  tombstoneMock.mockResolvedValue([]);
  qr.rows = [{ id: "row" }];
  ledgerMock.mockReset();
  ledgerMock.mockResolvedValue(undefined);
});

describe("DELETE /users/me Apple revocation outcome", () => {
  it("erases first, then revokes with the fresh authorization code and reports REVOKED", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user("apple-sub"));
    revokeMock.mockImplementation(async () => {
      expect(prismaMock.tenant.delete).toHaveBeenCalledTimes(1); // erasure already happened
      return "REVOKED";
    });
    const { res, nextErr } = await invoke({ confirm: "DELETE", appleAuthorizationCode: "synthetic-code" });
    expect(nextErr).toBeUndefined();
    expect(revokeMock).toHaveBeenCalledWith(expect.objectContaining({ appleId: "apple-sub",
      authorizationCode: "synthetic-code",
      config: { clientId: "com.example.synthetic", teamId: "TEAMSYNTH1", keyId: "KEYSYNTH01", privateKey: "synthetic-pem" } }));
    expect(res.body).toMatchObject({ success: true, appleRevocation: "REVOKED", appleAccessRemovalRequired: false });
  });

  it.each(["APPLE_PENDING", "UNKNOWN"] as const)("keeps the erasure and asks for manual Apple removal on %s", async (outcome) => {
    prismaMock.user.findUnique.mockResolvedValue(user("apple-sub"));
    revokeMock.mockResolvedValue(outcome);
    const { res, nextErr } = await invoke({ confirm: "DELETE" });
    expect(nextErr).toBeUndefined();
    expect(prismaMock.tenant.delete).toHaveBeenCalledTimes(1);
    expect(res.body).toMatchObject({ success: true, appleRevocation: outcome, appleAccessRemovalRequired: true });
  });

  it("reports UNKNOWN instead of failing the erased request when revocation throws", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user("apple-sub"));
    revokeMock.mockRejectedValue(new Error("unexpected"));
    const { res, nextErr } = await invoke({ confirm: "DELETE" });
    expect(nextErr).toBeUndefined();
    expect(res.body).toMatchObject({ success: true, appleRevocation: "UNKNOWN", appleAccessRemovalRequired: true });
  });

  it("reports NOT_LINKED for accounts without Apple identity", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user(null));
    revokeMock.mockResolvedValue("NOT_LINKED");
    const { res } = await invoke({ confirm: "DELETE" });
    expect(res.body).toMatchObject({ success: true, appleRevocation: "NOT_LINKED", appleAccessRemovalRequired: false });
  });

  it("never stores the authorization code in the audit log", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user("apple-sub"));
    revokeMock.mockResolvedValue("REVOKED");
    await invoke({ confirm: "DELETE", appleAuthorizationCode: "synthetic-code" });
    expect(JSON.stringify(prismaMock.activityLog.create.mock.calls)).not.toContain("synthetic-code");
    expect(prismaMock.activityLog.create.mock.calls[0][0].data.details).toMatchObject({ appleLinked: true });
  });

  it("rejects an oversized authorization code before any erasure", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user("apple-sub"));
    const { nextErr } = await invoke({ confirm: "DELETE", appleAuthorizationCode: "x".repeat(4097) });
    expect(nextErr).toBeDefined();
    expect(prismaMock.tenant.delete).not.toHaveBeenCalled();
    expect(prismaMock.user.delete).not.toHaveBeenCalled();
  });

  it("records user and tenant tombstones before erasing the last user's tenant", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user(null));
    revokeMock.mockResolvedValue("NOT_LINKED");
    tombstoneMock.mockImplementation(async () => {
      expect(prismaMock.tenant.delete).not.toHaveBeenCalled();
      return [];
    });
    await invoke({ confirm: "DELETE" });
    expect(tombstoneMock).toHaveBeenCalledExactlyOnceWith(
      [{ kind: "user", id: "u1" }, { kind: "tenant", id: "t1" }], { tx: expect.anything() });
    expect(ledgerMock).toHaveBeenCalledWith([], "/synthetic/erasure-ledger.jsonl"); // after commit, outside the transaction
    expect(prismaMock.tenant.delete).toHaveBeenCalledTimes(1);
  });

  it("records only the user tombstone when other members keep the tenant", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user(null));
    prismaMock.user.count.mockResolvedValue(2);
    prismaMock.user.delete.mockResolvedValue({});
    revokeMock.mockResolvedValue("NOT_LINKED");
    await invoke({ confirm: "DELETE" });
    expect(tombstoneMock).toHaveBeenCalledExactlyOnceWith([{ kind: "user", id: "u1" }], { tx: expect.anything() });
    expect(prismaMock.user.delete).toHaveBeenCalledTimes(1);
    expect(prismaMock.tenant.delete).not.toHaveBeenCalled();
  });

  it("does not erase when the tombstone cannot be recorded", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user(null));
    tombstoneMock.mockRejectedValue(new Error("tombstone write failed"));
    const { nextErr } = await invoke({ confirm: "DELETE" });
    expect(nextErr).toBeDefined();
    expect(prismaMock.tenant.delete).not.toHaveBeenCalled();
    expect(prismaMock.user.delete).not.toHaveBeenCalled();
    expect(ledgerMock).not.toHaveBeenCalled(); // rolled back: no ledger entry
  });

  it("writes no e-mail to the audit row or to logger.info arguments", async () => {
    prismaMock.user.findUnique.mockResolvedValue({ ...user(null), email: "synthetic@example.invalid" });
    revokeMock.mockResolvedValue("NOT_LINKED");
    await invoke({ confirm: "DELETE" });
    expect(prismaMock.activityLog.create).toHaveBeenCalled();
    expect(JSON.stringify(prismaMock.activityLog.create.mock.calls)).not.toMatch(/@|email/i);
    expect(vi.mocked(logger.info)).toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toMatch(/@|email/i);
  });

  it("answers 404 (not 500) and erases nothing when the lock query finds no row (double click)", async () => {
    prismaMock.user.findUnique.mockResolvedValue(user(null));
    qr.rows = [];
    const { nextErr } = await invoke({ confirm: "DELETE" });
    expect(nextErr).toMatchObject({ statusCode: 404 });
    expect(prismaMock.tenant.delete).not.toHaveBeenCalled();
    expect(prismaMock.user.delete).not.toHaveBeenCalled();
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled();
  });
});

describe("GET /users/me Apple link flag", () => {
  it.each([[null, true], [new Date(0), undefined]])("says whether account mail can be sent only while the address is not verified (%s)", async (emailVerifiedAt, mailDown) => {
    vi.stubEnv("EMAIL_PROVIDER", "no-such-service");
    vi.stubEnv("NODE_ENV", "production");
    prismaMock.user.findUnique.mockResolvedValue({ id: "u1", email: "synthetic@example.invalid", appleId: null, emailVerifiedAt,
      tenant: { id: "t1", name: "T", slug: "t", plan: "FREE" } });
    const json = vi.fn();
    await getHandler(userRouter, "get", "/me")({ headers: {}, method: "GET", body: {}, query: {}, auth: { userId: "u1", tenantId: "t1" } }, { json }, (err?: unknown) => { throw err; });
    expect(json.mock.calls[0][0].mailDown).toBe(mailDown);
    vi.unstubAllEnvs();
  });

  it.each([["apple-sub", true], [null, false]] as const)("reports appleLinked=%s without exposing the Apple subject", async (appleId, linked) => {
    prismaMock.user.findUnique.mockResolvedValue({ id: "u1", email: "synthetic@example.invalid", appleId,
      tenant: { id: "t1", name: "T", slug: "t", plan: "FREE" } });
    const res: any = { statusCode: 200, body: undefined, status(code: number) { this.statusCode = code; return this; },
      json(payload: unknown) { this.body = payload; return this; } };
    let nextErr: any;
    await getHandler(userRouter, "get", "/me")({ headers: {}, method: "GET", body: {}, query: {}, auth: { userId: "u1", tenantId: "t1" } }, res,
      (err?: any) => { nextErr = err; });
    expect(nextErr).toBeUndefined();
    expect(res.body.appleLinked).toBe(linked);
    expect(res.body).not.toHaveProperty("appleId");
    expect(JSON.stringify(res.body)).not.toContain("apple-sub");
  });
});
