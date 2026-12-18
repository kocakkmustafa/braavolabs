import { EventEmitter } from "node:events";
import { capturePairingHandle, pairingHeader, takePairingHandle } from "../handle";
import { request, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import * as protocol from "../../../../../braavo-core/src/device-pairing";
import { runWithTenant } from "../../../lib/tenant-context";
import { authMiddleware } from "../../../middleware/auth";
import { configurePairingSessions, startPairingSession } from "../../auth/pairing-sessions";
import { pairingRouter } from "../router";
import type { Scope } from "../contract";
import v from "./v1.json";
import d from "./delegation-v1.json";

vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
const tenantTx = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ tenantTx }));

vi.mock("../../../lib/redis", () => ({ redis: { eval: async () => 1 } }));
vi.mock("../../auth/password-hash", () => ({ comparePassword: async () => true }));

// Real #628 issuance and binding, with only the credential and database edges simulated.
const owner = { ...v.scope };
const phone = { ...owner, sessionId: "phoneSession" };
const secrets = new Map<string, string>();
beforeAll(async () => {
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  const sessions = new Map<string, string>();
  const tx = {
    $queryRaw: async () => [],
    user: { findFirst: async () => ({ passwordHash: "synthetic" }) },
    activityLog: { create: async () => ({}) },
    pairingSession: {
      create: async ({ data }: { data: { id: string; side: string } }) => sessions.set(data.side, data.id),
      findFirst: async ({ where }: { where: { id: string; side: string } }) =>
        sessions.get(where.side) === where.id ? { id: where.id } : null,
    },
  };
  configurePairingSessions(work => work(tx as unknown as Prisma.TransactionClient));
  for (const [side, actor] of [["owner", owner], ["phone", phone]] as const) {
    const handle = await runWithTenant(actor.tenantId, () => startPairingSession(actor, side, "synthetic"));
    const sessionId = sessions.get(side);
    if (!handle || !sessionId) throw Error("Missing synthetic session");
    actor.sessionId = sessionId;
    secrets.set(sessionId, handle);
  }
});
afterAll(() => { vi.unstubAllEnvs(); });

const paths = ["issue", "list", "revoke", "enroll", "delegation/begin", "delegation/prove",
  "delegation/review", "delegation/decide"];

function fixture() {
  // Exercise the real authority queries against synthetic rows, no privileged connection.
  const lookup = vi.fn(async (_query: { where: {
    side: string; revokedAt: null; authenticatedAt: { lte: Date }; expiresAt: { gt: Date };
  } }) => null as { id: string } | null);
  const intent = vi.fn();
  const receipt = vi.fn();
  const challenge = vi.fn();
  const list = vi.fn(async () => []);
  const tx = {
    user: { findFirst: async () => ({ id: owner.userId }) },
    pairingSession: { findFirst: lookup },
    pairingIntent: { findFirst: intent },
    pairingReceipt: { findFirst: receipt },
    pairingChallenge: { findFirst: challenge },
    deviceCredential: { findMany: list },
  };
  tenantTx.mockReset().mockImplementation(work => work(tx));
  const router = pairingRouter(protocol, work => work(tx as unknown as Prisma.TransactionClient));

  async function post(path: string, actor?: Scope, body: unknown = {}, auth = actor ?? owner) {
    const layer = router.stack.find(l => l.route?.path === "/" + path);
    expect(layer?.route?.stack).toHaveLength(2);
    expect(layer?.route?.stack[0].handle).toBe(authMiddleware);
    const handler = layer?.route?.stack[1].handle as unknown as (req: Request, res: unknown) => Promise<void>;
    const req: Request = Object.create(request);
    req.auth = { tenantId: auth.tenantId, userId: auth.userId, role: "owner", pushSessionId: owner.sessionId };
    req.body = body;
    const secret = actor ? secrets.get(actor.sessionId) ?? "invalid" : "";
    const authorization = "Bearer synthetic";
    Object.defineProperties(req, {
      method: { value: "POST" }, secure: { value: true }, originalUrl: { value: "/" + path },
      rawHeaders: { value: [pairingHeader, secret, "Authorization", authorization] },
      headers: { value: { [pairingHeader]: secret, authorization } },
      headersDistinct: { value: { [pairingHeader]: [secret], authorization: [authorization] } },
    });
    const res = { set: vi.fn(), status: vi.fn().mockReturnThis(), json: vi.fn() };
    capturePairingHandle(req, Object.assign(new EventEmitter(), res) as unknown as import("express").Response, vi.fn());
    await runWithTenant(auth.tenantId, () => handler(req, res));
    expect(takePairingHandle(req)).toBeUndefined();
    expect(res.set).toHaveBeenCalledWith("Cache-Control", "no-store");
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
  }
  return { lookup, post, intent, receipt, challenge, list };
}

it.each(paths)("rejects membership, push identity and client assertions alone for POST /%s", async path => {
  const { post, lookup } = fixture();
  expect(await post(path, undefined, { ...owner, confirmed: true })).toEqual({ status: 403, body: { error: "denied" } });
  expect(lookup).not.toHaveBeenCalled();
});

