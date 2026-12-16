/** Exercise the production Lua on a disposable Redis, including a PUBLISH error at capacity. */
import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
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
  const run = vi.spyOn(redis, "eval");
  try {
    expect(await publishControlCommand(session, { type: "steer", message: "first" })).toBe(true);
    expect(await publishControlCommand(session, { type: "steer", message: "second" })).toBe(true);
    const before = await getBufferedControlCommands(session.sessionId, session.tenantId);
    expect(before.map((c) => c.seq)).toEqual([1, 2]);
    // Replay the actual script with a two-entry cap and a missing channel.
    // Redis rejects the nil PUBLISH argument after the tentative append.
    const script = run.mock.calls[0][0];
    expect(await redis.eval(script, 1, key, "rejected", 60, 2)).toBe(0);
    expect(await getBufferedControlCommands(session.sessionId, session.tenantId)).toEqual(before);
    expect(await redis.ttl(key)).toBeGreaterThan(0);
    expect(await redis.eval(script, 1, key, "third", 60, 2, key)).toBe(1);
    expect(await redis.lrange(key, 0, -1)).toEqual([JSON.stringify(before[1]), "third"]);
  } finally {
    run.mockRestore();
    await redis.del(key);
    redis.disconnect();
    vi.unstubAllEnvs();
  }
});
