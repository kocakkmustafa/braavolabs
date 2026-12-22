import { createHash } from "node:crypto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { stopSigningInput, type Stop } from "../stop-authority";
import { verifyPairedChain } from "../../approval/paired-chain";
import receipts from "./audit-receipt-v1.json";

const NOW = 1800000001000;
let tenant: string | undefined = "tenant1";
vi.mock("../../../lib/tenant-context", () => ({ currentTenantId: () => tenant }));
vi.mock("../../approval/grant-clock", () => ({ grantClockIn: async () => new Date(NOW) }));
const store = new Map<string, string>();
const redis = {
  set: vi.fn(async (k: string, v: string, _ex: string, _ttl: number) => { store.set(k, v); }),
  get: vi.fn(async (k: string) => store.get(k) ?? null),
};
vi.mock("../../../lib/redis", () => ({ redis }));
const { commitPairedStop, readPairedStop, rereadPairedStop } = await import("../stop-claim");

const phone = { tenantId: "tenant1", userId: "user1", sessionId: "mobile1" };
const stop: Stop = { tenantId: "tenant1", userId: "user1", sessionId: "desktop1", deviceId: "phone2", keyId: "key2",
  runId: "run1", relaySessionId: "relay1", nonce: "s".repeat(32), expiresAtMs: NOW + 60000 };
const claimId = "0123abcd-0123-4abc-8abc-0123456789ab";
const ref = claimId.replace(/-/g, "");

let pair: CryptoKeyPair;
let other: CryptoKeyPair;
let publicHex: string;
beforeAll(async () => {
  const gen = () => crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  pair = await gen();
  other = await gen();
  publicHex = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
});
beforeEach(() => { vi.stubEnv("PAIRED_PHONE_STOP", "true"); tenant = "tenant1"; store.clear(); vi.clearAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

async function sign(payload: Stop, keys = pair) {
  const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey,
    new TextEncoder().encode(stopSigningInput(payload)!))).toString("base64url");
  return { protocol: "braavo.signed-stop", version: 1, algorithm: "ES256", payload, signature: sig };
}

// A single-link chain whose digest matches braavo.daily.v1 for the Stop receipt.
function link(receiptRef = ref, over: object = {}) {
  const a = receipts.approved;
  const r = { protocol: "braavo.stop-audit", version: 1, receiptRef, actorRef: a.actorRef, deviceRef: a.deviceRef,
    sessionRef: a.sessionRef, phoneSessionRef: a.phoneSessionRef, decision: "STOPPED", decidedAtMs: NOW,
    scope: { ...a.scope, approvalRef: "f".repeat(32) }, ...over };
  const stream = "a".repeat(32);
  const zero = "0".repeat(64);
  const day = Math.floor(NOW / 86400000);
  const digest = createHash("sha256").update(["braavo.daily.v1", stream, 1, NOW, day, 1, zero, zero,
    r.protocol, 1, r.receiptRef, r.actorRef, r.deviceRef, r.sessionRef, r.phoneSessionRef, r.decision, r.decidedAtMs,
    r.scope.tenantRef, r.scope.runRef, r.scope.approvalRef, r.scope.actionRef].join("|")).digest("hex");
  return { stream, position: 1, recordedMs: NOW, day, count: 1, previousDay: zero, digest, receipt: r,
    head: { stream, position: 1, digest } };
}

function tx(opts: { binding?: object | null; claim?: string | null | Error; read?: unknown } = {}) {
  const calls: { sql: string; values: unknown[] }[] = [];
  const binding = opts.binding === undefined ? { ownerSessionId: "desktop1", runId: "run1", relaySessionId: "relay1",
    publicKey: publicHex, deviceId: "phone2", keyId: "key2" } : opts.binding;
  return {
    calls,
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?");
      calls.push({ sql, values });
      if (sql.includes("FROM paired_approvals")) return binding ? [binding] : [];
      if (sql.includes("commit_signed_paired_stop")) {
        if (opts.claim instanceof Error) throw opts.claim;
        return [{ id: opts.claim === undefined ? claimId : opts.claim }];
      }
      if (sql.includes("read_paired_stop_link")) return [{ value: opts.read === undefined ? link() : opts.read }];
      throw new Error("unexpected " + sql);
    },
  };
}
const go = (t: ReturnType<typeof tx>, envelope: unknown, actor = phone, approval = "approval1") =>
  commitPairedStop(t as never, actor, approval, envelope);

it("claims once with server-derived run, relay, sessions and key, then returns the chained Stop", async () => {
  const t = tx();
  const out = await go(t, await sign(stop));
  expect(out?.receipt).toMatchObject({ protocol: "braavo.stop-audit", decision: "STOPPED", receiptRef: ref });
  expect(verifyPairedChain([out!.link], out!.link.head)).toBe(true);
  const claim = t.calls.find(c => c.sql.includes("commit_signed_paired_stop"))!;
  expect(claim.values).toEqual(["tenant1", "user1", "desktop1", "mobile1", publicHex, "phone2", "key2", "run1",
    "relay1", "s".repeat(32), BigInt(stop.expiresAtMs)]);
  const lookup = t.calls[0]!;
  expect(lookup.values).toEqual(["approval1", "tenant1", "user1", "mobile1"]);
});

