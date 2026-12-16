import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { SessionRecord } from "../relay.core";
import { createRedisRegistryStore } from "../registry-store";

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
    const writers = Array.from({ length: 32 }, () => structuredClone(initial));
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
    expect(await bus.publishControlCommand(stale, { type: "kill" })).toBe(true);
    expect((await bus.getBufferedControlCommands(sessionId, tenantId, 32)).map(c => c.seq)).toEqual([33]);
    expect(stale.sequence.commands).toBe(33);
  } finally {
    sub.disconnect();
    await redis.del(commands, events);
    await store.remove(tenantId, sessionId);
    redis.disconnect();
    vi.unstubAllEnvs();
  }
});
