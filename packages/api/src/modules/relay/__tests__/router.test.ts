/**
 * Relay router — transport smoke tests against a MOCKED Redis (no live
 * Redis). Exercises register → event publish → companion SSE receipt,
 * companion command → local-session SSE receipt, cross-tenant AND
 * cross-user-same-tenant 404s (owner-binding, adversarial review P2),
 * redaction end-to-end, the P1 restart/sessionId-reuse leak scenario, and
 * the P2-3/P2-4 hardening (confirmed command delivery, DoS caps).
 *
 * Handlers are extracted directly from the Router stack and invoked with a
 * mock req/res/next — same harness convention as webhook/router.test.ts and
 * run/__tests__/explain-router.test.ts. The fake Redis client below
 * implements just enough of the ioredis surface (eval/lrange/
 * duplicate/subscribe/unsubscribe/quit/on) for bus.ts's runEvents-mirrored
 * idiom to work, with `.duplicate()` sharing the same in-memory store/bus so
 * a "companion" subscriber connection sees what a "local session" publish
 * connection writes — mirroring two real, separate Redis connections. It
 * also exposes `__relayTestControls` (test-only) so a single test can force
 * the next publication to fail, simulating a Redis blip for the P2-3
 * confirmed-delivery test.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Router } from "express";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../../middleware/auth", () => ({
  authMiddleware: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

vi.mock("../../../lib/redis", async () => {
  const { mergeRegistryWrite } = await import("./registry-fake");
  interface Shared {
    lists: Map<string, string[]>;
    counters: Map<string, number>;
    strings: Map<string, string>;
    sets: Map<string, Set<string>>;
    failRegistry: boolean;
    channels: Map<string, Set<(msg: string) => void>>;
    forceExecError: boolean;
    now: number;
    expires: Map<string, number>;
    publishFailure?: "abort" | "error";
    pauseExec?: Promise<void>;
    failRead?: boolean;
    duringRead?: () => Promise<void>;
    connections: Set<Map<string, Set<() => void>>>;
  }

  function expireIfNeeded(shared: Shared, key: string) {
    const deadline = shared.expires.get(key);
    if (deadline !== undefined && deadline <= shared.now) {
      shared.expires.delete(key);
      shared.counters.delete(key);
      shared.lists.delete(key);
      shared.strings.delete(key);
      shared.sets.delete(key);
    }
  }

  function registryOp(shared: Shared) {
    if (shared.failRegistry) throw new Error("simulated registry outage");
  }

  function createClient(shared: Shared) {
    const messageHandlers: Array<(ch: string, msg: string) => void> = [];
    const lifecycle = new Map<string, Set<() => void>>();
    shared.connections.add(lifecycle);
    const localSubs = new Map<string, (msg: string) => void>();

    const client: any = {
      get: async (key: string) => { registryOp(shared); expireIfNeeded(shared, key); return shared.strings.get(key) ?? null; },
      set: async (key: string, value: string, mode: string, seconds: number, only?: "NX") => {
        registryOp(shared);
        expireIfNeeded(shared, key);
        if (only === "NX" && shared.strings.has(key)) return null;
        shared.strings.set(key, value);
        if (mode === "EX") shared.expires.set(key, shared.now + seconds); else shared.expires.delete(key);
        return "OK";
      },
      del: async (key: string) => { registryOp(shared); shared.expires.delete(key); return shared.strings.delete(key) || shared.sets.delete(key) ? 1 : 0; },
      sadd: async (key: string, member: string) => {
        registryOp(shared); expireIfNeeded(shared, key);
        const set = shared.sets.get(key) ?? new Set<string>();
        set.add(member); shared.sets.set(key, set); return 1;
      },
      srem: async (key: string, member: string) => { registryOp(shared); expireIfNeeded(shared, key); return shared.sets.get(key)?.delete(member) ? 1 : 0; },
      smembers: async (key: string) => { registryOp(shared); expireIfNeeded(shared, key); return [...(shared.sets.get(key) ?? [])]; },
      incr: async (key: string) => {
        expireIfNeeded(shared, key);
        const v = (shared.counters.get(key) ?? 0) + 1;
        shared.counters.set(key, v);
        return v;
      },
      expire: async (key: string, seconds: number) => {
        expireIfNeeded(shared, key);
        shared.expires.set(key, shared.now + seconds);
        return 1;
      },
      lrange: async (key: string) => {
        if (shared.failRead) throw new Error("simulated queue read failure");
        expireIfNeeded(shared, key);
        const answer = shared.lists.get(key) ?? [];
        const during = shared.duringRead;
        shared.duringRead = undefined;
        await during?.();
        return answer;
      },
      eval: async (_script: string, keys: number, key: string, ...args: (string | number)[]) => {
        expireIfNeeded(shared, key);
        if (key.startsWith("relay:registry:")) {
          registryOp(shared);
          const [index, mode, raw, active, ended] = args.map(String);
          const result = mergeRegistryWrite(shared.strings.get(key), mode, raw);
          if (!result) return null;
          shared.strings.set(key, result.value);
          if (!result.keep) shared.expires.set(key, shared.now + Number(result.ended ? ended : active));
          expireIfNeeded(shared, index);
          shared.sets.set(index, (shared.sets.get(index) ?? new Set()).add(result.id));
          shared.expires.set(index, shared.now + Number(active));
          return result.value;
        }
        if (shared.forceExecError) throw new Error("simulated Redis blip (test-forced)");
        const pause = shared.pauseExec;
        shared.pauseExec = undefined;
        if (pause) await pause;
        if (shared.publishFailure === "abort") return null;
        const registry = String(args[0]);
        const [raw, ttl, cap, direction, proposed, tenant, id, user, mode, endTtl, channel] = args.slice(keys - 1).map(String);
        expireIfNeeded(shared, registry);
        const stored = shared.strings.get(registry);
        let seq = Number(proposed);
        if (stored) {
          const record = JSON.parse(stored);
          if (record.tenantId !== tenant || record.sessionId !== id || record.userId !== user) throw new Error("Identity mismatch");
          if (direction === "commands" && record.status !== "active") return 0;
          seq = Math.max(seq, record.sequence[direction] + 1);
          record.sequence[direction] = seq;
          shared.strings.set(registry, JSON.stringify(record));
        } else if (mode === "durable") return 0;
        if (shared.publishFailure === "error" && direction === "commands") return 0;
        if (stored && Number(endTtl)) {
          const record = JSON.parse(shared.strings.get(registry)!);
          if (record.status === "active") {
            shared.strings.set(registry, JSON.stringify({ ...record, status: "ended" }));
            shared.expires.set(registry, shared.now + Number(endTtl));
          }
        }
        const payload = JSON.stringify({ ...JSON.parse(raw), seq });
        shared.lists.set(key, [...(shared.lists.get(key) ?? []), payload].slice(-Number(cap)));
        shared.expires.set(key, shared.now + Number(ttl));
        if (shared.publishFailure !== "error") shared.channels.get(channel)?.forEach(cb => cb(payload));
        if (keys === 3) {
          const end = String(args[1]);
          shared.strings.set(end, "ended");
          shared.expires.set(end, shared.now + Number(ttl));
          shared.channels.get(end)?.forEach(cb => cb("ended"));
        }
        return shared.publishFailure === "error" ? 0 : seq;
      },
      subscribe: async (channel: string) => {
        const handler = (msg: string) => messageHandlers.forEach((h) => h(channel, msg));
        if (!shared.channels.has(channel)) shared.channels.set(channel, new Set());
        shared.channels.get(channel)!.add(handler);
        localSubs.set(channel, handler);
      },
      unsubscribe: async (channel: string) => {
        const handler = localSubs.get(channel);
        if (handler) shared.channels.get(channel)?.delete(handler);
        localSubs.delete(channel);
      },
      quit: async () => {},
      on: (event: string, cb: any) => {
        if (event === "message") messageHandlers.push(cb);
        else lifecycle.set(event, (lifecycle.get(event) ?? new Set()).add(cb));
        return client;
      },
      removeAllListeners: (event: string) => {
        if (event === "message") messageHandlers.length = 0;
        else lifecycle.delete(event);
        return client;
      },
      duplicate: () => createClient(shared),
    };
    return client;
  }

  const shared: Shared = { lists: new Map(), counters: new Map(), strings: new Map(), sets: new Map(), failRegistry: false, channels: new Map(), forceExecError: false, now: 0, expires: new Map(), connections: new Set() };
  return {
    redis: createClient(shared),
    __relayTestControls: {
      loseNextNotification: () => { shared.channels.clear(); },
      /** Subscribers lose their connection: what is published now reaches none of them. */
      dropConnections: () => {
        shared.channels.clear();
        for (const c of shared.connections) c.get("close")?.forEach(cb => cb());
      },
      restoreConnections: () => { for (const c of shared.connections) c.get("ready")?.forEach(cb => cb()); },
      /** One channel stays silent until the returned function is called. */
      mute: (channel: string) => {
        const heard = shared.channels.get(channel);
        shared.channels.delete(channel);
        return () => { if (heard) shared.channels.set(channel, heard); };
      },
      /** Runs once, after the next queue read was answered and before the reader has the answer. */
      duringNextRead: (run: () => Promise<void>) => { shared.duringRead = run; },
      setReadFailure: (v: boolean) => { shared.failRead = v; },
      setForceExecError: (v: boolean) => { shared.forceExecError = v; },
      setClock: (seconds: number) => { shared.now = seconds; },
      setPublishFailure: (failure?: Shared["publishFailure"]) => { shared.publishFailure = failure; },
      seedLegacyExpiry: (key: string) => { shared.counters.set(key, 1); shared.expires.set(key, shared.now + 3600); },
      keys: (tenantId: string) => {
        for (const key of shared.expires.keys()) expireIfNeeded(shared, key);
        return [...new Set([...shared.counters.keys(), ...shared.lists.keys()])].filter(key => key.includes(`:${tenantId}:`));
      },
      ttl: (key: string) => { expireIfNeeded(shared, key); return shared.expires.get(key); },
      registryKeys: (tenantId: string) => {
        for (const key of shared.expires.keys()) expireIfNeeded(shared, key);
        return [...shared.strings.keys(), ...shared.sets.keys()].filter(key => key.startsWith(`relay:registry:${tenantId}:`));
      },
      setRegistryFailure: (v: boolean) => { shared.failRegistry = v; },
      // The registry is now the durable copy of relayState: reset it with the cache between tests.
      clearRegistry: () => {
        for (const key of [...shared.strings.keys(), ...shared.sets.keys()]) if (key.startsWith("relay:registry:")) { shared.strings.delete(key); shared.sets.delete(key); shared.expires.delete(key); }
      },
      pauseNextExec: () => {
        let resume!: () => void;
        shared.pauseExec = new Promise<void>(resolve => { resume = resolve; });
        return resume;
      },
    },
  };
});

