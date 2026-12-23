import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from "vitest";
import { randomUUID } from "node:crypto";

const deviceFindFirst = vi.hoisted(() => vi.fn());
const executorFindFirst = vi.hoisted(() => vi.fn());
const userFindFirst = vi.hoisted(() => vi.fn());
const sessionCount = vi.hoisted(() => vi.fn());
const activityCreate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    deviceCredential: { findFirst: (...a: unknown[]) => deviceFindFirst(...a) },
    executorCredential: { findFirst: (...a: unknown[]) => executorFindFirst(...a) },
    user: { findFirst: (...a: unknown[]) => userFindFirst(...a) },
    pairingSession: { count: (...a: unknown[]) => sessionCount(...a) },
    activityLog: { create: (...a: unknown[]) => activityCreate(...a) },
  },
}));
const pairing = vi.hoisted(() => ({ on: true, calls: 0 }));
vi.mock("../../../lib/device-credential-store", () => ({
  pairingAuthority: () => pairing.on ? async (action: (tx: unknown) => unknown) => {
    pairing.calls++;
    return action({
      user: { findFirst: (...a: unknown[]) => userFindFirst(...a) },
      deviceCredential: { findFirst: (...a: unknown[]) => deviceFindFirst(...a) },
      pairingSession: { count: (...a: unknown[]) => sessionCount(...a) },
    });
  } : undefined,
}));
const contractOn = vi.hoisted(() => ({ value: true }));
const granted = vi.hoisted(() => vi.fn());
vi.mock("../caller-grants", () => ({ hasCallerGrant: granted }));
vi.mock("../../run/executor-dispatch", () => ({ executorContractEnabled: () => contractOn.value }));
const redisSet = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/redis", () => ({ redis: { set: (...a: unknown[]) => redisSet(...a) } }));

import {
  callerHeader, callerStatement, parseCallerHeader, requireVerifiedCaller, sha256, type CallerClaim,
} from "../caller-identity";
import { requireMediaAccess } from "../media-access";
import { canonical, statement as executorStatement } from "../../run/executor-contract";

const TENANT = "tenant-1";
const USER = "user-1";
const COMPUTER = "6f1c2a3b-4d5e-4f60-8a7b-9c0d1e2f3a4b";
const DEVICE = "phone-1";
const body = { kind: "image", model: "fal-ai/flux/schnell", prompt: "a red bicycle", n: 1, acknowledgedCostUsd: 0.01 };
const target = { provider: "FAL" as const, model: "fal-ai/flux/schnell" };

type Key = { pair: CryptoKeyPair; hex: string };
let keyA: Key;
let keyB: Key;
async function makeKey(): Promise<Key> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
  const raw = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey));
  return { pair, hex: raw.toString("hex") };
}
async function sign(key: Key, text: string) {
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.pair.privateKey, new TextEncoder().encode(text));
  return Buffer.from(sig).toString("base64url");
}

type Opts = Partial<Omit<CallerClaim, "signature">> & {
  key?: Key; tenantId?: string; userId?: string; operation?: string; signedBody?: unknown;
};
async function header(o: Opts = {}) {
  const claim = {
    kind: o.kind ?? "executor", credentialId: o.credentialId ?? COMPUTER, keyId: o.keyId ?? "k1",
    requestId: o.requestId ?? randomUUID(), issuedAtMs: o.issuedAtMs ?? Date.now(),
  } as Omit<CallerClaim, "signature">;
  const text = callerStatement({ tenantId: o.tenantId ?? TENANT, userId: o.userId ?? USER },
    o.operation ?? "media.generate", claim, sha256(canonical(o.signedBody ?? body)));
  const signature = await sign(o.key ?? keyA, text);
  return ["1", claim.kind, claim.credentialId, claim.keyId, claim.requestId, claim.issuedAtMs, signature].join(".");
}

function request(h?: string, extra: Record<string, unknown> = {}) {
  return { auth: { tenantId: TENANT, userId: USER, role: "admin" }, headers: h ? { [callerHeader]: h } : {}, body, ...extra } as any;
}
async function run(req: any, mw = requireVerifiedCaller("media.generate")) {
  let error: any = "not-called";
  await mw(req, {} as any, (err?: unknown) => { error = err; });
  return error;
}
async function generates(req: any, text = body.prompt) {
  try {
    await requireMediaAccess(req, target, text);
    return true;
  } catch {
    return false;
  }
}

beforeAll(async () => {
  keyA = await makeKey();
  keyB = await makeKey();
});
beforeEach(() => {
  vi.clearAllMocks();
  process.env.MEDIA_CALLER_IDENTITY = "true";
  executorFindFirst.mockImplementation(async () => ({ publicKey: keyA.hex }));
  deviceFindFirst.mockImplementation(async () => ({ publicKey: keyA.hex, sessionId: "owner-s", phoneSession: "phone-s" }));
  userFindFirst.mockResolvedValue({ id: USER });
  sessionCount.mockResolvedValue(2);
  activityCreate.mockResolvedValue({ id: "a1" });
  contractOn.value = true;
  pairing.on = true;
  pairing.calls = 0;
  granted.mockResolvedValue(true);
  redisSet.mockResolvedValue("OK");
});
afterEach(() => { delete process.env.MEDIA_CALLER_IDENTITY; });

