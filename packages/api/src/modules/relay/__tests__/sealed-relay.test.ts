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
import { randomBytes, randomUUID, type KeyObject } from "node:crypto";
import { ZodError } from "zod";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../../lib/redis", () => {
  const lists = new Map<string, string[]>();
  const control = { failPublish: false, failNotes: false };
  const counters = new Map<string, number>();
  const notes = new Map<string, Set<string>>();
  const ttls: number[] = [];
  const channels: ((channel: string, message: string) => void)[] = [];
  const down = async () => { throw new Error("registry unavailable (test)"); };
  const redis: any = {
    get: down, set: down, del: down, sadd: down, srem: down,
    smembers: async (key: string) => {
      if (!key.startsWith("relay:sess:readers:") || control.failNotes) return down();
      return [...(notes.get(key) ?? [])];
    },
    multi: () => ({ sadd: (key: string, ...members: string[]) => ({ expire: (_key: string, seconds: number) => ({ exec: async () => {
      ttls.push(seconds);
      if (control.failNotes) return [[new Error("not noted (test)"), null], [null, 0]];
      notes.set(key, new Set([...(notes.get(key) ?? []), ...members]));
      return [[null, members.length], [null, 1]];
    } }) }) }),
    on: (event: string, listener: (channel: string, message: string) => void) => { if (event === "message") channels.push(listener); },
    removeAllListeners: () => undefined, subscribe: async () => 1, unsubscribe: async () => 1, quit: async () => "OK",
    lrange: async (key: string) => lists.get(key) ?? [],
    incr: async (key: string) => { counters.set(key, (counters.get(key) ?? 0) + 1); return counters.get(key)!; },
    expire: async () => 1,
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
  return { redis, __sealedTest: { lists, control, counters, notes, channels, ttls } };
});

// Enrolled identity keys: sealed key id -> live P-256 public key hex. Every phone has a login of its own, named after it.
vi.mock("../../media/caller-identity", () => {
  const live = new Map<string, string>();
  const store = { down: false };
  return {
    liveCallerKey: async (_actor: unknown, c: { kind: string; credentialId: string; keyId: string }) =>
      live.get(`${c.kind}.${c.credentialId}.${c.keyId}`) ?? null,
    livePhoneKeys: async (a: { tenantId: string; userId: string }, take: number) => {
      if (store.down) throw new Error("the database does not answer (test)");
      return a.tenantId !== "tenant-a" || a.userId !== "user-1" ? [] :
      [...live].filter(([kid]) => kid.startsWith("phone.")).reverse().slice(0, take).map(([kid, publicKey]) => {
        const [, installationId, keyId] = kid.split(".");
        return { installationId, keyId, publicKey, pushSession: "login " + kid };
      });
    },
    __live: live, __store: store,
  };
});

import * as redisModule from "../../../lib/redis";
import * as callerModule from "../../media/caller-identity";
import { AppError } from "../../../middleware/error";
import { relayRouter, relayState, SEALED_EVENTS_PER_MINUTE, SEALED_LOGINS_PER_USER, SEALED_LOOKUPS_PER_MINUTE, SEALED_STREAM_MAX_MS } from "../router";
import { SealedFrameSchema, SealedKeyFrameSchema, frameContext, wrapContext, SEALED_APPROVAL_PLACEHOLDER, type SealedKeyFrame } from "../sealed";
import { createRedisRegistryStore } from "../registry-store";
import { HOST_LIVE_CACHE_MS } from "../sealed-session";
import {
  acceptAgreement, agreementKey, commandKey, gcmOpen, keyFrame, openKeyFrame, peer, receiver, sealFrame, wrapKey, type Peer,
} from "./sealed-reference";

const { __live: live, __store: credentials } = callerModule as unknown as { __live: Map<string, string>; __store: { down: boolean } };
/** Enrol a peer's device key under its sealed key id, as the server would hold it (uncompressed P-256 hex). */
const enrol = (p: Peer) => {
  const jwk = p.device.publicKey.export({ format: "jwk" });
  live.set(p.keyId, "04" + Buffer.from(jwk.x!, "base64url").toString("hex") + Buffer.from(jwk.y!, "base64url").toString("hex"));
};
const HOST_CID = "0b1c2d3e-4f50-4612-8a3b-4c5d6e7f8091";
const [PHONE_1, PHONE_2, PHONE_9] = ["1", "2", "9"].map(n =>
  `phone.${n.repeat(8)}-1111-4111-8111-111111111111.${n.repeat(8)}-2222-4222-8222-222222222222`) as [string, string, string];