import { createHash } from "node:crypto";
import { relayRouter, relayState } from "../router";
import { registerSession as coreRegisterSession, authorizeCommand, DEFAULT_MAX_SESSIONS_PER_TENANT } from "../relay.core";
import { __relayTestControls, redis } from "../../../lib/redis";
import { getBufferedControlCommands } from "../bus";

function getHandler(router: Router, method: string, path: string) {
  const layer = (router as any).stack.find(
    (l: any) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()],
  );
  if (!layer) throw new Error(`No route ${method} ${path}`);
  const stack = layer.route.stack;
  return stack[stack.length - 1].handle as (req: any, res: any, next?: any) => Promise<void> | void;
}

function mockReq(overrides: Record<string, unknown> = {}) {
  const closeHandlers: Array<() => void> = [];
  const req: any = {
    params: {},
    query: {},
    headers: {},
    body: {},
    auth: { tenantId: "tenant-a", userId: "user-1", role: "member" },
    on: (event: string, cb: () => void) => {
      if (event === "close") closeHandlers.push(cb);
    },
    __close: () => closeHandlers.forEach((cb) => cb()),
    ...overrides,
  };
  return req;
}

function mockRes() {
  const chunks: string[] = [];
  const res: any = {
    statusCode: 200,
    body: undefined,
    headers: {} as Record<string, string>,
    ended: false,
    status(code: number) { this.statusCode = code; return this; },
    json(payload: unknown) { this.body = payload; return this; },
    writeHead(code: number, hdrs: Record<string, string>) {
      this.statusCode = code;
      Object.assign(this.headers, hdrs);
    },
    flushHeaders() {},
    write(chunk: string) { chunks.push(chunk); return true; },
    end() { this.ended = true; },
    chunks,
  };
  return res;
}

async function invoke(handler: any, req: any) {
  const res = mockRes();
  let nextErr: any;
  const next = (err?: any) => { nextErr = err; };
  await handler(req, res, next);
  return { res, nextErr };
}

