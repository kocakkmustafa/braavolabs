/**
 * ONY-15: the relay forwards sealed frames but cannot read them.
 *
 * Drives the real relay router and bus against an in-memory Redis stand-in.
 * Registry calls fail, so the router uses its in-memory registry, as it does
 * during a registry outage; the buffer write keeps the bus contract (payload
 * with the server seq spliced in). The Lua lifecycle branches are covered for
 * all frames by router.test.ts; the sealed branch reuses the same publishFrame.
 * The client side is the test-only reference (sealed-reference.ts).
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { randomBytes, type KeyObject } from "node:crypto";
import { ZodError } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../lib/redis", () => {
  const lists = new Map<string, string[]>();
  const control = { failPublish: false };
  const down = async () => { throw new Error("registry unavailable (test)"); };
  const redis: any = {
    get: down, set: down, del: down, sadd: down, srem: down, smembers: down,
    lrange: async (key: string) => lists.get(key) ?? [],
    eval: async (_script: string, numKeys: number, ...rest: (string | number)[]) => {
      const keys = rest.slice(0, numKeys).map(String);
      const argv = rest.slice(numKeys).map(String);
      if (control.failPublish) throw new Error("publish failed (test)");
      const seq = Number(argv[4]);
      lists.set(keys[0]!, [...(lists.get(keys[0]!) ?? []), `${argv[0]!.slice(0, -1)},"seq":${seq}}`]);
      return seq;
    },
    duplicate: () => redis,
  };
  return { redis, __sealedTest: { lists, control } };
});

import * as redisModule from "../../../lib/redis";
import { AppError } from "../../../middleware/error";
import { relayRouter, relayState } from "../router";
import { SealedFrameSchema, SealedKeyFrameSchema, frameContext, wrapContext, type SealedKeyFrame } from "../sealed";
import {
  acceptAgreement, agreementKey, commandKey, gcmOpen, keyFrame, openKeyFrame, peer, receiver, sealFrame, wrapKey, type Peer,
} from "./sealed-reference";

const { lists: store, control } = (redisModule as unknown as {
  __sealedTest: { lists: Map<string, string[]>; control: { failPublish: boolean } };
}).__sealedTest;

function handler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find((l: any) => l.route?.path === path && l.route.methods[method]);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next: any) => Promise<void>;
}
const register = handler(relayRouter, "post", "/sessions");
const postEvent = handler(relayRouter, "post", "/sessions/:id/events");
const postCommand = handler(relayRouter, "post", "/sessions/:id/commands");
const poll = handler(relayRouter, "get", "/sessions/:id/events/poll");

/** Status as the app's error middleware would send it; any other error fails the test. */
async function call(h: any, req: { params?: any; body?: any; query?: any; user?: string }) {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: unknown) { this.body = b; return this; } };
  let err: unknown;
  await h({ params: req.params ?? {}, query: req.query ?? {}, headers: {}, body: req.body ?? {},
    auth: { tenantId: "tenant-a", userId: req.user ?? "user-1", role: "member" }, on: () => {} }, res, (e?: unknown) => { err = e; });
  if (err instanceof AppError) return { status: err.statusCode, body: undefined };
  if (err instanceof ZodError) return { status: 400, body: undefined };
  if (err) throw err;
  return { status: res.statusCode, body: res.body };
}

const PRIVATE = "Private plan: move the billing customers to the new vendor on Monday";
const stored = (sessionId: string, dir: "events" | "cmds") => store.get(`relay:sess:${dir}:buf:tenant-a:${sessionId}`) ?? [];
/** Drop the server envelope (sessionId, seq, ts) to get the client frame back. */
const strip = (ev: any) => { const { sessionId: _s, seq: _q, ts: _t, ...frame } = ev; return frame; };
const relayed = (sessionId: string, dir: "events" | "cmds") => stored(sessionId, dir).map(r => strip(JSON.parse(r)));