const peersRoute = () => handler(relayRouter, "get", "/sessions/:id/sealed-peers");
const { lists: store, control, counters, notes, channels, ttls } = (redisModule as unknown as {
  __sealedTest: { lists: Map<string, string[]>; control: { failPublish: boolean; failNotes: boolean }; counters: Map<string, number>;
    notes: Map<string, Set<string>>; channels: ((channel: string, message: string) => void)[]; ttls: number[] };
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

const events = handler(relayRouter, "get", "/sessions/:id/events");

/**
 * Status as the app's error middleware would send it; any other error fails the test. `login`: the phone whose login
 * asks (null: a login with no phone key); by default the phone that made the frame, else the first phone.
 */
async function call(h: any, req: { params?: any; body?: any; query?: any; user?: string; login?: string | null; token?: string }) {
  const login = req.login === undefined ? req.body?.kid ?? req.body?.sender?.keyId ?? PHONE_1 : req.login;
  const res: any = { statusCode: 200, headers: {}, status(c: number) { this.statusCode = c; return this; },
    json(b: unknown) { this.body = b; return this; }, setHeader() { return this; }, set(k: string, v: string) { this.headers[k] = v; return this; } };
  let err: unknown;
  await h({ params: req.params ?? {}, query: req.query ?? {}, headers: req.token ? { authorization: `Bearer ${req.token}` } : {}, body: req.body ?? {},
    auth: { tenantId: "tenant-a", userId: req.user ?? "user-1", role: "member", pushSessionId: login === null ? undefined : "login " + login },
    on: () => {} }, res, (e?: unknown) => { err = e; });
  if (err instanceof AppError) return { status: err.statusCode, code: err.code, body: undefined, headers: {} as Record<string, string> };
  if (err instanceof ZodError) return { status: 400, code: undefined, body: undefined, headers: {} as Record<string, string> };
  if (err) throw err;
  return { status: res.statusCode, code: undefined, body: res.body, headers: res.headers as Record<string, string> };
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
    control.failPublish = control.failNotes = false;
    notes.clear();
    channels.length = 0;
    counters.clear();
    live.clear();
    host = peer(`executor.${HOST_CID}.hk1`);
    phone = peer(PHONE_1);
    enrol(host);
    enrol(phone);
    const reg = await call(register, { body: { surface: "cli", sealed: { computerId: HOST_CID, keyId: "hk1" } } });
    expect(reg.status).toBe(201);
    expect(reg.body).toMatchObject({ sealed: true });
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
    await call(postEvent, { params: { id: sessionId }, body: hostKf });
    await call(postEvent, { params: { id: sessionId }, body: sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "audit", summary: PRIVATE }) });
    const frame = SealedFrameSchema.parse(relayed(sessionId, "events")[1]);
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
    const phone2 = peer(PHONE_2);
    enrol(phone2);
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
    expect(() => onHost(sealFrame(p1key, sessionId, "commands", 1, phone.keyId, 6, { type: "approve", actionId: "a1" }))).toThrow(/dialog/);
    expect(() => onHost(sealFrame(p1key, sessionId, "commands", 1, phone.keyId, 7, { type: "kill" }))).toThrow(/steer/);
  });

  it("a phone left out of a new epoch (revoked) can neither read new frames nor keep writing in the old epoch", async () => {
    const kept = peer(PHONE_2);
    enrol(kept);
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

describe("sealed sessions (ONY-15 increment 2): host identity, binding gate, no downgrade", () => {
  let host: Peer, phone: Peer, sessionId: string, contentKey: Buffer;
  const SEALED_REG = { surface: "cli", sealed: { computerId: HOST_CID, keyId: "hk1" } };
  const ev = (body: unknown, user?: string) => call(postEvent, { params: { id: sessionId }, body, user });
  const cmd = (body: unknown, user?: string) => call(postCommand, { params: { id: sessionId }, body, user });
  const steerKey = (p: Peer) => commandKey(p.agreement.privateKey, host.agreement.pub, sessionId, 1, p.keyId, host.keyId);

  beforeEach(async () => {
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "true");
    relayState.sessions.clear();
    store.clear();
    live.clear();
    control.failPublish = control.failNotes = false;
    notes.clear();
    channels.length = 0;
    counters.clear();
    host = peer(`executor.${HOST_CID}.hk1`);
    phone = peer(PHONE_1);
    enrol(host);
    enrol(phone);
    const reg = await call(register, { body: SEALED_REG });
    sessionId = (reg.body as { sessionId: string }).sessionId;
    contentKey = randomBytes(32);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("registration: only a live enrolled host key makes a session sealed; flag off ignores the field as before", async () => {
    expect(relayState.sessions.get(sessionId)!.sealed).toEqual({ hostKid: host.keyId });
    expect((await call(register, { body: { ...SEALED_REG, sealed: { computerId: HOST_CID, keyId: "other" } } })).status).toBe(409);
    expect((await call(register, { body: { ...SEALED_REG, sealed: { computerId: HOST_CID.toUpperCase(), keyId: "hk1" } } })).status).toBe(400);
    expect((await call(register, { body: { ...SEALED_REG, sealed: { computerId: HOST_CID, keyId: "a.b" } } })).status).toBe(400);
    expect((await call(register, { body: { ...SEALED_REG, sealed: { computerId: HOST_CID, keyId: "hk1", label: "x" } } })).status).toBe(400);
    expect((await call(register, { body: { ...SEALED_REG, label: "Private repo" } })).status).toBe(400);
    expect((await call(register, { body: { ...SEALED_REG, cwd: "/Users/x/private" } })).status).toBe(400);
    expect((await call(register, { body: { ...SEALED_REG, surface: "bogus" } })).status).toBe(400);
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "false");
    const off = await call(register, { body: SEALED_REG });
    expect(off.status).toBe(201);
    expect(off.body).not.toHaveProperty("sealed");
    expect(relayState.sessions.get((off.body as { sessionId: string }).sessionId)!.sealed).toBeUndefined();
  });

  it("a session registered without a host key accepts no sealed frame", async () => {
    const plain = (await call(register, { body: { surface: "cli" } })).body as { sessionId: string };
    const kf = keyFrame(host, plain.sessionId, 1, contentKey, [{ keyId: phone.keyId, agreementPub: phone.agreement.pub }]);
    expect((await call(postEvent, { params: { id: plain.sessionId }, body: kf })).status).toBe(409);
    expect(stored(plain.sessionId, "events")).toEqual([]);
  });

  it("events: only the registered host key, with a binding that verifies, wrapping only for live paired phones", async () => {
    const recipients = [{ keyId: phone.keyId, agreementPub: phone.agreement.pub }];
    // Same key id, someone else's device key (a relay-made or stolen-id announce).
    expect((await ev(keyFrame(peer(host.keyId), sessionId, 1, contentKey, recipients))).status).toBe(409);
    // A different (even enrolled) executor is not this session's host.
    const other = peer(`executor.${HOST_CID}.hk2`);
    enrol(other);
    expect((await ev(keyFrame(other, sessionId, 1, contentKey, recipients))).status).toBe(409);
    expect((await ev(sealFrame(contentKey, sessionId, "events", 1, other.keyId, 1, { type: "audit", summary: "x" }))).status).toBe(409);
    // Wraps: an unenrolled phone, or a non-phone recipient, is refused.
    const stranger = peer(PHONE_9);
    expect((await ev(keyFrame(host, sessionId, 1, contentKey, [...recipients, { keyId: stranger.keyId, agreementPub: stranger.agreement.pub }]))).status).toBe(409);
    expect((await ev(keyFrame(host, sessionId, 1, contentKey, [{ keyId: other.keyId, agreementPub: other.agreement.pub }]))).status).toBe(409);
    // A binding made for another session does not transfer.
    expect((await ev(keyFrame(host, "sess_other", 1, contentKey, recipients))).status).toBe(409);
    expect(stored(sessionId, "events")).toEqual([]);
    expect((await ev(keyFrame(host, sessionId, 1, contentKey, recipients))).status).toBe(202);
    expect((await ev(sealFrame(contentKey, sessionId, "events", 1, host.keyId, 1, { type: "audit", summary: "x" }))).status).toBe(202);
    // Host key revoked: no new key frame, the peer directory refuses, and once the
    // short liveness cache lapses neither content events nor phone commands pass.
    live.delete(host.keyId);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + HOST_LIVE_CACHE_MS + 1 });
    try {
      expect((await ev(sealFrame(contentKey, sessionId, "events", 1, host.keyId, 2, { type: "audit", summary: "x" }))).status).toBe(409);
      expect((await cmd(sealFrame(steerKey(phone), sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "x" }))).status).toBe(409);
    } finally { vi.useRealTimers(); }
    expect((await ev(keyFrame(host, sessionId, 2, contentKey, recipients))).status).toBe(409);
    expect((await call(peersRoute(), { params: { id: sessionId } })).status).toBe(409);
  });

  it("commands: only live paired phones, with a verifying binding; a revoked phone is cut off at once", async () => {
    expect((await cmd(keyFrame(phone, sessionId, 1, null, []))).status).toBe(202);
    const stranger = peer(PHONE_9);
    expect((await cmd(keyFrame(stranger, sessionId, 1, null, []))).status).toBe(409);
    expect((await cmd(keyFrame(peer(phone.keyId), sessionId, 1, null, []))).status).toBe(409);
    expect((await cmd(keyFrame(host, sessionId, 1, null, []))).status).toBe(409); // the host is not a phone
    expect((await cmd(sealFrame(steerKey(phone), sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "x" }))).status).toBe(202);
    expect((await cmd(sealFrame(steerKey(phone), sessionId, "commands", 1, "not-a-kid", 2, { type: "steer", message: "x" }))).status).toBe(409);
    live.delete(phone.keyId);
    expect((await cmd(sealFrame(steerKey(phone), sessionId, "commands", 1, phone.keyId, 3, { type: "steer", message: "x" }))).status).toBe(409);
    expect(stored(sessionId, "cmds")).toHaveLength(2);
  });

  it("no downgrade: readable content is refused on a sealed session, even with the flag turned off", async () => {
    for (const flag of ["true", "false"]) {
      vi.stubEnv("RELAY_SEALED_ENVELOPE", flag);
      for (const body of [
        { type: "agent-turn", summary: PRIVATE }, { type: "output", textB64: "eA==" }, { type: "audit", summary: PRIVATE },
        { type: "approval-request", actionId: "a1", kind: "shell.exec", dialogText: PRIVATE },
        { type: "panel-snapshot", company: { name: "Private Co" }, agents: [], routines: [], month: { inputTokens: 0, outputTokens: 0 } },
      ]) expect((await ev(body)).status, flag + " " + body.type).toBe(409);
      expect((await cmd({ type: "steer", message: PRIVATE })).status).toBe(409);
    }
    expect(stored(sessionId, "events").join("\n") + stored(sessionId, "cmds").join("\n")).not.toContain("billing");
    // Control frames stay readable so the server can act on them.
    expect((await ev({ type: "approval-request", actionId: "a1", kind: "shell.exec", dialogText: SEALED_APPROVAL_PLACEHOLDER })).status).toBe(202);
    expect((await ev({ type: "approval-request", actionId: "review_ap_0123abcd", kind: "command-review.v1",
      dialogText: "Review on computer only: ap_0123abcd", commandRisks: ["unknown"] })).status).toBe(202);
    expect((await ev({ type: "status", state: "running" })).status).toBe(202);
    expect((await cmd({ type: "kill" })).status).toBe(202);
    // A plaintext session is unchanged.
    const plain = (await call(register, { body: { surface: "cli" } })).body as { sessionId: string };
    expect((await call(postEvent, { params: { id: plain.sessionId }, body: { type: "audit", summary: "ok" } })).status).toBe(202);
  });

  it("receipts (RELAY_COMMAND_RECEIPTS): a readable Stop keeps its id, nothing else about receipts is readable", async () => {
    const commandId = "m-0123456789";
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
    // An instruction and its ids, a turn and a receipt travel sealed only.
    expect((await cmd({ type: "steer", message: PRIVATE, commandId, turnId: "t-1" })).status).toBe(409);
    expect((await ev({ type: "turn", turnId: "t-1" })).status).toBe(409);
    expect((await ev({ type: "command-receipt", commandId, outcome: "signalled" })).status).toBe(409);
    expect((await cmd({ type: "kill", commandId: "short" })).status).toBe(400);
    expect(stored(sessionId, "cmds")).toEqual([]);
    // A turn id beside a Stop would tell the server something: it is not taken along.
    expect(await cmd({ type: "kill", commandId, turnId: "t-1" })).toMatchObject({ status: 202, body: { success: true, commandId, duplicate: false } });
    expect(relayed(sessionId, "cmds")).toEqual([{ type: "kill", commandId }]);
  });

  it("receipts switched off: a Stop on a sealed session is what it was", async () => {
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "false");
    expect(await cmd({ type: "kill", commandId: "m-0123456789" })).toMatchObject({ status: 202, body: { success: true } });
    expect(relayed(sessionId, "cmds")).toEqual([{ type: "kill" }]);
  });

  it("peer directory: host key plus live paired phones only, owner-scoped, flag-gated, not cached", async () => {
    const got = await call(peersRoute(), { params: { id: sessionId } });
    expect(got.status).toBe(200);
    expect(got.headers["Cache-Control"]).toBe("private, no-store");
    // `now`: the clock that stamps the commands, so that a computer can tell the age of one without its own.
    const { now, ...answer } = got.body as { now: string };
    expect(Math.abs(Date.now() - Date.parse(now))).toBeLessThan(60_000);
    expect(new Date(now).toISOString()).toBe(now);
    // `you`: the key of the login that asks; null for a login without one, such as the computer's own.
    expect(answer).toEqual({ sessionId, host: { kid: host.keyId, publicKey: live.get(host.keyId) },
      phones: [{ kid: phone.keyId, publicKey: live.get(phone.keyId) }], you: phone.keyId });
    expect((await call(peersRoute(), { params: { id: sessionId }, login: null })).body).toMatchObject({ you: null });
    expect((await call(peersRoute(), { params: { id: sessionId }, user: "user-2" })).status).toBe(404);
    const plain = (await call(register, { body: { surface: "cli" } })).body as { sessionId: string };
    expect((await call(peersRoute(), { params: { id: plain.sessionId } })).status).toBe(404);
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "false");
    expect((await call(peersRoute(), { params: { id: sessionId } })).status).toBe(404);
  });

  it("rate limits: content events and store lookups each have their own bound per login of a user; plaintext relay calls have none", async () => {
    counters.clear();
    const kf = keyFrame(host, sessionId, 1, contentKey, [{ keyId: phone.keyId, agreementPub: phone.agreement.pub }]);
    expect((await ev(kf)).status).toBe(202);
    const [lookups] = [...counters.keys()];
    expect(lookups).toBe(`rl:relay:sealed-lookups:tenant-a:user-1:login ${host.keyId}`); // per login of the user
    for (const login of [host.keyId, phone.keyId, PHONE_1]) counters.set(`rl:relay:sealed-lookups:tenant-a:user-1:login ${login}`, SEALED_LOOKUPS_PER_MINUTE);
    const buffered = stored(sessionId, "events").length;
    expect((await ev(kf)).status).toBe(429);
    expect((await cmd(sealFrame(steerKey(phone), sessionId, "commands", 1, phone.keyId, 1, { type: "steer", message: "x" }))).status).toBe(429);
    expect((await call(peersRoute(), { params: { id: sessionId } })).status).toBe(429);
    expect(stored(sessionId, "events")).toHaveLength(buffered);
    // Content still flows, another user is not affected, and Stop is never limited here.
    const content = (n: number) => sealFrame(contentKey, sessionId, "events", 1, host.keyId, n, { type: "agent-turn", summary: "x" });
    expect((await ev(content(1))).status).toBe(202);
    expect((await call(peersRoute(), { params: { id: sessionId }, user: "user-2" })).status).toBe(404);
    // A removed phone whose access token still runs uses up its own share, never the computer's.
    counters.set(`rl:relay:sealed-events:tenant-a:user-1:login ${phone.keyId}`, SEALED_EVENTS_PER_MINUTE);
    expect((await ev(content(2))).status).toBe(202);
    counters.set(`rl:relay:sealed-events:tenant-a:user-1:login ${host.keyId}`, SEALED_EVENTS_PER_MINUTE);
    expect((await ev(content(3))).status).toBe(429);
    expect((await cmd({ type: "kill" })).status).toBe(202);
    counters.clear();
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "false");
    expect((await ev(content(3))).status).toBe(400);
    expect((await call(peersRoute(), { params: { id: sessionId } })).status).toBe(404);
    expect(counters.size).toBe(0);
  });

  it("the registry keeps sealed mode: stored with the record, and a malformed sealed field is not trusted", async () => {
    const saved: string[] = [];
    const reg = createRedisRegistryStore({
      get: async () => saved.at(-1) ?? null, del: async () => 1, srem: async () => 1, smembers: async () => [],
      eval: async (_s: string, _n: number, ...rest: (string | number)[]) => { saved.push(String(rest[3])); return String(rest[3]); },
    });
    const record = relayState.sessions.get(sessionId)!;
    expect((await reg.save(record, "create"))!.sealed).toEqual({ hostKid: host.keyId });
    expect((await reg.load("tenant-a", sessionId))!.sealed).toEqual({ hostKid: host.keyId });
    saved.push(JSON.stringify({ ...JSON.parse(saved[0]!), sealed: { hostKid: host.keyId, extra: 1 } }));
    expect(await reg.load("tenant-a", sessionId)).toBeUndefined();
  });
});

