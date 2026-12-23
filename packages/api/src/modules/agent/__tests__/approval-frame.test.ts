import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deflateSync } from "node:zlib";
import { computeActionHash } from "../../approval/exact-action";
import { computerAction } from "../computer-step";
import { approvalFrames, inspectPng, sha256, type FrameDeps } from "../approval-frame";
import { memoryFrameStore, frameKey, redisFrameStore, FRAME_MAX_TTL_MS } from "../approval-frame-store";
import type { AuthorityTransaction } from "../../../lib/device-credential-store";

vi.mock("../../../lib/paired-outbox", () => ({ issuePairedGrant: async () => null, readPairedReview: async () => null }));
vi.mock("../../approval/grant-clock", () => ({ grantClockIn: async () => new Date() }));

const FLAGS = [
  "APPROVAL_FRAMES",
  "PAIRED_PHONE_DECISIONS",
  "PAIRED_APPROVAL_OUTBOX",
  "EXACT_ACTION_APPROVAL",
  "RUN_EXECUTION_HOST",
  "COMPUTER_ASSIGNMENTS",
];

function crc32(buf: Buffer) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
// Synthetic grayscale PNG, never a capture.
function png(width = 16, height = 10, extra: Buffer[] = []) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height, 0x80);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    ...extra,
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

const APPROVAL = "p16_0b8f6a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const owner = { tenantId: "tenant", userId: "user", sessionId: "owner" };
const phone = { tenantId: "tenant", userId: "user", sessionId: "phone" };
const ASSIGNMENT = "3f2b8c1a-9d4e-4f6a-8b7c-1d2e3f4a5b6c";

function world(bytes = png()) {
  const now = Date.now();
  const step = {
    op: "click",
    relaySessionId: "relay",
    localTaskId: ASSIGNMENT,
    localActionId: "action",
    computerSessionId: "cs",
    bundleId: "org.example",
    windowId: 7,
    windowTitle: "Shopping list",
    background: true,
    revision: 3,
    pngSha256: sha256(bytes),
    pointsWidth: 16,
    pointsHeight: 10,
    x: 4,
    y: 2,
    capturedAtMs: now - 1000,
    expiresAtMs: now + 50_000,
    assignment: {
      computerId: "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d",
      connectionId: "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d",
      sessionId: "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d",
      runId: "host-run",
      stepId: "step",
      attemptMs: now - 5000,
      revision: 9,
    },
  };
  const action = computerAction("tenant", "run", step);
  const actionHash = computeActionHash(action);
  const binding = {
    approvalId: APPROVAL,
    tenantId: "tenant",
    recipientUserId: "user",
    ownerSessionId: "owner",
    phoneSessionId: "phone",
    publicKey: "k",
    surface: "desktop" as const,
    relaySessionId: "relay",
    localActionId: "action",
    localTaskId: ASSIGNMENT,
    runId: "run",
    pipelineId: "pipe",
    companyId: "co",
    actionHash,
    expiresAt: new Date(now + 40_000),
    revokedAt: null as Date | null,
    claimedAt: new Date(now - 500) as Date | null,
  };
  const grant = { nonce: "n".repeat(32), expiresAt: new Date(now + 40_000), status: "PENDING" };
  const tx = {
    pairedApproval: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) => {
        if (where.approvalId !== binding.approvalId || where.tenantId !== binding.tenantId) return null;
        if ("OR" in where) return binding.revokedAt || grant.status !== "PENDING" ? { approvalId: APPROVAL } : null;
        if (where.ownerSessionId !== binding.ownerSessionId || binding.revokedAt) return null;
        return binding;
      }),
    },
    approval: {
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        where.id === APPROVAL && grant.status === "PENDING" && where.actionHash === binding.actionHash ? grant : null,
      ),
    },
  };
  const transaction: AuthorityTransaction = (work) => work(tx as never);
  const store = memoryFrameStore();
  let live = true;
  const probes: unknown[] = [];
  const deps: FrameDeps = {
    transaction,
    store,
    clock: async () => new Date(),
    readReview: vi.fn(async (_tx, actor, id) =>
      id === APPROVAL && actor.sessionId === binding.phoneSessionId && !binding.revokedAt && grant.status === "PENDING" && binding.claimedAt
        ? {
            binding: { ...binding, revokedAt: null, claimedAt: binding.claimedAt },
            action,
            nonce: grant.nonce,
            deviceId: "dev",
            keyId: "key",
          }
        : null,
    ) as unknown as FrameDeps["readReview"],
    liveAssignment: vi.fn(async (p) => {
      probes.push(p);
      return live;
    }),
  };
  return { bytes, step, binding, grant, deps, store, probes, setLive: (v: boolean) => (live = v), tx };
}