describe("relay with sealed frames (ONY-15)", () => {
  let host: Peer, phone: Peer, sessionId: string, contentKey: Buffer, hostKf: SealedKeyFrame;
  const trust = (...ps: Peer[]) => new Map<string, KeyObject>(ps.map(p => [p.keyId, p.device.publicKey]));

  beforeEach(async () => {
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "true");
    relayState.sessions.clear();
    store.clear();
    control.failPublish = false;
    host = peer("host-key-1");
    phone = peer("phone-key-1");
    const reg = await call(register, { body: { surface: "cli" } });
    expect(reg.status).toBe(201);
    sessionId = (reg.body as { sessionId: string }).sessionId;
    contentKey = randomBytes(32);
    hostKf = keyFrame(host, sessionId, 1, contentKey, [{ keyId: phone.keyId, agreementPub: phone.agreement.pub }]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("flag OFF: a sealed body fails the plaintext schemas exactly as before, and nothing is stored", async () => {
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "false");
    const frame = sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "agent-turn", summary: PRIVATE });
    expect((await call(postEvent, { params: { id: sessionId }, body: frame })).status).toBe(400);
    expect((await call(postCommand, { params: { id: sessionId }, body: frame })).status).toBe(400);
    expect(stored(sessionId, "events")).toEqual([]);
    expect(stored(sessionId, "cmds")).toEqual([]);
  });

  it("stores and forwards the ciphertext unchanged, with no plaintext anywhere on the relay", async () => {
    const inner = { type: "agent-turn", summary: PRIVATE };
    const frame = sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, inner);
    expect((await call(postEvent, { params: { id: sessionId }, body: hostKf })).status).toBe(202);
    expect((await call(postEvent, { params: { id: sessionId }, body: frame })).status).toBe(202);

    const raw = stored(sessionId, "events");
    expect(raw).toHaveLength(2);
    for (const needle of [PRIVATE, "billing", "vendor", Buffer.from(PRIVATE).toString("base64"), Buffer.from(PRIVATE).toString("base64url")]) {
      expect(raw.join("\n")).not.toContain(needle);
    }
    // Not redacted: `ct` is one long base64url run that redact() would have replaced.
    expect(JSON.parse(raw[1]!)).toMatchObject({ ...frame, sessionId, seq: 2 });

    // Older companions never receive sealed frames; opted-in ones get them unchanged.
    expect((await call(poll, { params: { id: sessionId } })).body).toMatchObject({ events: [], lastSeq: 2 });
    const fresh = await call(poll, { params: { id: sessionId }, query: { include: "sealed" } });
    const [kf, f] = (fresh.body as { events: unknown[] }).events.map(strip);
    const key = openKeyFrame(phone, host.device.publicKey, sessionId, SealedKeyFrameSchema.parse(kf));
    expect(receiver(sessionId, "events", () => key, () => 1)(SealedFrameSchema.parse(f))).toEqual(inner);

    // Once the flag is off, frames still buffered are not delivered either.
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "false");
    expect((await call(poll, { params: { id: sessionId }, query: { include: "sealed" } })).body).toMatchObject({ events: [] });
  });

  it("nothing the relay holds can decrypt: public keys, bindings and wraps are not enough", async () => {
    const frame = sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "output", textB64: Buffer.from(PRIVATE).toString("base64") });
    await call(postEvent, { params: { id: sessionId }, body: hostKf });
    await call(postEvent, { params: { id: sessionId }, body: frame });
    const [kf, f] = relayed(sessionId, "events");

    // The best a relay can do: its own X25519 key against every public key it saw.
    const relayKey = agreementKey();
    for (const pub of [kf.sender.agreementPub, phone.agreement.pub]) {
      const kek = wrapKey(relayKey.privateKey, pub, sessionId, 1, host.keyId, phone.keyId);
      expect(() => gcmOpen(kek, kf.wraps[0].nonce, kf.wraps[0].ct, wrapContext(1, host.keyId, phone.keyId))).toThrow();
    }
    for (const guess of [Buffer.from(kf.sender.agreementPub, "base64url"), Buffer.from(phone.agreement.pub, "base64url"), Buffer.alloc(32)]) {
      expect(() => gcmOpen(guess, f.nonce, f.ct, frameContext(sessionId, "events", 1, host.keyId, 1))).toThrow();
    }
    // And no relay source file can: no private-key or decrypt primitive outside tests.
    const dir = join(__dirname, "..");
    for (const file of readdirSync(dir).filter(n => n.endsWith(".ts"))) {
      expect(readFileSync(join(dir, file), "utf8"), file)
        .not.toMatch(/createDecipheriv|diffieHellman|hkdfSync|privateKey|from ["'][^"']*sealed-reference/);
    }
  });

  it("a key announce injected or altered by the relay is refused, so the host never derives a key with it", async () => {
    const relayKey = agreementKey();
    const genuine = keyFrame(phone, sessionId, 1, null, []);
    const injected = { ...genuine, sender: { ...genuine.sender, agreementPub: relayKey.pub } };
    expect(() => acceptAgreement(trust(phone), sessionId, injected)).toThrow(/binding/);
    const impostor = peer(phone.keyId); // relay's own device key under the phone's key id
    expect(() => acceptAgreement(trust(phone), sessionId, keyFrame(impostor, sessionId, 1, null, []))).toThrow(/binding/);
    expect(acceptAgreement(trust(phone), sessionId, genuine)).toBe(phone.agreement.pub);
    // Same for the phone checking a host key frame signed by an untrusted device.
    expect(() => openKeyFrame(phone, peer("x").device.publicKey, sessionId, hostKf)).toThrow(/binding/);
  });

  it("tampering, cross-session or cross-direction reuse, sender swap and replay are rejected", async () => {
    await call(postEvent, { params: { id: sessionId }, body: sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "audit", summary: PRIVATE }) });
    const frame = SealedFrameSchema.parse(relayed(sessionId, "events")[0]);
    const anyKey = () => contentKey;
    const one = () => 1;

    const flipped = Buffer.from(frame.ct, "base64url");
    flipped[0]! ^= 1;
    expect(() => receiver(sessionId, "events", anyKey, one)({ ...frame, ct: flipped.toString("base64url") })).toThrow();
    expect(() => receiver("sess_other", "events", anyKey, one)(frame)).toThrow();
    expect(() => receiver(sessionId, "commands", anyKey, one)(frame)).toThrow();
    expect(() => receiver(sessionId, "events", anyKey, one)({ ...frame, ctr: 2 })).toThrow();
    expect(() => receiver(sessionId, "events", anyKey, one)({ ...frame, kid: phone.keyId })).toThrow();

    const open = receiver(sessionId, "events", anyKey, one);
    expect(open(frame)).toEqual({ type: "audit", summary: PRIVATE });
    expect(() => open(frame)).toThrow(/replayed/);
  });

  it("commands: each phone has its own key and counter; only verified phones are heard", async () => {
    const phone2 = peer("phone-key-2");
    const accepted = new Map<string, string>();
    for (const p of [phone, phone2]) {
      expect((await call(postCommand, { params: { id: sessionId }, body: keyFrame(p, sessionId, 1, null, []) })).status).toBe(202);
    }
    for (const kf of relayed(sessionId, "cmds")) {
      const frame = SealedKeyFrameSchema.parse(kf);
      accepted.set(frame.sender.keyId, acceptAgreement(trust(phone, phone2), sessionId, frame));
    }
    const send = (p: Peer, ctr: number, message: string) => {
      const key = commandKey(p.agreement.privateKey, host.agreement.pub, sessionId, 1, p.keyId, host.keyId);
      return call(postCommand, { params: { id: sessionId }, body: sealFrame(key, sessionId, "commands", 1, p.keyId, ctr, { type: "steer", message }) });
    };
    expect((await send(phone, 1, PRIVATE)).status).toBe(202);
    expect((await send(phone2, 1, "second phone")).status).toBe(202);

    const onHost = receiver(sessionId, "commands", (epoch, kid) => {
      const pub = accepted.get(kid);
      return epoch === 1 && pub ? commandKey(host.agreement.privateKey, pub, sessionId, 1, kid, host.keyId) : undefined;
    }, () => 1);
    const frames = relayed(sessionId, "cmds").slice(2).map(f => SealedFrameSchema.parse(f));
    expect(frames.map(onHost)).toEqual([{ type: "steer", message: PRIVATE }, { type: "steer", message: "second phone" }]);
    expect(stored(sessionId, "cmds").join("\n")).not.toContain("billing");

    // A phone cannot pose as the other one, and a sealed approve or kill is not honoured.
    const p1key = commandKey(phone.agreement.privateKey, host.agreement.pub, sessionId, 1, phone.keyId, host.keyId);
    expect(() => onHost(sealFrame(p1key, sessionId, "commands", 1, phone2.keyId, 5, { type: "steer", message: "x" }))).toThrow();
    expect(() => onHost(sealFrame(p1key, sessionId, "commands", 1, phone.keyId, 6, { type: "approve", actionId: "a1" }))).toThrow(/steer/);
    expect(() => onHost(sealFrame(p1key, sessionId, "commands", 1, phone.keyId, 7, { type: "kill" }))).toThrow(/steer/);
  });

  it("a phone left out of a new epoch (revoked) can neither read new frames nor keep writing in the old epoch", async () => {
    const kept = peer("phone-key-2");
    const epoch2Key = randomBytes(32);
    await call(postEvent, { params: { id: sessionId }, body: keyFrame(host, sessionId, 2, epoch2Key, [{ keyId: kept.keyId, agreementPub: kept.agreement.pub }]) });
    await call(postEvent, { params: { id: sessionId }, body: sealFrame(epoch2Key, sessionId, "events", 2, host.keyId, 1, { type: "agent-turn", summary: PRIVATE }) });
    const [rk, rf] = relayed(sessionId, "events");

    expect(() => openKeyFrame(phone, host.device.publicKey, sessionId, SealedKeyFrameSchema.parse(rk))).toThrow(/no key/);
    const forged = { ...SealedKeyFrameSchema.parse(rk), wraps: [{ ...rk.wraps[0], keyId: phone.keyId }] };
    expect(() => openKeyFrame(phone, host.device.publicKey, sessionId, forged)).toThrow();
    // Its epoch-1 key does not open epoch-2 content.
    expect(() => gcmOpen(contentKey, rf.nonce, rf.ct, frameContext(sessionId, "events", 2, host.keyId, 1))).toThrow();
    const key = openKeyFrame(kept, host.device.publicKey, sessionId, SealedKeyFrameSchema.parse(rk));
    expect(receiver(sessionId, "events", () => key, () => 2)(SealedFrameSchema.parse(rf))).toEqual({ type: "agent-turn", summary: PRIVATE });

    // Writing: the moment the host rotates to epoch 2 (before any phone writes in it),
    // an epoch-1 command from the revoked phone is refused.
    const keys = new Map([
      [`1|${phone.keyId}`, commandKey(host.agreement.privateKey, phone.agreement.pub, sessionId, 1, phone.keyId, host.keyId)],
      [`2|${kept.keyId}`, commandKey(host.agreement.privateKey, kept.agreement.pub, sessionId, 2, kept.keyId, host.keyId)],
    ]);
    let hostEpoch = 1;
    const onHost = receiver(sessionId, "commands", (e, kid) => keys.get(`${e}|${kid}`), () => hostEpoch);
    const old = commandKey(phone.agreement.privateKey, host.agreement.pub, sessionId, 1, phone.keyId, host.keyId);
    expect(onHost(sealFrame(old, sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "before" })))
      .toEqual({ type: "steer", message: "before" });
    hostEpoch = 2; // host rotates on revoke
    expect(() => onHost(sealFrame(old, sessionId, "commands", 1, phone.keyId, 99, { type: "steer", message: "late" }))).toThrow(/retired/);
    const keptKey = commandKey(kept.agreement.privateKey, host.agreement.pub, sessionId, 2, kept.keyId, host.keyId);
    expect(onHost(sealFrame(keptKey, sessionId, "commands", 2, kept.keyId, 1, { type: "steer", message: "ok" })))
      .toEqual({ type: "steer", message: "ok" });
  });

  it("commands: bounds, key-frame, owner and lifecycle rules hold; a sealed frame is never a Stop", async () => {
    const key = commandKey(phone.agreement.privateKey, host.agreement.pub, sessionId, 1, phone.keyId, host.keyId);
    const cmd = sealFrame(key, sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "x" });
    const huge = sealFrame(key, sessionId, "commands", 1, phone.keyId, 2, { type: "steer", message: "y".repeat(20_000) });
    expect((await call(postCommand, { params: { id: sessionId }, body: huge })).status).toBe(400);
    expect((await call(postCommand, { params: { id: sessionId }, body: hostKf })).status).toBe(400); // only the host wraps

    expect((await call(postCommand, { params: { id: sessionId }, body: cmd, user: "user-2" })).status).toBe(404);
    expect((await call(postEvent, { params: { id: sessionId }, body: hostKf, user: "user-2" })).status).toBe(404);
    expect((await call(postCommand, { params: { id: "sess_missing" }, body: cmd })).status).toBe(404);
    expect(stored(sessionId, "cmds")).toEqual([]);

    expect((await call(postCommand, { params: { id: sessionId }, body: cmd })).status).toBe(202);
    expect(relayState.sessions.get(sessionId)!.status).toBe("active");
    await call(postEvent, { params: { id: sessionId }, body: { type: "status", state: "ended" } });
    const next = sealFrame(key, sessionId, "commands", 1, phone.keyId, 3, { type: "steer", message: "x" });
    expect((await call(postCommand, { params: { id: sessionId }, body: next })).status).toBe(404);
  });

  it("delivery failure: commands and key frames report 503, content events stay best effort", async () => {
    control.failPublish = true;
    const key = commandKey(phone.agreement.privateKey, host.agreement.pub, sessionId, 1, phone.keyId, host.keyId);
    const cmd = sealFrame(key, sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "x" });
    expect((await call(postCommand, { params: { id: sessionId }, body: cmd })).status).toBe(503);
    expect((await call(postEvent, { params: { id: sessionId }, body: hostKf })).status).toBe(503);
    const ev = sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "agent-turn", summary: "x" });
    expect((await call(postEvent, { params: { id: sessionId }, body: ev })).status).toBe(202);
  });

  it("a readable field smuggled next to the ciphertext is refused", async () => {
    const frame = { ...sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "agent-turn", summary: "x" }), summary: PRIVATE };
    expect((await call(postEvent, { params: { id: sessionId }, body: frame })).status).toBe(400);
    expect(stored(sessionId, "events")).toEqual([]);
  });
});