describe("relay router — transport smoke (mocked Redis)", () => {
  const registerHandler = getHandler(relayRouter, "post", "/sessions");
  const listHandler = getHandler(relayRouter, "get", "/sessions");
  const postEventHandler = getHandler(relayRouter, "post", "/sessions/:id/events");
  const getEventsSSE = getHandler(relayRouter, "get", "/sessions/:id/events");
  const getEventsPoll = getHandler(relayRouter, "get", "/sessions/:id/events/poll");
  const postCommandHandler = getHandler(relayRouter, "post", "/sessions/:id/commands");
  const getCommandsSSE = getHandler(relayRouter, "get", "/sessions/:id/commands");

  const liveReqs: any[] = [];

  beforeEach(() => {
    relayState.sessions.clear();
    __relayTestControls.setForceExecError(false);
    __relayTestControls.setClock(0);
    __relayTestControls.setPublishFailure();
    __relayTestControls.setRegistryFailure(false);
    __relayTestControls.clearRegistry();
    // Deliberately NOT resetting relayState.counter: the fake Redis store
    // (buffers/seq counters, keyed by tenantId+sessionId) is a module-level
    // singleton that lives for the whole test FILE, not per test. Session
    // ids in this suite come from the router's real crypto-random generator
    // anyway (P1 fix), so cross-test key collisions are a non-issue.
    liveReqs.length = 0;
  });

  afterEach(() => {
    // Close every SSE connection opened in the test so its heartbeat
    // setInterval doesn't leak into the next test.
    liveReqs.forEach((r) => r.__close());
  });

  function auth(tenantId: string, userId: string) {
    return { tenantId, userId, role: "member" };
  }

  async function httpRegisterSession(tenantId: string, userId = "u", surface: "desktop" | "cli" = "desktop") {
    const { res } = await invoke(registerHandler, mockReq({ auth: auth(tenantId, userId), body: { surface } }));
    return res.body.sessionId as string;
  }

  async function openEventsSSE(tenantId: string, userId: string, sessionId: string) {
    const req = mockReq({ auth: auth(tenantId, userId), params: { id: sessionId } });
    const res = mockRes();
    liveReqs.push(req);
    await getEventsSSE(req, res);
    return { req, res };
  }

  async function openCommandsSSE(tenantId: string, userId: string, sessionId: string) {
    const req = mockReq({ auth: auth(tenantId, userId), params: { id: sessionId } });
    const res = mockRes();
    liveReqs.push(req);
    await getCommandsSSE(req, res);
    return { req, res };
  }

  it("delivers only the owner command warning to the CLI companion poll", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
    const params = { id: sessionId };
    const card = { type: "approval-request", actionId: "review_ap_12345678", kind: "command-review.v1",
      dialogText: "Review on computer only: ap_12345678", commandRisks: ["secret", "destructive"] };
    const body = { ...card, command: "toy" };
    const denied = await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "other"), params, body }));
    expect(denied.nextErr?.statusCode).toBe(404);
    await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params, body }));
    const { res } = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params, query: {} }));
    expect(res.body.events).toMatchObject([{ ...card, sessionId }]);
    expect(JSON.stringify(res.body.events)).not.toContain("toy");
  });

  it("events/poll returns buffered events after `after` + the ended flag (RN no-SSE path)", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    // Publish two events as the owner.
    for (const ev of [
      { type: "status", state: "running" },
      { type: "output", textB64: Buffer.from("hello").toString("base64") },
    ]) {
      await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: ev }));
    }
    const { res } = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: {} }));
    expect(res.statusCode ?? 200).toBe(200);
    expect(res.body.events.length).toBe(2);
    expect(res.body.lastSeq).toBe(res.body.events[1].seq);
    expect(res.body.ended).toBe(false);
    // Poll again with `after=lastSeq` → no new events.
    const again = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { after: String(res.body.lastSeq) } }));
    expect(again.res.body.events.length).toBe(0);
  });

  const snapshot = {
    type: "panel-snapshot",
    company: { name: "Yula Lab" },
    agents: [
      { id: "ag_9f8e7d6c-5b4a-4c3d-9e2f-1a0b9c8d7e6f", name: "General Manager", role: "ceo", managerId: null, model: "OLLAMA/qwen3:8b", effort: "medium", status: "idle", runsThisMonth: 3 },
      { id: "ag_1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", name: "Market Analyst sk-live_abcdefghijklmnop", role: "market-analyst", managerId: "ag_9f8e7d6c-5b4a-4c3d-9e2f-1a0b9c8d7e6f", model: null, effort: "low", status: "error", runsThisMonth: 0 },
    ],
    routines: [{ id: "rt_0f1e2d3c-4b5a-4968-8776-655443322110", name: "Watch competitors", agentId: "ag_1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d", nextFireAt: "2026-11-01T10:00:00.000Z", lastOutcome: "no-change" }],
    month: { inputTokens: 120, outputTokens: 30 },
  };

  it("panel-snapshot is opt-in: older companions never see it but still move past it", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
    for (const ev of [{ type: "status", state: "running" }, snapshot, { type: "agent-turn", summary: "done" }]) {
      const { res } = await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: ev }));
      expect(res.statusCode).toBe(202);
    }
    const old = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: {} }));
    expect(old.res.body.events.map((e: any) => e.type)).toEqual(["status", "agent-turn"]);
    const fresh = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { include: "panel-snapshot,unknown-thing" } }));
    expect(fresh.res.body.events.map((e: any) => e.type)).toEqual(["status", "panel-snapshot", "agent-turn"]);
    expect(old.res.body.lastSeq).toBe(fresh.res.body.lastSeq);
    // Ids round-trip intact; free-text names are redacted like any other event text.
    const snap = fresh.res.body.events[1];
    expect(snap.agents[1].managerId).toBe("ag_9f8e7d6c-5b4a-4c3d-9e2f-1a0b9c8d7e6f");
    expect(snap.agents[1].name).toBe("Market Analyst «redacted»");
    expect(snap.routines[0].id).toBe("rt_0f1e2d3c-4b5a-4968-8776-655443322110");
    // A snapshot as the last event: the older poller's cursor still advances past it.
    await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: snapshot }));
    const tail = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { after: String(old.res.body.lastSeq) } }));
    expect(tail.res.body.events).toEqual([]);
    expect(tail.res.body.lastSeq).toBe(old.res.body.lastSeq + 1);
  });

  it("panel-snapshot over SSE is opt-in too, and malformed snapshots are refused", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
    const oldStream = await openEventsSSE("tenant-a", "u", sessionId);
    const req = mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { include: "panel-snapshot" } });
    const res = mockRes(); liveReqs.push(req); await getEventsSSE(req, res);
    await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: snapshot }));
    expect(oldStream.res.chunks.join("")).not.toContain("panel-snapshot");
    expect(res.chunks.join("")).toContain("panel-snapshot");
    const bad = await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { ...snapshot, agents: [{ ...snapshot.agents[0], status: "dancing" }] } }));
    expect(bad.res.statusCode === 202).toBe(false);
  });

  it("events/poll is owner-bound: another user in the same tenant gets 404, not the events", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    await invoke(postEventHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "status", state: "running" } }));
    const { res } = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-a", "teammate"), params: { id: sessionId }, query: {} }));
    expect(res.statusCode).toBe(404);
    expect(res.body.events).toBeUndefined();
  });

  it("register → event publish → companion SSE receives it (same owner, two devices)", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const companion = await openEventsSSE("tenant-a", "u", sessionId);
    expect(companion.res.statusCode).toBe(200);
    expect(companion.res.headers["Content-Type"]).toBe("text/event-stream");

    const { res: postRes, nextErr } = await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-a", "u"),
        params: { id: sessionId },
        body: { type: "agent-turn", summary: "Wrote 3 files and ran the tests." },
      }),
    );
    expect(nextErr).toBeUndefined();
    expect(postRes.statusCode).toBe(202);

    const received = companion.res.chunks.join("");
    expect(received).toContain("agent-turn");
    expect(received).toContain("Wrote 3 files and ran the tests.");
  });

  it("companion command → local session's command SSE stream receives it (same owner)", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
    const local = await openCommandsSSE("tenant-a", "u", sessionId);

    const { res: postRes, nextErr } = await invoke(
      postCommandHandler,
      mockReq({
        auth: auth("tenant-a", "u"),
        params: { id: sessionId },
        body: { type: "steer", message: "slow down and re-check the diff" },
      }),
    );
    expect(nextErr).toBeUndefined();
    expect(postRes.statusCode).toBe(202);

    const received = local.res.chunks.join("");
    expect(received).toContain("\"type\":\"steer\"");
    expect(received).toContain("slow down and re-check the diff");
  });

  it("GET /relay/sessions only lists the caller's own tenant+user sessions (owner-scoped)", async () => {
    await httpRegisterSession("tenant-a", "u");
    await httpRegisterSession("tenant-a", "u");
    await httpRegisterSession("tenant-a", "teammate"); // same tenant, DIFFERENT user — must not appear
    await httpRegisterSession("tenant-b", "u"); // different tenant, same userId string — must not appear

    const { res } = await invoke(listHandler, mockReq({ auth: auth("tenant-a", "u") }));
    expect(res.body.sessions).toHaveLength(2);
    expect(res.body.sessions[0]).not.toHaveProperty("tenantId");
    expect(res.body.sessions[0]).not.toHaveProperty("userId");
  });

  it("CROSS-TENANT: posting an event against another tenant's session → 404, event never published", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");

    const { res, nextErr } = await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-b", "attacker"),
        params: { id: sessionId },
        body: { type: "agent-turn", summary: "should never be published" },
      }),
    );
    expect(nextErr?.statusCode).toBe(404);
    expect(res.body).toBeUndefined();
  });

  it("P2 CROSS-USER-SAME-TENANT (impersonation guard): a teammate posting an event on your session → 404, event never published", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const owner = await openEventsSSE("tenant-a", "u", sessionId);

    const { nextErr } = await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-a", "teammate"), // SAME tenant, DIFFERENT user
        params: { id: sessionId },
        body: { type: "approval-request", actionId: "act-x", kind: "shell.exec", dialogText: "forged by teammate" },
      }),
    );
    expect(nextErr?.statusCode).toBe(404);
    expect(owner.res.chunks.join("")).not.toContain("forged by teammate");
  });

  it("CROSS-TENANT: sending a command against another tenant's session → 404, command never published", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const owner = await openCommandsSSE("tenant-a", "u", sessionId);

    const { nextErr } = await invoke(
      postCommandHandler,
      mockReq({
        auth: auth("tenant-b", "attacker"),
        params: { id: sessionId },
        body: { type: "kill" },
      }),
    );
    expect(nextErr?.statusCode).toBe(404);
    expect(owner.res.chunks.join("")).not.toContain("\"type\":\"kill\"");
  });

  it("P2 APPROVE-HIJACK: a teammate in the SAME tenant sending approve/kill on your session → 404, command never published", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const owner = await openCommandsSSE("tenant-a", "u", sessionId);

    const approveAttempt = await invoke(
      postCommandHandler,
      mockReq({
        auth: auth("tenant-a", "teammate"),
        params: { id: sessionId },
        body: { type: "approve", actionId: "act-1" },
      }),
    );
    expect(approveAttempt.nextErr?.statusCode).toBe(404);

    const killAttempt = await invoke(
      postCommandHandler,
      mockReq({
        auth: auth("tenant-a", "teammate"),
        params: { id: sessionId },
        body: { type: "kill" },
      }),
    );
    expect(killAttempt.nextErr?.statusCode).toBe(404);
    expect(owner.res.chunks.join("")).toBe("");
    // The session must still be authorizable by its REAL owner — the
    // hijack attempt must not have side-effected the session's lifecycle.
    expect(authorizeCommand(relayState, "tenant-a", "u", sessionId, { type: "kill" })).toEqual({ ok: true });
  });

  it("CROSS-TENANT: opening the events SSE stream for another tenant's session → 404, no stream opened", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const req = mockReq({ auth: auth("tenant-b", "attacker"), params: { id: sessionId } });
    const res = mockRes();
    await getEventsSSE(req, res);
    expect(res.statusCode).toBe(404);
    expect(res.headers["Content-Type"]).toBeUndefined();
  });

  it("P2 CROSS-USER-SAME-TENANT: opening the events SSE stream for a teammate's session → 404, no stream opened", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const req = mockReq({ auth: auth("tenant-a", "teammate"), params: { id: sessionId } });
    const res = mockRes();
    await getEventsSSE(req, res);
    expect(res.statusCode).toBe(404);
    expect(res.headers["Content-Type"]).toBeUndefined();
  });

  it("REDACTION: a secret-shaped approval-request event arrives at the companion already redacted", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const companion = await openEventsSSE("tenant-a", "u", sessionId);

    await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-a", "u"),
        params: { id: sessionId },
        body: {
          type: "approval-request",
          actionId: "act-1",
          kind: "shell.exec",
          dialogText: "export KEY=sk-ABCDEFGHIJ1234567890 && deploy.sh",
        },
      }),
    );

    const received = companion.res.chunks.join("");
    expect(received).not.toContain("sk-ABCDEFGHIJ1234567890");
    expect(received).toContain("«redacted»");
    // actionId must survive intact — a companion approving this action later
    // needs the REAL id (round-trip safety, P3 nuance).
    expect(received).toContain("\"actionId\":\"act-1\"");
  });

  it("REDACTION: base64 output containing a Bearer token arrives decoded-and-redacted", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const companion = await openEventsSSE("tenant-a", "u", sessionId);
    const raw = "curl -H 'Authorization: Bearer aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' https://api.internal";

    await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-a", "u"),
        params: { id: sessionId },
        body: { type: "output", textB64: Buffer.from(raw, "utf8").toString("base64") },
      }),
    );

    const dataLine = companion.res.chunks.join("").split("\n").find((l: string) => l.startsWith("data: "));
    const event = JSON.parse(dataLine!.slice("data: ".length));
    const decoded = Buffer.from(event.textB64, "base64").toString("utf8");
    expect(decoded).not.toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(decoded).toContain("«redacted»");
  });

  it("REDACTION: label/cwd containing a secret-shaped value arrive redacted in the session list", async () => {
    await invoke(registerHandler, mockReq({
      auth: auth("tenant-a", "u"),
      body: { surface: "cli", label: "sk-ABCDEFGHIJ1234567890", cwd: "/repo" },
    }));
    const { res } = await invoke(listHandler, mockReq({ auth: auth("tenant-a", "u") }));
    expect(res.body.sessions[0].label).toBe("«redacted»");
  });

  it("malformed event body → validation error, never published", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const companion = await openEventsSSE("tenant-a", "u", sessionId);

    const { nextErr } = await invoke(
      postEventHandler,
      mockReq({
        auth: auth("tenant-a", "u"),
        params: { id: sessionId },
        body: { type: "agent-turn" /* missing summary */ },
      }),
    );
    expect(nextErr).toBeTruthy();
    expect(companion.res.chunks.join("")).toBe("");
  });

  it("last-event-id resume: a reconnecting companion only replays events after its cursor", async () => {
    const sessionId = await httpRegisterSession("tenant-a", "u");
    const first = await openEventsSSE("tenant-a", "u", sessionId);

    await invoke(postEventHandler, mockReq({
      auth: auth("tenant-a", "u"),
      params: { id: sessionId },
      body: { type: "status", state: "running" },
    }));
    await invoke(postEventHandler, mockReq({
      auth: auth("tenant-a", "u"),
      params: { id: sessionId },
      body: { type: "agent-turn", summary: "second event" },
    }));

    // Reconnect with Last-Event-ID = 1 (has already seen seq 1, the status event).
    const resumed = mockReq({
      auth: auth("tenant-a", "u"),
      params: { id: sessionId },
      headers: { "last-event-id": "1" },
    });
    const resumedRes = mockRes();
    liveReqs.push(resumed);
    await getEventsSSE(resumed, resumedRes);

    const received = resumedRes.chunks.join("");
    expect(received).not.toContain("\"type\":\"status\"");
    expect(received).toContain("second event");
  });

  const frames = (res: any) => res.chunks.filter((chunk: string) => chunk.startsWith("id: "))
    .map((chunk: string) => JSON.parse(chunk.split("data: ")[1]!.trim()));

  describe("BRA-259 — phone Stop", () => {
    const owner = auth("tenant-a", "u");
    const daemon = { surface: "cli", label: "Braavo chat · laptop" };
    const steer = { type: "steer", message: "next turn" };
    async function register(body: object) {
      const { res } = await invoke(registerHandler, mockReq({ auth: owner, body }));
      expect(res.statusCode).toBe(201);
      return { auth: owner, params: { id: res.body.sessionId as string } };
    }

    it("delivers kill and the next turn on the same live daemon stream and keeps phone polling active", async () => {
      const session = await register(daemon);
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      const stop = await invoke(postCommandHandler, mockReq({ ...session, body: { type: "kill" } }));
      expect(stop.res.statusCode).toBe(202);
      expect(frames(res)).toMatchObject([{ type: "kill", seq: 1 }]);
      expect(res.ended).toBe(false);
      expect(res.chunks.join("")).not.toContain("event: done");
      const idle = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "idle" } }));
      expect(idle.res.statusCode).toBe(202);
      const poll = await invoke(getEventsPoll, mockReq(session));
      expect(poll.res.body).toMatchObject({ ended: false, events: [{ type: "status", state: "idle" }] });
      const turn = await invoke(postCommandHandler, mockReq({ ...session, body: steer }));
      expect(turn.res.statusCode).toBe(202);
      expect(frames(res)).toMatchObject([{ type: "kill", seq: 1 }, { ...steer, seq: 2 }]);
    });

    it("replays past a buffered daemon kill after restart and honors an actual host end", async () => {
      const session = await register(daemon);
      await invoke(postCommandHandler, mockReq({ ...session, body: { type: "kill" } }));
      relayState.sessions.clear();
      const turn = await invoke(postCommandHandler, mockReq({ ...session, body: steer }));
      expect(turn.nextErr).toBeUndefined();
      expect(turn.res.statusCode).toBe(202);
      const replay = await openCommandsSSE("tenant-a", "u", session.params.id);
      expect(frames(replay.res)).toMatchObject([{ type: "kill", seq: 1 }, { ...steer, seq: 2 }]);
      expect(replay.res.ended).toBe(false);
      replay.req.__close();

      const end = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "ended" } }));
      expect(end.res.statusCode).toBe(202);
      relayState.sessions.clear();
      const ended = await openCommandsSSE("tenant-a", "u", session.params.id);
      expect(frames(ended.res)).toEqual([]);
      expect(ended.res.chunks.join("")).toContain("event: done");
      expect(ended.res.ended).toBe(true);
      expect((await invoke(getEventsPoll, mockReq(session))).res.body.ended).toBe(true);
      expect((await invoke(postCommandHandler, mockReq({ ...session, body: steer }))).nextErr?.statusCode).toBe(404);
    });

    it("replays only terminal Stop when old instructions preceded it", async () => {
      const session = await register({ surface: "desktop" });
      for (const body of [steer, { type: "approve", actionId: "a" }, { type: "reject", actionId: "b" }, { type: "kill" }]) {
        expect((await invoke(postCommandHandler, mockReq({ ...session, body }))).res.statusCode).toBe(202);
      }
      relayState.sessions.clear();
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      expect(frames(res)).toMatchObject([{ type: "kill", seq: 4 }]);
      expect(res.chunks.join("").match(/event: done/g)).toHaveLength(1);
      expect(res.ended).toBe(true);

      const req = mockReq({ ...session, headers: { "last-event-id": "4" } });
      const resumed = mockRes();
      liveReqs.push(req);
      await getCommandsSSE(req, resumed);
      expect(frames(resumed)).toEqual([]);
      expect(resumed.ended).toBe(true);
    });

    it("does not replay commands after the host reports an ordinary session ended", async () => {
      const session = await register({ surface: "cli" });
      expect((await invoke(postCommandHandler, mockReq({ ...session, body: steer }))).res.statusCode).toBe(202);
      const end = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "ended" } }));
      expect(end.res.statusCode).toBe(202);
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      expect(frames(res)).toEqual([]);
      expect(res.ended).toBe(true);
    });

    it("ends a command stream on a host end from another registry cache, without forwarding event data", async () => {
      const session = await register(daemon);
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      relayState.sessions.clear();
      for (const state of ["idle", "ended"]) {
        const event = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state } }));
        expect(event.res.statusCode).toBe(202);
        expect(frames(res)).toEqual([]);
        expect(res.ended).toBe(state === "ended");
      }
      expect(res.chunks.join("").match(/event: done/g)).toHaveLength(1);
    });

    it.each(["host", "phone"])("ignores stale instructions while the registry still lags behind %s end", async source => {
      const session = await register({ surface: "desktop" });
      await invoke(postCommandHandler, mockReq({ ...session, body: steer }));
      __relayTestControls.setRegistryFailure(true);
      try {
        const end = source === "host"
          ? await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "ended" } }))
          : await invoke(postCommandHandler, mockReq({ ...session, body: { type: "kill" } }));
        expect(end.res.statusCode).toBe(202);
      } finally {
        __relayTestControls.setRegistryFailure(false);
      }
      relayState.sessions.clear();
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      expect(frames(res).map((frame: { type: string }) => frame.type)).toEqual(source === "host" ? [] : ["kill"]);
      expect((await invoke(getEventsPoll, mockReq(session))).res.body.ended).toBe(true);
      expect((await invoke(postCommandHandler, mockReq({ ...session, body: steer }))).nextErr?.statusCode).toBe(404);
      expect(res.ended).toBe(true);
    });

    it("recovers a missed terminal Stop before closing on heartbeat", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const session = await register({ surface: "desktop" });
        const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
        __relayTestControls.loseNextNotification();
        const stop = await invoke(postCommandHandler, mockReq({ ...session, body: { type: "kill" } }));
        expect(stop.res.statusCode).toBe(202);
        expect(frames(res)).toEqual([]);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(frames(res)).toMatchObject([{ type: "kill", seq: 1 }]);
        expect(res.ended).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it("closes on heartbeat when end was recorded but its event was lost", async () => {
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      try {
        const session = await register(daemon);
        const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
        __relayTestControls.setForceExecError(true);
        const end = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "ended" } }));
        expect(end.res.statusCode).toBe(202);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(res.ended).toBe(true);
        expect(frames(res)).toEqual([]);
      } finally {
        __relayTestControls.setForceExecError(false);
        vi.useRealTimers();
      }
    });

    it("ignores a delayed publish on an open stream if the host ends first", async () => {
      const session = await register(daemon);
      const { res } = await openCommandsSSE("tenant-a", "u", session.params.id);
      const resume = __relayTestControls.pauseNextExec();
      const pending = invoke(postCommandHandler, mockReq({ ...session, body: steer }));
      try {
        await vi.waitFor(() => expect(relayState.sessions.get(session.params.id)?.sequence.commands).toBe(1));
        const end = await invoke(postEventHandler, mockReq({ ...session, body: { type: "status", state: "ended" } }));
        expect(end.res.statusCode).toBe(202);
      } finally {
        resume();
      }
      await pending;
      expect(frames(res)).toEqual([]);
      expect(res.ended).toBe(true);
    });

    it.each([
      { surface: "desktop", label: daemon.label },
      { surface: "cli", label: "vendor", cwd: "/work" },
      { surface: "cli", label: daemon.label, cwd: "/work" },
      { surface: "cli", label: "Braavo chat job" },
      { surface: "cli", label: "Braavo chat ·" },
      { surface: "cli" },
    ])("ends a regular job using registration metadata only (%j)", async (registration) => {
      const session = await register(registration);
      const live = await openCommandsSSE("tenant-a", "u", session.params.id);
      const stop = await invoke(postCommandHandler, mockReq({ ...session, body: { type: "kill", ...daemon } }));
      expect(stop.res.statusCode).toBe(202);
      const replay = await openCommandsSSE("tenant-a", "u", session.params.id);
      for (const { res } of [live, replay]) {
        expect(frames(res)).toMatchObject([{ type: "kill", seq: 1 }]);
        expect(res.chunks.join("")).toContain("event: done");
        expect(res.ended).toBe(true);
      }
      expect((await invoke(getEventsPoll, mockReq(session))).res.body.ended).toBe(true);
      expect((await invoke(postCommandHandler, mockReq({ ...session, body: steer }))).nextErr?.statusCode).toBe(404);
    });
  });

  describe("sequence lifetime (mock Redis clock, actual bus and router)", () => {

    for (const direction of ["commands", "events"] as const) {
      const publish = direction === "commands" ? postCommandHandler : postEventHandler;
      const stream = direction === "commands" ? getCommandsSSE : getEventsSSE;
      const body = direction === "commands"
        ? { type: "steer", message: "same text is a separate command" }
        : { type: "agent-turn", summary: "same text is a separate event" };

      it(`${direction}: live delivery and cursor replay survive the original one-hour counter deadline`, async () => {
        const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
        const req = mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId } });
        const live = mockRes();
        liveReqs.push(req);
        await stream(req, live);
        for (const seconds of [0, 3599, 3601]) {
          __relayTestControls.setClock(seconds);
          const result = await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
          expect(result.nextErr).toBeUndefined();
          expect(result.res.statusCode).toBe(202);
        }
        expect(frames(live).map((frame: any) => frame.seq)).toEqual([1, 2, 3]);
        const resumedReq = mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { lastEventId: "2" } });
        const resumed = mockRes();
        liveReqs.push(resumedReq);
        await stream(resumedReq, resumed);
        expect(frames(resumed).map((frame: any) => frame.seq)).toEqual([3]);
      });

      it(`${direction}: a session idle longer than the buffer TTL keeps its cursor`, async () => {
        const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
        await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
        __relayTestControls.setClock(7201);
        await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
        const req = mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, headers: { "last-event-id": "1" } });
        const res = mockRes();
        liveReqs.push(req);
        await stream(req, res);
        expect(frames(res).map((frame: any) => frame.seq)).toEqual([2]);
      });

      it(`${direction}: legacy counter expiry is left intact and cannot reset the session cursor`, async () => {
        const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
        await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
        const key = `relay:sess:${direction === "commands" ? "cmds" : "events"}:seq:tenant-a:${sessionId}`;
        __relayTestControls.seedLegacyExpiry(key);
        __relayTestControls.setClock(3599);
        await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
        expect(__relayTestControls.ttl(key)).toBe(3600);
        __relayTestControls.setClock(7201);
        await invoke(publish, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body }));
        expect(__relayTestControls.ttl(key)).toBeUndefined();
        const req = mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, query: { lastEventId: "2" } });
        const res = mockRes();
        liveReqs.push(req);
        await stream(req, res);
        expect(frames(res).map((frame: any) => frame.seq)).toEqual([3]);
      });
    }

    it.each([-1, 0.5, NaN, Number.MAX_SAFE_INTEGER, undefined])("invalid/exhausted cursor %s fails closed and keeps kill authorizable", async previous => {
      const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
      const local = await openCommandsSSE("tenant-a", "u", sessionId);
      relayState.sessions.get(sessionId)!.sequence.commands = previous as number;
      const result = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "kill" } }));
      expect(result.nextErr?.statusCode).toBe(503);
      expect(frames(local.res)).toEqual([]);
      expect(authorizeCommand(relayState, "tenant-a", "u", sessionId, { type: "kill" })).toEqual({ ok: true });
    });

    it.each(["abort", "error"] as const)("%s publish transaction returns 503 without ending the session; retry keeps its reserved cursor", async failure => {
      const sessionId = await httpRegisterSession("tenant-a", "u", "cli");
      const local = await openCommandsSSE("tenant-a", "u", sessionId);
      __relayTestControls.setPublishFailure(failure);
      const failed = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "kill" } }));
      expect(failed.nextErr?.statusCode).toBe(503);
      expect(frames(local.res)).toEqual([]);
      expect(authorizeCommand(relayState, "tenant-a", "u", sessionId, { type: "kill" })).toEqual({ ok: true });
      __relayTestControls.setPublishFailure();
      const retry = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "steer", message: "retry" } }));
      expect(retry.res.statusCode).toBe(202);
      expect(frames(local.res).map((frame: any) => frame.seq)).toEqual([2]);
      const reconnected = await openCommandsSSE("tenant-a", "u", sessionId);
      expect(frames(reconnected.res)).toMatchObject([{ type: "steer", message: "retry", seq: 2 }]);
      expect(reconnected.res.ended).toBe(false);
    });

    it("concurrent publishes reserve distinct ordered cursors with independent directions", async () => {
      const sessionId = await httpRegisterSession("tenant-concurrent", "u", "cli");
      const local = await openCommandsSSE("tenant-concurrent", "u", sessionId);
      const companion = await openEventsSSE("tenant-concurrent", "u", sessionId);
      const results = await Promise.all(Array.from({ length: 40 }, () => invoke(postCommandHandler, mockReq({ auth: auth("tenant-concurrent", "u"), params: { id: sessionId }, body: { type: "steer", message: "parallel" } }))));
      expect(results.every(result => result.res.statusCode === 202)).toBe(true);
      expect(frames(local.res).map((frame: any) => frame.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
      await invoke(postEventHandler, mockReq({ auth: auth("tenant-concurrent", "u"), params: { id: sessionId }, body: { type: "status", state: "running" } }));
      expect(frames(companion.res).map((frame: any) => frame.seq)).toEqual([1]);
      expect(__relayTestControls.keys("tenant-concurrent").every((key: string) => !key.includes(":seq:") && __relayTestControls.ttl(key) !== undefined)).toBe(true);
    });

    it("80 register/command/end cycles retain only 50 records and no permanent Redis keys", async () => {
      for (let i = 0; i < 80; i++) {
        const sessionId = await httpRegisterSession("tenant-churn", "u", "cli");
        const command = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-churn", "u"), params: { id: sessionId }, body: { type: "steer", message: "fixture" } }));
        const ended = await invoke(postEventHandler, mockReq({ auth: auth("tenant-churn", "u"), params: { id: sessionId }, body: { type: "status", state: "ended" } }));
        expect(command.res.statusCode).toBe(202);
        expect(ended.res.statusCode).toBe(202);
      }
      expect(relayState.sessions.size).toBe(50);
      expect(__relayTestControls.keys("tenant-churn").length).toBe(160);
      expect(__relayTestControls.ttl(`relay:sess:ended:tenant-churn:${[...relayState.sessions.keys()][0]}`)).toBe(3600);
      expect(__relayTestControls.keys("tenant-churn").every((key: string) => !key.includes(":seq:") && __relayTestControls.ttl(key) === 3600)).toBe(true);
      __relayTestControls.setClock(86401);
      expect(__relayTestControls.keys("tenant-churn")).toEqual([]);
    });

    it("ended owner repost preserves status and cursor but creates only expiring payloads", async () => {
      const sessionId = await httpRegisterSession("tenant-ended", "u", "cli");
      for (const state of ["ended", "idle"]) {
        const posted = await invoke(postEventHandler, mockReq({ auth: auth("tenant-ended", "u"), params: { id: sessionId }, body: { type: "status", state } }));
        expect(posted.res.statusCode).toBe(202);
      }
      expect(relayState.sessions.get(sessionId)!.status).toBe("ended");
      const polled = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-ended", "u"), params: { id: sessionId } }));
      expect(polled.res.body.events.map((event: any) => event.seq)).toEqual([1, 2]);
      expect(polled.res.body.ended).toBe(true);
      __relayTestControls.setClock(86401);
      expect(__relayTestControls.keys("tenant-ended")).toEqual([]);
    });

    it("restart keeps the owner's session and cursor from the durable registry; others still get 404", async () => {
      const id = await httpRegisterSession("tenant-restart", "u", "cli");
      await invoke(postCommandHandler, mockReq({ auth: auth("tenant-restart", "u"), params: { id }, body: { type: "steer", message: "before restart" } }));
      relayState.sessions.clear(); // simulated process restart / another instance
      const stranger = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-restart", "intruder"), params: { id }, body: { type: "kill" } }));
      expect(stranger.nextErr?.statusCode).toBe(404);
      const otherTenant = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-other", "u"), params: { id }, body: { type: "kill" } }));
      expect(otherTenant.nextErr?.statusCode).toBe(404);
      const local = await openCommandsSSE("tenant-restart", "u", id);
      const after = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-restart", "u"), params: { id }, body: { type: "steer", message: "after restart" } }));
      expect(after.res.statusCode).toBe(202);
      // The cursor continues from the persisted record instead of rewinding to 1.
      expect(frames(local.res).map((frame: any) => frame.seq)).toEqual([1, 2]);
      const listed = await invoke(listHandler, mockReq({ auth: auth("tenant-restart", "u") }));
      expect(listed.res.body.sessions.map((s: any) => s.sessionId)).toEqual([id]);
    });

    it("registry keys always expire: 24h sliding while active, 1h once ended; then access is gone", async () => {
      const id = await httpRegisterSession("tenant-ttl", "u", "cli");
      const sessionKey = `relay:registry:tenant-ttl:session:${id}`;
      expect(__relayTestControls.registryKeys("tenant-ttl").sort()).toEqual([`relay:registry:tenant-ttl:index`, sessionKey].sort());
      expect(__relayTestControls.ttl(sessionKey)).toBe(86400);
      __relayTestControls.setClock(80000);
      await invoke(postEventHandler, mockReq({ auth: auth("tenant-ttl", "u"), params: { id }, body: { type: "status", state: "running" } }));
      expect(__relayTestControls.ttl(sessionKey)).toBe(80000 + 86400); // refreshed by activity
      await invoke(postEventHandler, mockReq({ auth: auth("tenant-ttl", "u"), params: { id }, body: { type: "status", state: "ended" } }));
      expect(__relayTestControls.ttl(sessionKey)).toBe(80000 + 3600);
      relayState.sessions.clear();
      __relayTestControls.setClock(80000 + 86401);
      expect(__relayTestControls.registryKeys("tenant-ttl")).toEqual([]);
      const gone = await invoke(getEventsPoll, mockReq({ auth: auth("tenant-ttl", "u"), params: { id } }));
      expect(gone.res.statusCode).toBe(404);
    });

    it("a registry outage degrades to the in-memory registry instead of failing requests", async () => {
      __relayTestControls.setRegistryFailure(true);
      const id = await httpRegisterSession("tenant-outage", "u", "cli");
      expect(id).toMatch(/^sess_/);
      const command = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-outage", "u"), params: { id }, body: { type: "steer", message: "still works" } }));
      expect(command.res.statusCode).toBe(202);
      expect(__relayTestControls.registryKeys("tenant-outage")).toEqual([]);
      __relayTestControls.setRegistryFailure(false);
      for (const message of ["reconnected", "again"]) {
        const result = await invoke(postCommandHandler, mockReq({ auth: auth("tenant-outage", "u"), params: { id }, body: { type: "steer", message } }));
        expect(result.res.statusCode).toBe(202);
      }
    });

    it("expires previously durable sessions even on a warm API process", async () => {
      const tenant = "tenant-warm";
      const id = await httpRegisterSession(tenant, "u", "cli");
      await httpRegisterSession(tenant, "u", "cli");
      __relayTestControls.setClock(86401);
      const late = await invoke(postCommandHandler, mockReq({ auth: auth(tenant, "u"), params: { id }, body: { type: "steer", message: "late" } }));
      expect(late.nextErr?.statusCode).toBe(404);
      const listed = await invoke(listHandler, mockReq({ auth: auth(tenant, "u") }));
      expect(listed.res.body.sessions).toEqual([]);
    });

    it("evicted sessions leave the registry and the cap counts sessions from every instance", async () => {
      const firstId = await httpRegisterSession("tenant-evict", "u", "cli");
      await invoke(postEventHandler, mockReq({ auth: auth("tenant-evict", "u"), params: { id: firstId }, body: { type: "status", state: "ended" } }));
      relayState.sessions.clear(); // a second instance only knows the registry
      for (let i = 0; i < DEFAULT_MAX_SESSIONS_PER_TENANT; i++) await httpRegisterSession("tenant-evict", "u", "cli");
      expect(relayState.sessions.has(firstId)).toBe(false);
      expect(__relayTestControls.registryKeys("tenant-evict")).not.toContain(`relay:registry:tenant-evict:session:${firstId}`);
      relayState.sessions.clear();
      const overflow = await invoke(registerHandler, mockReq({ auth: auth("tenant-evict", "u"), body: { surface: "cli" } }));
      expect(overflow.nextErr?.statusCode).toBe(429);
    });

    it("an authorized in-flight event completing after kill and eviction leaves no permanent state", async () => {
      const firstId = await httpRegisterSession("tenant-inflight", "u", "cli");
      const resume = __relayTestControls.pauseNextExec();
      const pending = invoke(postEventHandler, mockReq({ auth: auth("tenant-inflight", "u"), params: { id: firstId }, body: { type: "agent-turn", summary: "in flight" } }));
      await invoke(postCommandHandler, mockReq({ auth: auth("tenant-inflight", "u"), params: { id: firstId }, body: { type: "kill" } }));
      for (let i = 0; i < 50; i++) await httpRegisterSession("tenant-inflight", "u", "cli");
      expect(relayState.sessions.has(firstId)).toBe(false);
      __relayTestControls.setClock(7201);
      resume();
      expect((await pending).res.statusCode).toBe(202);
      expect(__relayTestControls.keys("tenant-inflight").every((key: string) => !key.includes(":seq:") && __relayTestControls.ttl(key) !== undefined)).toBe(true);
      __relayTestControls.setClock(86401);
      expect(__relayTestControls.keys("tenant-inflight")).toEqual([]);
    });
  });

  it("production session ids are crypto-random — not sequential, not guessable from a prior id", async () => {
    const id1 = await httpRegisterSession("tenant-a", "u");
    const id2 = await httpRegisterSession("tenant-a", "u");
    expect(id1).not.toBe(id2);
    expect(id1).toMatch(/^sess_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(id2).toMatch(/^sess_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  describe("P1 — restart / sessionId-reuse cross-tenant leak (adversarial review PoC)", () => {
    it("a sessionId collision across a simulated restart+tenant-change does NOT leak the prior generation's buffered events", async () => {
      // Force a sessionId COLLISION deliberately (bypassing the router's real
      // crypto generator) — this reproduces exactly what the PRE-FIX
      // counter-based mintSessionId would do after a process restart wiped
      // relayState.counter back to 0. Isolating the collision like this lets
      // this test verify layer 2 of the fix (tenant-namespaced Redis buffer
      // keys, bus.ts) independently of layer 1 (crypto-random ids, which
      // makes a REAL collision astronomically unlikely but isn't the only
      // guarantee — defense in depth).
      const COLLIDING_ID = "sess_collision-poc";

      // "Generation 1": tenant-a's local session registers and posts a
      // secret-bearing event under COLLIDING_ID.
      const gen1 = coreRegisterSession(relayState, "tenant-a", "victim-user", { surface: "desktop" }, { mintId: () => COLLIDING_ID });
      expect(gen1.ok).toBe(true);
      await invoke(postEventHandler, mockReq({
        auth: auth("tenant-a", "victim-user"),
        params: { id: COLLIDING_ID },
        body: { type: "agent-turn", summary: "GEN1-TENANT-A-CONFIDENTIAL-CONTENT" },
      }));

      // Simulate a process RESTART: the in-memory registry is wiped. The
      // Redis event buffer for COLLIDING_ID (tenant-a-namespaced) is NOT
      // touched — exactly like a real restart, where relayState resets but
      // Redis (TTL 3600s) survives.
      relayState.sessions.clear();

      // "Generation 2": a DIFFERENT tenant is issued the SAME id post-restart.
      const gen2 = coreRegisterSession(relayState, "tenant-b", "new-user", { surface: "desktop" }, { mintId: () => COLLIDING_ID });
      expect(gen2.ok).toBe(true);

      // Tenant B's own companion opens its OWN new session's stream.
      const companion = await openEventsSSE("tenant-b", "new-user", COLLIDING_ID);
      expect(companion.res.statusCode).toBe(200);

      // MUST NOT see tenant A's generation-1 secret — this assertion is the
      // adversarial review's PoC; it would FAIL against the pre-fix
      // single-namespace buffer key.
      const received = companion.res.chunks.join("");
      expect(received).not.toContain("GEN1-TENANT-A-CONFIDENTIAL-CONTENT");
      expect(received).toBe(""); // nothing at all for the fresh tenant-b session (no cross-generation carryover)
    });
  });

  describe("P2-3 — confirmed control-command delivery", () => {
    it("a failed publish (simulated Redis blip) returns 503, NOT a false-positive 202", async () => {
      const sessionId = await httpRegisterSession("tenant-a", "u");
      __relayTestControls.setForceExecError(true);

      const { nextErr } = await invoke(
        postCommandHandler,
        mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "kill" } }),
      );
      expect(nextErr?.statusCode).toBe(503);
      expect(nextErr.message).toContain("could not be confirmed");
      expect(nextErr.message).not.toContain("try again");

      __relayTestControls.setForceExecError(false);
    });

    it("a failed `kill` publish does NOT mark the session ended — the companion is never lied to about the local session's fate", async () => {
      const sessionId = await httpRegisterSession("tenant-a", "u");
      __relayTestControls.setForceExecError(true);

      await invoke(
        postCommandHandler,
        mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "kill" } }),
      );

      __relayTestControls.setForceExecError(false);

      // The session must STILL be authorizable — proof endSession was never
      // called for the failed kill.
      const authz = authorizeCommand(relayState, "tenant-a", "u", sessionId, { type: "steer", message: "still alive?" });
      expect(authz).toEqual({ ok: true });
    });

    it("a successful `kill` publish DOES mark the session ended", async () => {
      const sessionId = await httpRegisterSession("tenant-a", "u");
      const { res } = await invoke(
        postCommandHandler,
        mockReq({ auth: auth("tenant-a", "u"), params: { id: sessionId }, body: { type: "kill" } }),
      );
      expect(res.statusCode).toBe(202);
      const authz = authorizeCommand(relayState, "tenant-a", "u", sessionId, { type: "steer", message: "x" });
      expect(authz.ok).toBe(false);
    });
  });

  describe("P2-4 — DoS guards", () => {
    it("registering beyond the per-tenant session cap returns 429", async () => {
      for (let i = 0; i < DEFAULT_MAX_SESSIONS_PER_TENANT; i++) {
        const { res } = await invoke(registerHandler, mockReq({ auth: auth("tenant-cap", `user-${i}`), body: { surface: "desktop" } }));
        expect(res.statusCode).toBe(201);
      }
      const { nextErr } = await invoke(registerHandler, mockReq({ auth: auth("tenant-cap", "one-too-many"), body: { surface: "desktop" } }));
      expect(nextErr?.statusCode).toBe(429);
    }, 20_000);

    it("opening more than the concurrent-SSE-per-tenant cap returns 429 on the overflow connection", async () => {
      const sessionId = await httpRegisterSession("tenant-sse-cap", "u");
      // MAX_CONCURRENT_SSE_PER_TENANT is 20 (router.ts, not exported —
      // black-box test: open 21 and expect only the last to be refused).
      const opens: Array<{ req: any; res: any }> = [];
      for (let i = 0; i < 20; i++) {
        const req = mockReq({ auth: auth("tenant-sse-cap", "u"), params: { id: sessionId } });
        const res = mockRes();
        liveReqs.push(req);
        await getEventsSSE(req, res);
        expect(res.statusCode).toBe(200);
        opens.push({ req, res });
      }
      const overflowReq = mockReq({ auth: auth("tenant-sse-cap", "u"), params: { id: sessionId } });
      const overflowRes = mockRes();
      await getEventsSSE(overflowReq, overflowRes);
      expect(overflowRes.statusCode).toBe(429);
    }, 20_000);
  });
});