describe("EK1-06 verified caller identity", () => {
  it("flag OFF: binds nothing, so generation stays denied even with a valid caller", async () => {
    delete process.env.MEDIA_CALLER_IDENTITY;
    const req = request(await header());
    expect(await run(req)).toBeUndefined();
    expect(executorFindFirst).not.toHaveBeenCalled();
    expect(await generates(req)).toBe(false);
  });

  it("verified desktop/CLI executor installation may generate", async () => {
    const req = request(await header());
    expect(await run(req)).toBeUndefined();
    expect(executorFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { tenantId: TENANT, userId: USER, computerId: COMPUTER, keyId: "k1", revokedAt: null },
    }));
    expect(await generates(req)).toBe(true);
  });

  it("a verified installation without a grant for exactly this target may not generate", async () => {
    granted.mockResolvedValue(false);
    const req = request(await header());
    expect(await run(req)).toBeUndefined();
    expect(await generates(req)).toBe(false);
    expect(granted).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT, userId: USER, applicationId: "executor:" + COMPUTER }),
      { operation: "media.generate", ...target });
  });

  it("verified paired phone installation may generate; only enrolled, unrevoked keys count", async () => {
    const req = request(await header({ kind: "device", credentialId: DEVICE }));
    expect(await run(req)).toBeUndefined();
    expect(deviceFindFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ tenantId: TENANT, userId: USER, deviceId: DEVICE, keyId: "k1", revokedAt: null }),
    }));
    const q = sessionCount.mock.calls[0][0].where;
    expect(q).toMatchObject({ tenantId: TENANT, userId: USER, revokedAt: null,
      OR: [{ id: "owner-s", side: "owner" }, { id: "phone-s", side: "phone" }] });
    expect(await generates(req)).toBe(true);
  });

  it("phone identity is read only through the pairing executor; without it phones are refused", async () => {
    expect(await run(request(await header({ kind: "device", credentialId: DEVICE })))).toBeUndefined();
    expect(pairing.calls).toBe(1);
    pairing.on = false;
    deviceFindFirst.mockClear();
    expect((await run(request(await header({ kind: "device", credentialId: DEVICE }))))?.statusCode).toBe(403);
    expect(deviceFindFirst).not.toHaveBeenCalled();
  });

  it("phone whose owner or phone pairing session ended is refused", async () => {
    sessionCount.mockResolvedValue(1);
    expect((await run(request(await header({ kind: "device", credentialId: DEVICE }))))?.statusCode).toBe(403);
    sessionCount.mockResolvedValue(2);
    deviceFindFirst.mockResolvedValue({ publicKey: keyA.hex, sessionId: "same", phoneSession: "same" });
    expect((await run(request(await header({ kind: "device", credentialId: DEVICE }))))?.statusCode).toBe(403);
  });

  it("user who lost enrollment eligibility (role, verified e-mail) is refused for both kinds", async () => {
    userFindFirst.mockResolvedValue(null);
    expect((await run(request(await header()))).statusCode).toBe(403);
    expect((await run(request(await header({ kind: "device", credentialId: DEVICE }))))?.statusCode).toBe(403);
    expect(userFindFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: USER, tenantId: TENANT,
      emailVerifiedAt: { not: null }, role: { in: ["ADMIN", "OWNER"] } } }));
  });

  it("executor keys count only while the executor contract (and so revocation) is on", async () => {
    contractOn.value = false;
    expect((await run(request(await header())))?.statusCode).toBe(403);
    expect(executorFindFirst).not.toHaveBeenCalled();
  });

  it("records the admitted installation in activity_log without input or signature", async () => {
    const h = await header();
    expect(await run(request(h))).toBeUndefined();
    const data = activityCreate.mock.calls[0][0].data;
    expect(data).toMatchObject({ tenantId: TENANT, actor: USER, action: "media.caller.verified",
      resource: "media_caller", resourceId: "executor:" + COMPUTER });
    const logged = JSON.stringify(data);
    expect(logged).not.toContain(body.prompt);
    expect(logged).not.toContain(h.split(".")[6]);
  });

  it("missing or malformed header is refused with 403 and no lookup", async () => {
    for (const h of [undefined, "", "1.executor", "2.executor.a.b.c.1.s", "1.browser.x.k1." + randomUUID() + ".1." + "A".repeat(86)]) {
      const err = await run(request(h));
      expect(err?.statusCode).toBe(403);
    }
    expect(executorFindFirst).not.toHaveBeenCalled();
  });

  it("unknown or revoked installation is refused", async () => {
    executorFindFirst.mockResolvedValue(null);
    const req = request(await header());
    expect((await run(req))?.statusCode).toBe(403);
    expect(await generates(req)).toBe(false);
  });

  it("key of another installation (mismatched signer) is refused", async () => {
    const req = request(await header({ key: keyB }));
    expect((await run(req))?.statusCode).toBe(403);
  });

  it("statement signed for another tenant or user is refused (identity comes from the session)", async () => {
    expect((await run(request(await header({ tenantId: "tenant-2" }))))?.statusCode).toBe(403);
    expect((await run(request(await header({ userId: "user-2" }))))?.statusCode).toBe(403);
  });

  it("a session of another tenant cannot use this installation", async () => {
    executorFindFirst.mockImplementation(async (q: any) => q.where.tenantId === TENANT ? { publicKey: keyA.hex } : null);
    const h = await header({ tenantId: "tenant-2" });
    const req = request(h, { auth: { tenantId: "tenant-2", userId: USER, role: "admin" } });
    expect((await run(req))?.statusCode).toBe(403);
  });

  it("body changed after signing (prompt, model or cost) is refused", async () => {
    const h = await header();
    for (const changed of [{ ...body, prompt: "other" }, { ...body, model: "fal-ai/flux/dev" }, { ...body, acknowledgedCostUsd: 9 }]) {
      expect((await run(request(h, { body: changed })))?.statusCode).toBe(403);
    }
  });

  it("stale or future statements are refused", async () => {
    expect((await run(request(await header({ issuedAtMs: Date.now() - 31_000 }))))?.statusCode).toBe(403);
    expect((await run(request(await header({ issuedAtMs: Date.now() + 6_000 }))))?.statusCode).toBe(403);
  });

  it("replay of the same request id is refused; the nonce is only spent after a valid signature", async () => {
    const h = await header();
    expect(await run(request(h))).toBeUndefined();
    redisSet.mockResolvedValue(null);
    expect((await run(request(h)))?.statusCode).toBe(403);
    redisSet.mockClear();
    await run(request(await header({ key: keyB })));
    expect(redisSet).not.toHaveBeenCalled();
  });

  it("replay store failure fails closed", async () => {
    redisSet.mockRejectedValue(new Error("down"));
    expect((await run(request(await header())))?.statusCode).toBe(403);
  });

  it("offline replay store (queued command that never answers) is refused within the timeout", async () => {
    redisSet.mockImplementation(() => new Promise(() => {}));
    const t0 = Date.now();
    expect((await run(request(await header())))?.statusCode).toBe(403);
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(activityCreate).not.toHaveBeenCalled();
  });

  it("other operations and other signed domains never verify here", async () => {
    expect((await run(request(await header({ operation: "media.preview" }))))?.statusCode).toBe(403);
    const issuedAtMs = Date.now();
    const requestId = randomUUID();
    const foreign = await sign(keyA, executorStatement.enroll({ tenantId: TENANT, userId: USER },
      { computerId: COMPUTER, keyId: "k1", publicKey: keyA.hex, issuedAtMs }));
    const h = ["1", "executor", COMPUTER, "k1", requestId, issuedAtMs, foreign].join(".");
    expect((await run(request(h)))?.statusCode).toBe(403);
  });

  it("revocation after authentication still refuses at dispatch", async () => {
    const req = request(await header());
    expect(await run(req)).toBeUndefined();
    executorFindFirst.mockResolvedValue(null);
    expect(await generates(req)).toBe(false);
  });

  it("masking boundary kept: private or secret input is refused even for a verified caller", async () => {
    for (const text of ["api_key=sk-live-123", "mail me at a@b.example", "see https://internal.example/x"]) {
      const req = request(await header({ signedBody: { ...body, prompt: text } }), { body: { ...body, prompt: text } });
      expect(await run(req)).toBeUndefined();
      expect(await generates(req, text)).toBe(false);
    }
  });

  it("one binding per request: a second caller middleware conflicts", async () => {
    const req = request(await header());
    expect(await run(req)).toBeUndefined();
    req.headers[callerHeader] = await header();
    expect((await run(req))?.statusCode).toBe(403);
    expect(await generates(req)).toBe(false);
  });

  it("parser rejects dots, uppercase UUIDs and non-UUID executor ids", () => {
    const sig = "A".repeat(86);
    const rid = randomUUID();
    expect(parseCallerHeader(`1.executor.${COMPUTER}.k1.${rid}.1.${sig}`)).not.toBeNull();
    expect(parseCallerHeader(`1.executor.${COMPUTER.toUpperCase()}.k1.${rid}.1.${sig}`)).toBeNull();
    expect(parseCallerHeader(`1.executor.phone-1.k1.${rid}.1.${sig}`)).toBeNull();
    expect(parseCallerHeader(`1.device.phone-1.k1.${rid.toUpperCase()}.1.${sig}`)).toBeNull();
    expect(parseCallerHeader(`1.device.phone-1.k1.${rid}.01.${sig}`)).toBeNull();
    expect(parseCallerHeader(["1.device.phone-1.k1", rid, "1", sig].join("."))).not.toBeNull();
    expect(parseCallerHeader(["1.device.phone-1.k1", rid, "1", sig, "x"].join("."))).toBeNull();
  });
});