it("stays OFF, tenant-bound and never claims for a forged, rebound, decision or long-lived envelope", async () => {
  const good = await sign(stop);
  vi.stubEnv("PAIRED_PHONE_STOP", "");
  expect(await go(tx(), good)).toBeNull();
  vi.stubEnv("PAIRED_PHONE_STOP", "true");
  tenant = "tenant2";
  expect(await go(tx(), good)).toBeNull();
  tenant = "tenant1";
  expect(await go(tx({ binding: null }), good)).toBeNull();
  for (const bad of [
    await sign(stop, other),
    await sign({ ...stop, runId: "run2" }),
    await sign({ ...stop, relaySessionId: "relay2" }),
    await sign({ ...stop, sessionId: "desktop2" }),
    await sign({ ...stop, expiresAtMs: NOW + 120001 }),
    await sign({ ...stop, expiresAtMs: NOW }),
    { ...good, protocol: "braavo.signed-approval" },
    null, {},
  ]) {
    const t = tx();
    expect(await go(t, bad)).toBeNull();
    expect(t.calls.some(c => c.sql.includes("commit_signed_paired_stop"))).toBe(false);
  }
});

it("hands the phone exactly the server-derived fields it must sign, only while ON and in its tenant", async () => {
  const { nonce: _nonce, expiresAtMs: _expiry, ...fields } = stop;
  const read = (t: ReturnType<typeof tx>) => readPairedStop(t as never, phone, "approval1");
  const t = tx();
  expect(await read(t)).toEqual(fields);
  expect(t.calls.map(c => c.values)).toEqual([["approval1", "tenant1", "user1", "mobile1"]]);
  expect(await read(tx({ binding: null }))).toBeNull();
  tenant = "tenant2";
  expect(await read(tx())).toBeNull();
  tenant = "tenant1";
  vi.stubEnv("PAIRED_PHONE_STOP", "false");
  expect(await read(tx())).toBeNull();
});

it("treats a replay as no receipt and rolls back a committed row whose readback disagrees", async () => {
  const good = await sign(stop);
  expect(await go(tx({ claim: null }), good)).toBeNull();
  // A database error inside the claim (lock timeout, stream race) is never a silent null.
  await expect(go(tx({ claim: new Error("lock timeout") }), good)).rejects.toThrow("Paired Stop audit failed");
  for (const read of [link("b".repeat(32)), link(ref, { decision: "APPROVED", protocol: "braavo.decision-audit" }),
    link(ref, { decidedAtMs: stop.expiresAtMs }), null, { receipt: {} }]) {
    await expect(go(tx({ read }), good)).rejects.toThrow();
  }
});

it("reads the receipt of this phone's own attempt again, and only that", async () => {
  const out = (await go(tx(), await sign(stop)))!;
  expect(out.attempt).toEqual({ runId: "run1", nonce: stop.nonce });
  const again = (over: { t?: ReturnType<typeof tx>; actor?: typeof phone; approval?: string; nonce?: string } = {}) =>
    rereadPairedStop((over.t ?? tx()) as never, over.actor ?? phone, over.approval ?? "approval1", over.nonce ?? stop.nonce);
  const t = tx();
  expect(await again({ t })).toEqual({ receipt: out.receipt, attempt: out.attempt });
  expect(t.calls).toHaveLength(1); // one read, no claim
  expect(t.calls[0]!.values).toEqual(["tenant1", claimId, "user1"]);
  // The key says nothing about the attempt, and expires.
  const [key, , ex, ttl] = redis.set.mock.calls[0]!;
  expect(key).toMatch(/^paired-stop:[0-9a-f]{64}$/);
  expect([ex, ttl]).toEqual(["EX", 900]);
  for (const over of [{ nonce: "t".repeat(32) }, { approval: "approval2" }, { actor: { ...phone, sessionId: "mobile2" } },
    { actor: { ...phone, userId: "user2" } }]) {
    const none = tx();
    expect(await again({ ...over, t: none })).toBeNull();
    expect(none.calls).toEqual([]);
  }
  expect(await again({ t: tx({ read: null }) })).toBeNull(); // rolled back or access lost
  expect(await again({ t: tx({ read: link("b".repeat(32)) }) })).toBeNull();
  tenant = "tenant2";
  expect(await again()).toBeNull();
  tenant = "tenant1";
  vi.stubEnv("PAIRED_PHONE_STOP", "false");
  expect(await again()).toBeNull();
});

it("records without Redis; only the later read then finds nothing", async () => {
  redis.set.mockRejectedValueOnce(new Error("down"));
  const good = await sign(stop);
  expect((await go(tx(), good))?.receipt.receiptRef).toBe(ref);
  redis.get.mockRejectedValueOnce(new Error("down"));
  expect(await rereadPairedStop(tx() as never, phone, "approval1", stop.nonce)).toBeNull();
  // A store that never answers must not hold the transaction.
  redis.set.mockImplementationOnce(() => new Promise(() => {}));
  const started = Date.now();
  expect((await go(tx(), good))?.receipt.receiptRef).toBe(ref);
  expect(Date.now() - started).toBeLessThan(4000);
});