describe("relay commands v2 (RELAY_COMMAND_RECEIPTS)", () => {
  const register = getHandler(relayRouter, "post", "/sessions");
  const postEvent = getHandler(relayRouter, "post", "/sessions/:id/events");
  const poll = getHandler(relayRouter, "get", "/sessions/:id/events/poll");
  const stream = getHandler(relayRouter, "get", "/sessions/:id/events");
  const postCommand = getHandler(relayRouter, "post", "/sessions/:id/commands");
  const commandId = "cmd-0123456789abcdef";

  beforeEach(() => {
    relayState.sessions.clear();
    __relayTestControls.setForceExecError(false);
    __relayTestControls.setPublishFailure();
    __relayTestControls.setRegistryFailure(false);
    __relayTestControls.clearRegistry();
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  async function session(tenantId: string) {
    const auth = { tenantId, userId: "u", role: "member" };
    const { res } = await invoke(register, mockReq({ auth, body: { surface: "cli" } }));
    const id = res.body.sessionId as string;
    const send = (body: unknown, handler = postCommand) => invoke(handler, mockReq({ auth, params: { id }, body }));
    const read = async (include?: string) => (await invoke(poll, mockReq({
      auth, params: { id }, query: include ? { include } : {},
    }))).res.body.events as Array<Record<string, unknown>>;
    const published = async () => (await getBufferedControlCommands(id, tenantId)) as unknown as Array<Record<string, unknown>>;
    return { id, auth, send, read, published };
  }

  describe("instruction queue across a Redis reconnect (SOH-04)", () => {
    const stream = getHandler(relayRouter, "get", "/sessions/:id/commands");
    const settle = () => new Promise(resolve => setTimeout(resolve, 0));
    const open: Array<{ __close(): void }> = [];
    afterEach(() => { open.splice(0).forEach(r => r.__close()); __relayTestControls.setReadFailure(false); vi.useRealTimers(); });
    const host = async (s: Awaited<ReturnType<typeof session>>, lastEventId?: number) => {
      const req = mockReq({ auth: s.auth, params: { id: s.id }, query: lastEventId ? { lastEventId: String(lastEventId) } : {} });
      const res = mockRes();
      open.push(req);
      await stream(req, res);
      const got = () => res.chunks.filter((c: string) => c.includes("data: {\"")).map((c: string) => JSON.parse(c.split("data: ")[1]!));
      return { res, got, words: () => got().map((c: any) => c.message ?? c.type) };
    };
    const steer = (message: string, n?: number) => ({ type: "steer", message, ...(n ? { commandId: `cmd_0000000${n}` } : {}) });

    it.each(["true", "false"])("hands over what was sent meanwhile, once and in order (receipts %s)", async receipts => {
      vi.stubEnv("RELAY_COMMAND_RECEIPTS", receipts);
      const s = await session("q-gap-" + receipts), h = await host(s);
      await s.send(steer("one"));
      __relayTestControls.dropConnections();
      await s.send(steer("two"));
      await s.send(steer("three"));
      expect(h.words()).toEqual(["one"]);
      __relayTestControls.restoreConnections();
      await settle();
      expect(h.words()).toEqual(["one", "two", "three"]);
      await s.send(steer("four"));
      __relayTestControls.dropConnections();
      __relayTestControls.restoreConnections();
      await settle();
      expect(h.words()).toEqual(["one", "two", "three", "four"]);
      expect(h.got().map((c: any) => c.seq)).toEqual([1, 2, 3, 4]);
    });

    it("a missing sequence is read from the queue before the newer command is written", async () => {
      const s = await session("q-hole"), h = await host(s);
      const channel = `relay:sess:cmds:q-hole:${s.id}`;
      const deliver = __relayTestControls.mute(channel);
      await s.send(steer("lost on the way"));
      deliver();
      await s.send(steer("newer"));
      await settle();
      expect(h.words()).toEqual(["lost on the way", "newer"]);
    });

    it("a Stop sent meanwhile arrives and ends the stream; the message before it is not carried out", async () => {
      const s = await session("q-stop"), h = await host(s);
      __relayTestControls.dropConnections();
      await s.send(steer("too late"));
      await s.send({ type: "kill" });
      __relayTestControls.restoreConnections();
      await settle();
      expect(h.words()).toEqual(["kill"]);
      expect(h.res.chunks.join("")).toContain("event: done");
    });

    it.each(["first read", "read after a reconnect"])("loses nothing when the connection drops and returns during the %s", async when => {
      const s = await session("q-during-" + when);
      const h = when === "first read" ? undefined : await host(s);
      await s.send(steer("one"));
      __relayTestControls.duringNextRead(async () => {
        __relayTestControls.dropConnections();
        await s.send(steer("two"));
        __relayTestControls.restoreConnections();
        await s.send(steer("three"));
      });
      if (h) { __relayTestControls.dropConnections(); __relayTestControls.restoreConnections(); }
      const { words } = h ?? await host(s);
      await settle();
      expect(words()).toEqual(["one", "two", "three"]);
    });

    it.each([true, false])("a Stop sent during the first read is handed over although its message was missed (dropped: %s)", async dropped => {
      const s = await session("q-stop-first-" + dropped);
      __relayTestControls.duringNextRead(async () => {
        if (dropped) __relayTestControls.dropConnections(); else __relayTestControls.loseNextNotification();
        await s.send({ type: "kill" });
      });
      const h = await host(s);
      expect(h.words()).toEqual(["kill"]);
      expect(h.res.chunks.join("")).toContain("event: done");
    });

    it("a queue that cannot be read ends the connection without done, and the host resumes at its cursor", async () => {
      const s = await session("q-unread"), h = await host(s);
      await s.send(steer("one"));
      __relayTestControls.dropConnections();
      await s.send(steer("two"));
      __relayTestControls.setReadFailure(true);
      __relayTestControls.restoreConnections();
      await settle();
      expect(h.res.ended).toBe(true);
      expect(h.res.chunks.join("")).not.toContain("event: done");
      const failed = await host(s, 1); // not taken for an empty queue
      expect(failed.res.ended).toBe(true);
      expect(failed.res.chunks.join("")).not.toContain("event: done");
      __relayTestControls.setReadFailure(false);
      expect((await host(s, 1)).words()).toEqual(["two"]);
    });

    it("an instruction that waited more than 10 minutes is told as expired, once, and not handed over", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const s = await session("q-old");
      await s.send(steer("old", 1));
      await s.send(steer("answered", 2));
      await s.send({ type: "command-receipt", commandId: "cmd_00000002", outcome: "written" }, getHandler(relayRouter, "post", "/sessions/:id/events"));
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect((await host(s)).words()).toEqual(["old", "answered"]); // not yet
      vi.setSystemTime(Date.now() + 1);
      await s.send(steer("fresh", 3));
      expect((await host(s)).words()).toEqual(["fresh"]);
      expect((await host(s)).words()).toEqual(["fresh"]);
      await settle();
      expect((await s.read("turn,command-receipt")).map(e => [e.commandId, e.outcome])).toEqual([["cmd_00000002", "written"], ["cmd_00000001", "refused_expired"]]);
    });

    it("a Stop never expires, and with the switch off nothing does", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const off = await session("q-old-off");
      vi.stubEnv("RELAY_COMMAND_RECEIPTS", "false");
      await off.send(steer("old", 1));
      vi.setSystemTime(Date.now() + 30 * 60_000);
      expect((await host(off)).words()).toEqual(["old"]);
      vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
      const s = await session("q-old-stop");
      await s.send({ type: "kill", commandId });
      vi.setSystemTime(Date.now() + 30 * 60_000);
      expect((await host(s)).words()).toEqual(["kill"]);
    });
  });

  it.each([undefined, "", "false", "1", "TRUE"])("switch %j drops the fields and answers as before", async (value) => {
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", value);
    const s = await session("v2-off-" + String(value));
    for (let i = 0; i < 2; i++) {
      const { res } = await s.send({ type: "steer", message: "go", commandId, turnId: "turn-1" });
      expect(res.statusCode).toBe(202);
      expect(res.body).toEqual({ success: true });
    }
    expect((await s.send({ type: "steer", message: "go", commandId: "x" })).res.body).toEqual({ success: true });
    const sent = await s.published();
    expect(sent).toHaveLength(3);
    expect(sent.every(c => !("commandId" in c) && !("turnId" in c))).toBe(true);
  });

  it("acknowledges a command once, repeats the answer for a retry and refuses other content", async () => {
    const s = await session("v2-idem");
    const body = { type: "steer", message: "go", commandId, turnId: "turn-1" };
    const first = await s.send(body);
    expect(first.res.statusCode).toBe(202);
    expect(first.res.body).toEqual({ success: true, commandId, duplicate: false });
    const retry = await s.send(body);
    expect(retry.res.statusCode).toBe(202);
    expect(retry.res.body).toEqual({ success: true, commandId, duplicate: true });
    for (const other of [{ ...body, message: "stop" }, { ...body, turnId: "turn-2" }, { type: "kill", commandId }]) {
      expect((await s.send(other)).nextErr?.statusCode).toBe(409);
    }
    expect(await s.published()).toHaveLength(1);
    expect(await s.published()).toMatchObject([{ type: "steer", message: "go", commandId, turnId: "turn-1" }]);
  });

  it("keeps only a hash of the command, under tenant, session and commandId, for the buffer lifetime", async () => {
    const s = await session("v2-claim");
    await s.send({ type: "steer", message: "a private sentence", commandId });
    const key = `relay:sess:cmds:id:v2-claim:${s.id}:${commandId}`;
    expect(await redis.get(key)).toMatch(/^done:[0-9a-f]{64}$/);
    expect(__relayTestControls.ttl(key)).toBe(3600);
  });

  it("releases the claim when the publish fails, so a retry is delivered", async () => {
    const s = await session("v2-release");
    const body = { type: "steer", message: "go", commandId };
    __relayTestControls.setForceExecError(true);
    expect((await s.send(body)).nextErr?.statusCode).toBe(503);
    __relayTestControls.setForceExecError(false);
    expect((await s.send(body)).res.body).toEqual({ success: true, commandId, duplicate: false });
    expect(await s.published()).toHaveLength(1);
  });

  it("answers 503 while the first request is still publishing", async () => {
    const s = await session("v2-race");
    const body = { type: "steer", message: "go", commandId };
    const resume = __relayTestControls.pauseNextExec();
    const first = s.send(body);
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await s.send(body)).nextErr?.statusCode).toBe(503);
    resume();
    expect((await first).res.body).toEqual({ success: true, commandId, duplicate: false });
    expect(await s.published()).toHaveLength(1);
  });

  const claimKey = (tenantId: string, id: string) => `relay:sess:cmds:id:${tenantId}:${id}:${commandId}`;
  const killHash = createHash("sha256").update(JSON.stringify(["kill"])).digest("hex");

  it("publishes a Stop again when its claim was left pending by a request that never finished", async () => {
    const s = await session("v2-stop-pending");
    await redis.set(claimKey("v2-stop-pending", s.id), `pending:${killHash}`, "EX", 3600);
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: false });
    expect(await s.published()).toMatchObject([{ type: "kill", commandId }]);
    expect(await redis.get(claimKey("v2-stop-pending", s.id))).toBe(`done:${killHash}`);
  });

  it("publishes a Stop although the claim store is unavailable", async () => {
    const s = await session("v2-stop-noclaim");
    __relayTestControls.setRegistryFailure(true);
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: false });
    __relayTestControls.setRegistryFailure(false);
    expect(await s.published()).toHaveLength(1);
  });

  it("does not hold a repeated Stop back behind one that is still publishing, and answers both", async () => {
    const s = await session("v2-stop-race");
    const resume = __relayTestControls.pauseNextExec();
    const first = s.send({ type: "kill", commandId });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: false });
    resume();
    expect((await first).res.body).toEqual({ success: true, commandId, duplicate: true });
    expect(await s.published()).toHaveLength(1);
    expect(await redis.get(claimKey("v2-stop-race", s.id))).toBe(`done:${killHash}`);
  });

  it("still answers 503 for a Stop whose publish fails, and a retry is delivered", async () => {
    const s = await session("v2-stop-fail");
    __relayTestControls.setForceExecError(true);
    expect((await s.send({ type: "kill", commandId })).nextErr?.statusCode).toBe(503);
    __relayTestControls.setForceExecError(false);
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: false });
  });

  it("frees a steer claim left pending after a short time, not after the buffer lifetime", async () => {
    const s = await session("v2-steer-pending");
    const body = { type: "steer", message: "go", commandId };
    const resume = __relayTestControls.pauseNextExec();
    const lost = s.send(body);
    await new Promise(resolve => setTimeout(resolve, 10));
    try {
      expect(__relayTestControls.ttl(claimKey("v2-steer-pending", s.id))).toBe(30);
      expect((await s.send(body)).nextErr?.statusCode).toBe(503);
      __relayTestControls.setClock(31);
      expect((await s.send(body)).res.body).toEqual({ success: true, commandId, duplicate: false });
      expect(__relayTestControls.ttl(claimKey("v2-steer-pending", s.id))).toBe(31 + 3600);
    } finally {
      __relayTestControls.setClock(0);
      resume();
      await lost;
    }
  });

  it("repeats the answer for a retried Stop although the first one ended the session", async () => {
    const s = await session("v2-stop");
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: false });
    expect((await s.send({ type: "kill", commandId })).res.body).toEqual({ success: true, commandId, duplicate: true });
    expect((await s.send({ type: "kill", commandId: "another-command" })).nextErr?.statusCode).toBe(404);
    expect(await s.published()).toHaveLength(1);
  });

  it("leaves a command without commandId as before and still passes turnId on", async () => {
    const s = await session("v2-noid");
    expect((await s.send({ type: "steer", message: "go", turnId: "turn-1" })).res.body).toEqual({ success: true });
    expect(await s.published()).toMatchObject([{ turnId: "turn-1" }]);
  });

  it.each([
    { type: "steer", message: "go", commandId: "short" },
    { type: "steer", message: "go", commandId: "has space here" },
    { type: "steer", message: "go", turnId: "-leading" },
    { type: "steer", message: "go", turnId: "t".repeat(129) },
    { type: "kill", commandId: "x".repeat(65) },
  ])("refuses a malformed id with 400: %j", async (body) => {
    const s = await session("v2-bad");
    const { nextErr } = await s.send(body);
    expect(nextErr?.name).toBe("ZodError");
    expect(await s.published()).toHaveLength(0);
  });

  it("carries turn and receipt events, ids only, to apps that opted in", async () => {
    const s = await session("v2-events");
    for (const body of [
      { type: "turn", turnId: "turn-1", text: "dropped" },
      { type: "command-receipt", commandId, outcome: "written", turnId: "turn-1", message: "dropped" },
      { type: "command-receipt", commandId, outcome: "refused_stale_turn" },
      { type: "command-receipt", commandId, outcome: "refused_not_taken" },
      { type: "turn", turnId: null },
    ]) expect((await s.send(body, postEvent)).res.statusCode).toBe(202);
    expect(await s.read()).toEqual([]);
    const events = await s.read("turn,command-receipt");
    expect(events.map(e => e.type)).toEqual(["turn", "command-receipt", "command-receipt", "command-receipt", "turn"]);
    expect(JSON.stringify(events)).not.toContain("dropped");
    expect((await s.read("turn")).map(e => e.type)).toEqual(["turn", "turn"]);

    const req = mockReq({ auth: s.auth, params: { id: s.id }, query: { include: "command-receipt" } });
    const res = mockRes();
    await stream(req, res);
    req.__close();
    expect(res.chunks.join("")).toContain('"outcome":"written"');
    expect(res.chunks.join("")).not.toContain('"type":"turn"');

    for (const body of [
      { type: "command-receipt", commandId, outcome: "ran" },
      { type: "command-receipt", commandId: "short", outcome: "written" },
      { type: "turn" },
    ]) expect((await s.send(body, postEvent)).nextErr?.name).toBe("ZodError");
  });

  it("refuses the new event types like any unknown type while the switch is off", async () => {
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "false");
    const s = await session("v2-events-off");
    for (const body of [{ type: "turn", turnId: null }, { type: "command-receipt", commandId, outcome: "written" }]) {
      expect((await s.send(body, postEvent)).nextErr?.name).toBe("ZodError");
    }
    expect(await s.read("turn,command-receipt")).toEqual([]);
  });
});