it.each(paths)("requires a current scoped session of the correct side on /%s", async path => {
  const { lookup, post } = fixture();
  const isPhone = ["enroll", "delegation/begin", "delegation/prove"].includes(path);
  const actor = isPhone ? phone : owner;
  expect((await post(path, actor)).status).toBe(403);
  expect(lookup).toHaveBeenCalledWith({
    where: { tenantId: owner.tenantId, userId: owner.userId, id: actor.sessionId,
      side: isPhone ? "phone" : "owner", revokedAt: null,
      authenticatedAt: { lte: expect.any(Date) }, expiresAt: { gt: expect.any(Date) } },
    select: { id: true },
  });
  expect(tenantTx).not.toHaveBeenCalled();
});

it.each(["revoked", "expired", "future", "phone"])("blocks %s records before owner revocation", async state => {
  const { post, lookup } = fixture();
  const now = Date.now();
  const session = {
    side: state === "phone" ? "phone" : "owner",
    revokedAt: state === "revoked" ? new Date(now) : null,
    authenticatedAt: new Date(now + (state === "future" ? 60000 : -60000)),
    expiresAt: new Date(now + (state === "expired" ? 0 : 120000)),
  };
  lookup.mockImplementationOnce(async ({ where }) =>
    session.side === where.side && session.revokedAt === where.revokedAt &&
    session.authenticatedAt <= where.authenticatedAt.lte && session.expiresAt > where.expiresAt.gt
      ? { id: owner.sessionId } : null);
  expect((await post("revoke", owner, v.revoke.request)).status).toBe(403);
  expect(tenantTx).not.toHaveBeenCalled();
});

it("does not reuse a previous session check after revocation or an authority outage", async () => {
  const { post, lookup, list } = fixture();
  lookup.mockResolvedValueOnce({ id: owner.sessionId });
  expect(await post("list", owner)).toEqual({ status: 200, body: { devices: [] } });
  expect((await post("list", owner)).status).toBe(403);
  lookup.mockRejectedValueOnce(Error("private"));
  expect(await post("list", owner)).toEqual({ status: 503, body: { error: "unavailable" } });
  expect(list).toHaveBeenCalledTimes(1);
});

it.each(["tenantId", "userId"])("rejects middleware %s mismatch before privileged access", async field => {
  const { post, lookup } = fixture();
  expect((await post("list", { ...owner, [field]: "other" })).status).toBe(403);
  expect(lookup).not.toHaveBeenCalled();
});

it("only attempts enrollment through an approved unclaimed phone grant", async () => {
  const { post, lookup, intent } = fixture();
  lookup.mockResolvedValueOnce({ id: phone.sessionId });
  expect((await post("enroll", phone, v.enroll.request)).status).toBe(403);
  expect(intent).toHaveBeenCalledWith({ where: { tenantId: owner.tenantId, userId: owner.userId,
    phoneSession: phone.sessionId, challengeHash: v.challengeHash, decision: "APPROVE", claimedAt: null } });
  expect(tenantTx).not.toHaveBeenCalled();
});

it("cannot approve without a fresh server-side receipt for the reviewed purpose", async () => {
  const { post, lookup, intent, challenge, receipt } = fixture();
  const now = Date.now();
  lookup.mockResolvedValue({ id: owner.sessionId });
  intent.mockResolvedValue({ ...owner, ...d.begin.request, challengeHash: v.challengeHash,
    id: d.begin.response.intentId, phoneSession: phone.sessionId,
    createdAt: new Date(now - 1000), reviewedAt: new Date(now - 500) });
  challenge.mockResolvedValue({ ...owner, challengeHash: v.challengeHash, version: 1n,
    issuedAt: new Date(now - 2000), expiresAt: new Date(now + 60000), consumedAt: null });
  expect((await post("delegation/decide", owner, { ...d.decide.request, receiptId: "client" })).status).toBe(400);
  expect((await post("delegation/decide", owner, d.decide.request)).status).toBe(403);
  expect(receipt).toHaveBeenCalledWith({ where: { ...owner, consumedAt: null,
    purposeHash: expect.stringMatching(/^[0-9a-f]{64}$/) } });
});

it("never swaps owner and phone handles or falls back to a client-supplied scope", async () => {
  const { post, lookup } = fixture();
  expect((await post("list", phone)).status).toBe(403);
  expect((await post("enroll", owner, v.enroll.request)).status).toBe(403);
  expect((await post("issue", { ...owner, sessionId: "invalid" })).status).toBe(403);
  expect(lookup).not.toHaveBeenCalled();
});

it("fails closed when the session authority is disabled", async () => {
  const { post, lookup } = fixture();
  vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "false");
  try {
    expect(await post("list", owner)).toEqual({ status: 503, body: { error: "unavailable" } });
    expect(lookup).not.toHaveBeenCalled();
  } finally {
    vi.stubEnv("PAIRING_PASSWORD_SESSIONS", "true");
  }
});
