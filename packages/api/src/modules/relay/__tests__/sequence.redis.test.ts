import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createRelayState, type SessionRecord } from "../relay.core";
import { createRedisRegistryStore, hydrateSession } from "../registry-store";

vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const url = process.env.REDIS_TEST_URL;

it.skipIf(!url)("independent writers share publish order, including after the replay buffer expires", async () => {
  vi.stubEnv("REDIS_URL", url);
  const { redis } = await import("../../../lib/redis");
  const bus = await import("../bus");
  const store = createRedisRegistryStore(redis);
  const tenantId = randomUUID();
  const sessionId = randomUUID();
  const initial: SessionRecord = {
    tenantId, sessionId, userId: randomUUID(), surface: "cli", createdAt: new Date().toISOString(),
    status: "active", sequence: { commands: 0, events: 0 },
  };
  const commands = `relay:sess:cmds:buf:${tenantId}:${sessionId}`;
  const events = `relay:sess:events:buf:${tenantId}:${sessionId}`;
  const sub = redis.duplicate();
  const live: Record<string, number[]> = {};
  const commandChannel = bus.relayCommandChannel(tenantId, sessionId);
  const eventChannel = bus.relayEventChannel(tenantId, sessionId);
  sub.on("message", (channel, raw) => (live[channel] ??= []).push(JSON.parse(raw).seq));
  try {
    await store.save(initial, "create");
    await sub.subscribe(commandChannel, eventChannel);
    const writers = await Promise.all(Array.from({ length: 32 }, async () => {
      const state = createRelayState();
      await hydrateSession(state, store, tenantId, sessionId, () => {});
      return state.sessions.get(sessionId)!;
    }));
    const sequence = writers.map((_, i) => i + 1);
    await Promise.all(writers.flatMap((session, i) => [
      bus.publishSessionEvent(session, { type: "agent-turn", summary: String(i) }),
      bus.publishControlCommand(session, { type: "steer", message: String(i) }),
    ]));
    expect((await bus.getBufferedControlCommands(sessionId, tenantId)).map(c => c.seq)).toEqual(sequence);
    expect((await bus.getBufferedSessionEvents(sessionId, tenantId)).map(e => e.seq)).toEqual(sequence);
    await vi.waitFor(() => expect(live).toEqual({ [commandChannel]: sequence, [eventChannel]: sequence }));
    expect((await store.load(tenantId, sessionId))?.sequence).toEqual({ events: 32, commands: 32 });

    await redis.del(commands, events);
    const stale = writers[0];
    expect(await bus.publishControlCommand(stale, { type: "steer", message: "after expiry" })).toBe(true);
    expect((await bus.getBufferedControlCommands(sessionId, tenantId, 32)).map(c => c.seq)).toEqual([33]);
    expect(stale.sequence.commands).toBe(33);
    await bus.publishSessionEvent(stale, {
      type: "panel-snapshot", company: { name: "Test" }, agents: [], routines: [],
      month: { inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 },
    });
    expect(await bus.getBufferedSessionEvents(sessionId, tenantId, 32)).toMatchObject([{
      seq: 33, agents: [], routines: [], month: { inputTokens: Number.MAX_SAFE_INTEGER },
    }]);

    const max = Number.MAX_SAFE_INTEGER;
    await store.save({ ...initial, sequence: { commands: max - 1, events: 33 } }, "update");
    expect(await bus.publishControlCommand(writers[1], { type: "steer", message: "last" })).toBe(true);
    expect(await bus.publishControlCommand(writers[2], { type: "kill" })).toBe(false);
    expect((await bus.getBufferedControlCommands(sessionId, tenantId, 33)).map(c => c.seq)).toEqual([max]);
    expect((await store.load(tenantId, sessionId))?.sequence.commands).toBe(max);

    await store.save({ ...initial, status: "ended" }, "update");
    expect(await bus.publishControlCommand(writers[3], { type: "kill" })).toBe(false);
    await store.remove(tenantId, sessionId);
    await redis.del(commands, events);
    expect(await bus.publishControlCommand(stale, { type: "kill" })).toBe(false);
    await bus.publishSessionEvent(stale, { type: "status", state: "running" });
    expect(await redis.exists(commands, events)).toBe(0);
  } finally {
    sub.disconnect();
    await redis.del(commands, events);
    await store.remove(tenantId, sessionId);
    redis.disconnect();
    vi.unstubAllEnvs();
  }
});