const body = (bytes: Buffer, extra: Record<string, unknown> = {}) => ({
  approvalId: APPROVAL,
  mediaType: "image/png",
  redacted: true,
  pngBase64: bytes.toString("base64"),
  ...extra,
});

describe("approval frame (BIL-05)", () => {
  beforeEach(() => {
    for (const k of FLAGS) vi.stubEnv(k, "true");
  });
  afterEach(() => vi.unstubAllEnvs());

  it("is OFF by default: no deposit and no read", async () => {
    vi.stubEnv("APPROVAL_FRAMES", "");
    const w = world();
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    expect(w.tx.pairedApproval.findFirst).not.toHaveBeenCalled();
  });

  it("delivers the deposited frame only to the claimed phone with full binding and live scope", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    const put = await frames.deposit(owner, body(w.bytes));
    expect(put).toMatchObject({ version: "approval-frame.v1", approvalId: APPROVAL, pngSha256: w.step.pngSha256 });
    expect(put!.expiresAtMs).toBeLessThanOrEqual(w.binding.expiresAt.getTime());
    const got = await frames.read(phone, APPROVAL);
    expect(got?.frame).toMatchObject({ mediaType: "image/png", pngSha256: w.step.pngSha256, width: 16, height: 10 });
    expect(Buffer.from(got!.frame.pngBase64, "base64").equals(w.bytes)).toBe(true);
    expect(got?.frame.expiresAtMs).toBe(Math.min(put!.expiresAtMs, w.binding.expiresAt.getTime(), w.step.expiresAtMs));
    expect(got?.scope).toEqual({ pairedSession: "verified", assignment: "live" });
    expect(got?.serverNowMs).toBeGreaterThanOrEqual(w.step.capturedAtMs);
    expect(got?.binding).toMatchObject({
      approvalId: APPROVAL,
      phoneSessionId: "phone",
      ownerSessionId: "owner",
      nonce: w.grant.nonce,
      assignmentRevision: 9,
      revision: 3,
      assignmentRunId: "host-run",
      localTaskId: ASSIGNMENT,
      pngSha256: w.step.pngSha256,
      grantExpiresAtMs: w.binding.expiresAt.getTime(),
      deviceId: "dev",
      keyId: "key",
      op: "click",
      windowTitle: "Shopping list",
      background: true,
    });
    expect(Object.keys(got!.binding)).toHaveLength(37);
    expect(w.probes).toEqual([
      {
        tenantId: "tenant",
        userId: "user",
        companyId: "co",
        pipelineId: "pipe",
        assignmentId: ASSIGNMENT,
        computerId: w.step.assignment.computerId,
        connectionId: w.step.assignment.connectionId,
        sessionId: w.step.assignment.sessionId,
        runId: "host-run",
        stepId: "step",
        attemptMs: w.step.assignment.attemptMs,
        revision: 9,
      },
    ]);
  });

  it("refuses another phone session, an unclaimed grant and the owner side", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    expect(await frames.read({ ...phone, sessionId: "other" }, APPROVAL)).toBeNull();
    expect(await frames.read(owner, APPROVAL)).toBeNull();
    w.binding.claimedAt = null;
    expect(await frames.read(phone, APPROVAL)).toBeNull();
  });

  it("refuses deposit from another owner session, a decided grant or an expired grant", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit({ ...owner, sessionId: "phone" }, body(w.bytes))).toBeNull();
    w.grant.status = "APPROVED";
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
    w.grant.status = "PENDING";
    w.binding.expiresAt = new Date(Date.now() - 1);
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
  });

  it("refuses at deposit a frame whose digest is not the signed pngSha256", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit(owner, body(png(16, 11)))).toBeNull();
    expect(await w.store.get("tenant", APPROVAL)).toBeNull();
    expect(await frames.deposit(owner, body(w.bytes))).not.toBeNull();
  });

  it("drops a held frame that no longer matches the signed click at read", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    const held = (await w.store.get("tenant", APPROVAL))!;
    await w.store.remove("tenant", APPROVAL);
    await w.store.put({ ...held, nonce: "x".repeat(32) }, 10_000);
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    expect(await w.store.get("tenant", APPROVAL)).toBeNull();
  });

  it("refuses deposit before the phone claim or for another tool", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    w.binding.claimedAt = null;
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
    w.binding.claimedAt = new Date(Date.now() - 1);
    const review = (w.deps.readReview as ReturnType<typeof vi.fn>).getMockImplementation()!;
    (w.deps.readReview as ReturnType<typeof vi.fn>).mockImplementation(async (...args: unknown[]) => {
      const r = await review(...args);
      return r && { ...r, action: { ...r.action, toolName: "computer.type.v1" } };
    });
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
  });

  it("stores the frame while the grant is still locked, so a decision after it always finds it", async () => {
    const w = world();
    let inside = false;
    const put = vi.spyOn(w.store, "put").mockImplementation(async () => inside);
    const transaction: AuthorityTransaction = async (work) => {
      inside = true;
      return await work(w.tx as never).finally(() => (inside = false));
    };
    expect(await approvalFrames({ ...w.deps, transaction }).deposit(owner, body(w.bytes))).not.toBeNull();
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("is write once: a second deposit cannot replace the frame", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit(owner, body(w.bytes))).not.toBeNull();
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
  });

  it("revocation: owner revoke, grant revocation and decision all retire the frame", async () => {
    let w = world();
    let frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    expect(await frames.revoke({ ...owner, sessionId: "intruder" }, { approvalId: APPROVAL })).toBeNull();
    expect(await w.store.get("tenant", APPROVAL)).not.toBeNull();
    expect(await frames.revoke(owner, { approvalId: APPROVAL })).toMatchObject({ revoked: true });
    expect(await frames.read(phone, APPROVAL)).toBeNull();

    w = world();
    frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    w.binding.revokedAt = new Date();
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    expect(await w.store.get("tenant", APPROVAL)).toBeNull();

    w = world();
    frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    w.grant.status = "REJECTED";
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    expect(await w.store.get("tenant", APPROVAL)).toBeNull();
  });

  it("refuses when the assignment is not live or the probe throws", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    w.setLive(false);
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    (w.deps.liveAssignment as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("db"));
    w.setLive(true);
    expect(await frames.read(phone, APPROVAL)).toBeNull();
    expect(await frames.read(phone, APPROVAL)).not.toBeNull();
  });

  it("refuses when revoked while the assignment is being read", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    await frames.deposit(owner, body(w.bytes));
    (w.deps.liveAssignment as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      await w.store.remove("tenant", APPROVAL);
      return true;
    });
    expect(await frames.read(phone, APPROVAL)).toBeNull();
  });

  it("refuses a click without an assignment", async () => {
    const w = world();
    const { assignment: _drop, ...bare } = w.step;
    const action = computerAction("tenant", "run", bare);
    w.binding.actionHash = computeActionHash(action);
    (w.deps.readReview as ReturnType<typeof vi.fn>).mockResolvedValue({
      binding: { ...w.binding },
      action,
      nonce: w.grant.nonce,
      deviceId: "dev",
      keyId: "key",
    });
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit(owner, body(w.bytes))).toBeNull();
    expect(await frames.read(phone, APPROVAL)).toBeNull();
  });

  it("refuses PNG chunks that could carry data, bad CRC and unsupported formats", async () => {
    const good = png();
    const corrupt = Buffer.from(good);
    corrupt[good.length - 20] ^= 0xff;
    expect(inspectPng(corrupt)).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("gAMA", Buffer.alloc(4))]))).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("pHYs", Buffer.alloc(300))]))).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("sRGB", Buffer.alloc(1)), chunk("sRGB", Buffer.alloc(1))]))).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("PLTE", Buffer.alloc(3))]))).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("constructor", Buffer.alloc(0))]))).toBeNull();
    const deep = Buffer.from(good);
    deep[24] = 16;
    deep.writeUInt32BE(crc32(deep.subarray(12, 29)), 29);
    expect(inspectPng(deep)).toBeNull();
    expect(inspectPng(png(2049, 1))).toBeNull();
  });

  it("refuses malformed bodies, non-PNG bytes, metadata chunks and trailing data", async () => {
    const w = world();
    const frames = approvalFrames(w.deps);
    expect(await frames.deposit(owner, body(w.bytes, { redacted: false }))).toBeNull();
    expect(await frames.deposit(owner, body(w.bytes, { mediaType: "image/svg+xml" }))).toBeNull();
    expect(await frames.deposit(owner, body(w.bytes, { extra: 1 }))).toBeNull();
    expect(await frames.deposit(owner, body(Buffer.from("<svg/>".repeat(20))))).toBeNull();
    expect(await frames.deposit(owner, { ...body(w.bytes), pngBase64: "!!!!" + w.bytes.toString("base64") })).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("tEXt", Buffer.from("Comment\0secret"))]))).toBeNull();
    expect(inspectPng(png(16, 10, [chunk("eXIf", Buffer.alloc(8))]))).toBeNull();
    expect(inspectPng(Buffer.concat([png(), Buffer.from([0])]))).toBeNull();
    expect(inspectPng(png(5000, 1))).toBeNull();
    expect(inspectPng(png())).toEqual({ width: 16, height: 10 });
    expect(inspectPng(png(16, 10, [chunk("pHYs", Buffer.alloc(9))]))).toEqual({ width: 16, height: 10 });
  });

  it("rejects ids that are not paired grants without touching the database", async () => {
    const w = world();
    expect(await approvalFrames(w.deps).read(phone, "appr_123")).toBeNull();
    expect(w.deps.readReview).not.toHaveBeenCalled();
  });
});

