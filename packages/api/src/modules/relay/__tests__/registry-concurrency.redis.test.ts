import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { expect, it, vi } from "vitest";
import { authorizeCommand, createRelayState, endSession, type SessionRecord } from "../relay.core";
import { createRedisRegistryStore, hydrateSession, persistSession, REGISTRY_ENDED_TTL_SECONDS } from "../registry-store";

const url = process.env.REDIS_TEST_URL;

it.skipIf(!url)("a delayed writer cannot reopen a session closed by a different API instance", async () => {
  const a = new Redis(url!);
  const b = new Redis(url!);
  const writer = createRedisRegistryStore(a);
  const closer = createRedisRegistryStore(b);
  const tenantId = randomUUID();
  const sessionId = randomUUID();
  const userId = randomUUID();
  const key = `relay:registry:${tenantId}:session:${sessionId}`;
  const record: SessionRecord = {
    tenantId, sessionId, userId, surface: "desktop", createdAt: new Date().toISOString(),
    status: "active", sequence: { events: 0, commands: 0 },
  };
  const warn = vi.fn();
  const first = createRelayState();
  const second = createRelayState();
  try {
    await writer.save(record, "create");
    await hydrateSession(first, writer, tenantId, sessionId, warn);
    await hydrateSession(second, closer, tenantId, sessionId, warn);
    const delayed = first.sessions.get(sessionId)!;
    const closing = second.sessions.get(sessionId)!;
    delayed.sequence.events = Number.MAX_SAFE_INTEGER;
    closing.sequence.commands++;
    endSession(second, sessionId);
    await persistSession(second, closer, closing, warn);
    expect(await a.ttl(key)).toBeGreaterThan(0);
    expect(await a.ttl(key)).toBeLessThanOrEqual(REGISTRY_ENDED_TTL_SECONDS);
    // Simulate time passing without a wall-clock sleep.
    await b.expire(key, 90);
    await persistSession(first, writer, delayed, warn);

    const fresh = createRelayState();
    await hydrateSession(fresh, closer, tenantId, sessionId, warn);
    const expected = { ...record, status: "ended", sequence: { events: Number.MAX_SAFE_INTEGER, commands: 1 } };
    expect(fresh.sessions.get(sessionId)).toEqual(expected);
    expect(authorizeCommand(fresh, tenantId, userId, sessionId, { type: "steer", message: "late" }).ok).toBe(false);
    expect(delayed).toEqual(expected);
    expect(await a.ttl(key)).toBeGreaterThan(0);
    expect(await a.ttl(key)).toBeLessThanOrEqual(90);
    await closer.remove(tenantId, sessionId);
    await persistSession(first, writer, delayed, warn);
    expect(await closer.load(tenantId, sessionId)).toBeUndefined();
    expect(first.sessions.has(sessionId)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  } finally {
    await a.del(key, `relay:registry:${tenantId}:index`);
    a.disconnect();
    b.disconnect();
  }
});

it.skipIf(!url)("concurrent updates merge both cursors and keep the original owner and metadata", async () => {
  const a = new Redis(url!);
  const b = new Redis(url!);
  const writer = createRedisRegistryStore(a);
  const closer = createRedisRegistryStore(b);
  const tenantId = randomUUID();
  const sessionId = randomUUID();
  const record: SessionRecord = {
    tenantId, sessionId, userId: randomUUID(), surface: "cli", createdAt: new Date().toISOString(),
    label: 'Braavo chat · "test" 🧪', status: "active", sequence: { events: 0, commands: 0 },
  };
  try {
    await writer.save(record, "create");
    await expect(closer.save({ ...record, userId: randomUUID(), status: "ended" }, "update")).rejects.toThrow(/identity mismatch/);
    expect(await writer.load(tenantId, sessionId)).toEqual(record);
    await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? closer : writer).save({
      ...record, label: "stale", status: i === 19 ? "ended" : "active",
      sequence: { events: i, commands: Number.MAX_SAFE_INTEGER - i },
    }, "update")));
    await expect(writer.save(record, "create")).rejects.toThrow(/already exists/);
    expect(await closer.loadTenant(tenantId)).toEqual([{
      ...record, status: "ended", sequence: { events: 39, commands: Number.MAX_SAFE_INTEGER },
    }]);
  } finally {
    await writer.remove(tenantId, sessionId);
    a.disconnect();
    b.disconnect();
  }
});
