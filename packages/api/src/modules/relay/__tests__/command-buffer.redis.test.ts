/** Exercise the production Lua on a disposable Redis, including a PUBLISH error at capacity. */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { createRedisRegistryStore } from "../registry-store";
import type { SessionRecord } from "../relay.core";

const url = process.env.REDIS_TEST_URL;

it.skipIf(!url)("a rejected command cannot be replayed or displace an accepted command", async () => {
  vi.stubEnv("REDIS_URL", url);
  const { redis } = await import("../../../lib/redis");
  const { publishControlCommand, getBufferedControlCommands } = await import("../bus");
  const session: SessionRecord = {
    tenantId: randomUUID(),
    sessionId: randomUUID(),
    userId: randomUUID(),
    surface: "desktop",
    createdAt: new Date().toISOString(),
    status: "active",
    sequence: { events: 0, commands: 0 },
  };
  const key = `relay:sess:cmds:buf:${session.tenantId}:${session.sessionId}`;
  const store = createRedisRegistryStore(redis);
  await store.save(session, "create");
  const run = vi.spyOn(redis, "eval");
  try {
    expect(await publishControlCommand(session, { type: "steer", message: "first" })).toBe(true);
    expect(await publishControlCommand(session, { type: "steer", message: "second" })).toBe(true);
    const before = await getBufferedControlCommands(session.sessionId, session.tenantId);
    expect(before.map((c) => c.seq)).toEqual([1, 2]);
    // Replay the actual script with a two-entry cap and a missing channel.
    // Redis rejects the nil PUBLISH argument after the tentative append.
    const [script, keys, buf, registry, , , , direction, , tenant, id, user, mode, , channel] = run.mock.calls[0];
    const args = [buf, registry, JSON.stringify({ type: "kill" }), 60, 2, direction, 3, tenant, id, user, mode, 3600];
    expect(await redis.eval(script, keys, ...args)).toBe(0);
    expect(await getBufferedControlCommands(session.sessionId, session.tenantId)).toEqual(before);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect(await store.load(session.tenantId, session.sessionId)).toMatchObject({ status: "active", sequence: { commands: 3 } });
    // A failed expiry must not leave an unbounded event buffer.
    const eventKey = `relay:sess:events:buf:${tenant}:${id}`;
    try {
      expect(await redis.eval(script, keys, eventKey, registry, "{}", "invalid", 2, "events", 1,
        tenant, id, user, mode, 0, channel)).toBe(0);
      expect(await redis.exists(eventKey)).toBe(0);
    } finally {
      await redis.del(eventKey);
    }
    expect(await redis.eval(script, keys, ...args, channel)).toBe(4);
    expect((await store.load(session.tenantId, session.sessionId))?.status).toBe("ended");
    expect(await getBufferedControlCommands(session.sessionId, session.tenantId)).toEqual([before[1], { type: "kill", seq: 4 }]);
  } finally {
    run.mockRestore();
    await redis.del(key);
    await store.remove(session.tenantId, session.sessionId);
    redis.disconnect();
    vi.unstubAllEnvs();
  }
});