describe("approval frame store", () => {
  const record = () => ({
    v: 1 as const,
    tenantId: "tenant",
    approvalId: APPROVAL,
    ownerSessionId: "owner",
    phoneSessionId: "phone",
    actionHash: "v1:" + "a".repeat(64),
    nonce: "n",
    sha256: "b".repeat(64),
    width: 1,
    height: 1,
    pngBase64: "AAAA",
    depositedAtMs: 1,
    expiresAtMs: 2,
  });

  it("memory store expires and caps the lifetime at 60 s", async () => {
    let t = 1000;
    const store = memoryFrameStore(() => t);
    expect(await store.put(record(), FRAME_MAX_TTL_MS + 1)).toBe(false);
    expect(await store.put(record(), 0)).toBe(false);
    expect(await store.put(record(), 500)).toBe(true);
    expect(await store.get("tenant", APPROVAL)).not.toBeNull();
    expect(await store.get("other", APPROVAL)).toBeNull();
    t += 500;
    expect(await store.get("tenant", APPROVAL)).toBeNull();
  });

  it("redis store writes once with PX and refuses foreign records", async () => {
    const data = new Map<string, string>();
    const redis = {
      set: vi.fn(async (k: string, v: string, _px: "PX", _ttl: number, _nx: "NX") => (data.has(k) ? null : (data.set(k, v), "OK"))),
      get: vi.fn(async (k: string) => data.get(k) ?? null),
      del: vi.fn(async (k: string) => data.delete(k)),
    };
    const store = redisFrameStore(redis);
    expect(await store.put(record(), 1000)).toBe(true);
    expect(redis.set).toHaveBeenCalledWith(frameKey("tenant", APPROVAL), expect.any(String), "PX", 1000, "NX");
    expect(await store.put(record(), 1000)).toBe(false);
    expect(await store.get("tenant", APPROVAL)).toMatchObject({ sha256: "b".repeat(64) });
    data.set(frameKey("tenant", "p16_x"), JSON.stringify(record()));
    expect(await store.get("tenant", "p16_x")).toBeNull();
    data.set(frameKey("tenant", APPROVAL), "{bad");
    expect(await store.get("tenant", APPROVAL)).toBeNull();
    await store.remove("tenant", APPROVAL);
    expect(data.size).toBe(1);
  });
});