describe("increment 4: the session is bound to the lasting phone key", () => {
  let host: Peer, phone: Peer, sessionId: string, contentKey: Buffer;
  const wrapFor = (...ps: Peer[]) => ps.map(p => ({ keyId: p.keyId, agreementPub: p.agreement.pub }));
  const ev = (body: unknown) => call(postEvent, { params: { id: sessionId }, body, login: null });
  const cmd = (body: unknown, login?: string | null) => call(postCommand, { params: { id: sessionId }, body, login });
  const content = (ctr: number, epoch = 1) => sealFrame(contentKey, sessionId, "events", epoch, host.keyId, ctr, { type: "agent-turn", summary: PRIVATE });
  const steer = (p: Peer, ctr: number) => sealFrame(commandKey(p.agreement.privateKey, host.agreement.pub, sessionId, 1, p.keyId, host.keyId),
    sessionId, "commands", 1, p.keyId, ctr, { type: "steer", message: "x" });
  const read = (login?: string | null, after = 0) =>
    call(poll, { params: { id: sessionId }, query: { include: "sealed", after: String(after) }, login });
  const types = (r: { body: any }) => r.body.events.map((e: any) => e.type);

  beforeEach(async () => {
    vi.stubEnv("RELAY_SEALED_ENVELOPE", "true");
    relayState.sessions.clear();
    store.clear();
    live.clear();
    control.failPublish = control.failNotes = false;
    notes.clear();
    channels.length = 0;
    counters.clear();
    host = peer(`executor.${HOST_CID}.hk1`);
    phone = peer(PHONE_1);
    enrol(host);
    enrol(phone);
    const reg = await call(register, { body: { surface: "cli", sealed: { computerId: HOST_CID, keyId: "hk1" } } });
    sessionId = (reg.body as { sessionId: string }).sessionId;
    contentKey = randomBytes(32);
  });
  afterEach(() => vi.unstubAllEnvs());

  it("a phone that is gone reads nothing from the next poll on, also not what is already buffered; control frames go on", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    await ev(content(1));
    await ev({ type: "status", state: "running" });
    const before = await read();
    expect(types(before)).toEqual(["sealed-key", "sealed", "status"]);
    expect(before.body).not.toHaveProperty("sealed");
    live.delete(phone.keyId);
    const after = await read();
    expect(types(after)).toEqual(["status"]);
    expect(after.body).toMatchObject({ sealed: "refused", lastSeq: 3 });
    // Without the opt-in nothing is refused and the answer is the old one.
    expect((await call(poll, { params: { id: sessionId } })).body).not.toHaveProperty("sealed");
  });

  it("a poll asks after it has read the buffer: a phone removed in between gets nothing of it", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    await ev(content(1));
    const { redis } = redisModule as unknown as { redis: { lrange(key: string): Promise<string[]> } };
    const { lrange } = redis;
    redis.lrange = async key => { const rows = await lrange(key); live.delete(phone.keyId); return rows; };
    try { expect((await read()).body).toMatchObject({ events: [], sealed: "refused", lastSeq: 2 }); } finally { redis.lrange = lrange; }
  });

  it("when the database does not answer nothing sealed is given out or taken: 503, and an open stream ends", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    const out: string[] = [];
    let ended = false, close = () => {};
    const res: any = { writeHead: () => res, write: (s: string) => { out.push(s); return true; }, end: () => { ended = true; } };
    await events({ params: { id: sessionId }, query: { include: "sealed" }, headers: {},
      auth: { tenantId: "tenant-a", userId: "user-1", role: "member", pushSessionId: "login " + phone.keyId },
      on: (_e: string, f: () => void) => { close = f; } }, res, () => {});
    const held = out.length;
    expect(out.join("")).toContain("sealed-key");
    credentials.down = true;
    try {
      for (const listener of channels) listener("c", JSON.stringify({ ...content(1), sessionId, seq: 2, ts: "t" }));
      await vi.waitFor(() => expect(ended).toBe(true));
      expect(out).toHaveLength(held);
      expect((await read()).status).toBe(503);
      expect((await ev(content(1))).status).toBe(503);
      expect((await cmd(steer(phone, 1))).status).toBe(503);
    } finally { credentials.down = false; close(); }
  });

  it("the note of the readers outlives the computer's repeat of its key frame (every 20 minutes)", async () => {
    ttls.length = 0;
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    expect(ttls).toHaveLength(1);
    expect(ttls[0]).toBeGreaterThanOrEqual(2 * 20 * 60);
  });

  it("a removed phone cannot use up the looks of the computer", async () => {
    for (let i = 0; i <= SEALED_LOOKUPS_PER_MINUTE; i++) await call(peersRoute(), { params: { id: sessionId } });
    expect((await call(peersRoute(), { params: { id: sessionId } })).status).toBe(429);
    expect((await call(peersRoute(), { params: { id: sessionId }, login: null })).status).toBe(200);
  });

  it("two logins without an id do not share one bound, and no token stands in Redis", async () => {
    const look = (token: string) => call(peersRoute(), { params: { id: sessionId }, login: null, token });
    const [one, two] = [randomUUID(), randomUUID()].map(id => `head.${id}.sign`) as [string, string];
    for (let i = 0; i <= SEALED_LOOKUPS_PER_MINUTE; i++) await look(one);
    expect((await look(one)).status).toBe(429);
    expect((await look(one.replace(/sign$/, "sigm"))).status).toBe(429); // another spelling of the signature is the same login
    expect((await look(two)).status).toBe(200);
    expect([...counters.keys()].join()).not.toContain(one.split(".")[1]!);
  });

  it("all logins of a user together have a ceiling; what one login is refused does not count for the others", async () => {
    const look = (login: string, user?: string) => call(peersRoute(), { params: { id: sessionId }, login, user });
    const total = "rl:relay:sealed-lookups-user:tenant-a:user-1";
    counters.clear();
    for (let i = 0; i < SEALED_LOOKUPS_PER_MINUTE + 50; i++) await look(PHONE_1);
    expect(counters.get(total)).toBe(SEALED_LOOKUPS_PER_MINUTE);
    counters.set(total, SEALED_LOOKUPS_PER_MINUTE * SEALED_LOGINS_PER_USER);
    expect((await look("a new login")).status).toBe(429);
    expect((await look("a new login", "user-2")).status).toBe(404); // another user of the workspace is not affected
    const content = (n: number) => sealFrame(contentKey, sessionId, "events", 1, host.keyId, n, { type: "agent-turn", summary: "x" });
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    counters.clear();
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    expect((await ev(content(1))).status).toBe(202);
    counters.set("rl:relay:sealed-events-user:tenant-a:user-1", SEALED_EVENTS_PER_MINUTE * SEALED_LOGINS_PER_USER);
    expect((await ev(content(2))).status).toBe(429);
    expect((await cmd({ type: "kill" })).status).toBe(202);
  });

  it("only the login of the key reads and writes: not another login of the same person, not one without an id", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    for (const other of [PHONE_2, null]) {
      expect((await read(other)).body, String(other)).toMatchObject({ events: [], sealed: "refused" });
      expect((await cmd(steer(phone, 1), other)).status, String(other)).toBe(409);
      expect((await cmd(keyFrame(phone, sessionId, 1, null, []), other)).status, String(other)).toBe(409);
    }
    expect(stored(sessionId, "cmds")).toEqual([]);
    expect((await cmd(steer(phone, 1))).status).toBe(202);
  });

  it("content stops the moment a phone that can open it is gone, and goes on in an epoch without it", async () => {
    const kept = peer(PHONE_2);
    enrol(kept);
    await ev(keyFrame(host, sessionId, 1, contentKey, []));
    expect((await ev(content(1))).status).toBe(202); // an epoch starts without a reader
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone, kept)));
    // A later key frame with fewer wraps takes nobody's key back.
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(kept)));
    expect((await ev(content(2))).status).toBe(202);
    live.delete(phone.keyId);
    const held = stored(sessionId, "events").length;
    expect(await ev(content(3))).toMatchObject({ status: 409, code: "SEALED_READERS_CHANGED" });
    expect(await ev(keyFrame(host, sessionId, 2, contentKey, wrapFor(phone, kept)))).toMatchObject({ status: 409, code: "SEALED_READERS_CHANGED" });
    expect(stored(sessionId, "events")).toHaveLength(held);
    expect((await ev(keyFrame(host, sessionId, 2, contentKey, wrapFor(kept)))).status).toBe(202);
    expect((await ev(content(1, 2))).status).toBe(202);
  });

  it("a lost note refuses, a Redis that cannot be read says so, and a key frame that could not be noted is not published", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, []));
    notes.clear();
    expect(await ev(content(1))).toMatchObject({ status: 409, code: "SEALED_READERS_CHANGED" });
    const held = stored(sessionId, "events").length;
    control.failNotes = true;
    expect((await ev(content(1))).status).toBe(503);
    expect((await ev(keyFrame(host, sessionId, 2, contentKey, []))).status).toBe(503);
    expect(stored(sessionId, "events")).toHaveLength(held);
  });

  it("a paired key is told apart: its frames get a code, and no computer may wrap for it", async () => {
    const old = peer("device.dev-1.pk1");
    enrol(old); // even if some store still called it live
    expect(await cmd(keyFrame(old, sessionId, 1, null, []))).toMatchObject({ status: 409, code: "LASTING_KEY_REQUIRED" });
    expect(await cmd(steer(old, 1))).toMatchObject({ status: 409, code: "LASTING_KEY_REQUIRED" });
    expect(await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(old)))).toMatchObject({ status: 409, code: undefined });
    expect((await call(peersRoute(), { params: { id: sessionId } })).body.phones.map((p: any) => p.kid)).toEqual([phone.keyId]);
    expect(stored(sessionId, "events").concat(stored(sessionId, "cmds"))).toEqual([]);
  });

  it("a new key on the same phone does not inherit the session of the old one", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    live.delete(phone.keyId);
    const again = peer(PHONE_9);
    enrol(again);
    expect((await cmd(steer(phone, 1))).status).toBe(409);
    // Its own announcement goes to the computer, which asks the owner; the content of the old epoch is closed to all.
    expect((await cmd(keyFrame(again, sessionId, 1, null, []))).status).toBe(202);
    expect(await ev(content(1))).toMatchObject({ status: 409, code: "SEALED_READERS_CHANGED" });
  });

  it("an open stream asks before every sealed frame, keeps the order, and ends sealed delivery after an hour", async () => {
    await ev(keyFrame(host, sessionId, 1, contentKey, wrapFor(phone)));
    const out: string[] = [];
    const res: any = { writeHead: () => res, write: (s: string) => { out.push(s); return true; }, end: () => undefined };
    let close = () => {};
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    try {
      await events({ params: { id: sessionId }, query: { include: "sealed" }, headers: {},
        auth: { tenantId: "tenant-a", userId: "user-1", role: "member", pushSessionId: "login " + phone.keyId },
        on: (_e: string, f: () => void) => { close = f; } }, res, () => {});
      const push = async (seq: number, frame: object) => {
        for (const listener of channels) listener("c", JSON.stringify({ ...frame, sessionId, seq, ts: "t" }));
        await new Promise(r => setTimeout(r, 5));
      };
      const seen = () => out.splice(0).map(s => /"type":"([a-z-]+)"/.exec(s)?.[1] ?? /^event: ([a-z-]+)/.exec(s)?.[1] ?? s);
      expect(seen()).toEqual(["sealed-key"]);
      const both = [push(2, content(1)), push(3, { type: "status", state: "running" })];
      await Promise.all(both);
      expect(seen()).toEqual(["sealed", "status"]);
      const key = live.get(phone.keyId)!;
      live.delete(phone.keyId);
      await push(4, content(2));
      await push(5, content(3));
      await push(6, { type: "status", state: "running" });
      expect(seen()).toEqual(["sealed-refused", "status"]);
      live.set(phone.keyId, key);
      await push(7, content(4));
      expect(seen()).toEqual(["sealed"]);
      vi.setSystemTime(now + SEALED_STREAM_MAX_MS);
      await push(8, content(5));
      expect(seen()).toEqual(["sealed-refused"]);
    } finally { vi.useRealTimers(); close(); }
  });
});
