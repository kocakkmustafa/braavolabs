/** The slots of a tool's minute on a real Redis. Skips unless REDIS_TEST_URL is set. */
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const url = process.env.REDIS_TEST_URL;
const h = vi.hoisted(() => ({ redis: {} as Record<string, unknown> }));
vi.mock("../../../lib/redis", () => ({ redis: new Proxy({}, { get: (_t, k: string) => { const v = h.redis[k]; return typeof v === "function" ? v.bind(h.redis) : v; } }) }));
import { ToolSlot, toolSlotKey } from "../tool-slots";

describe.skipIf(!url)("the calls of one minute that begin together", () => {
  let real: Redis;
  beforeAll(() => { real = new Redis(url!); });
  afterAll(async () => { await real.quit(); });
  const world = () => { h.redis = real as never; const co = randomUUID(); return { co, take: async (n = 1) => { const s = new ToolSlot(); return { s, full: await s.take("t", n, co) }; } }; };

  it("lets exactly the limit through, per company and tool", async () => {
    const { co, take } = world();
    const all = await Promise.all(Array.from({ length: 20 }, () => take(3)));
    expect(all.filter((c) => c.full === null)).toHaveLength(3);
    expect(all.find((c) => c.full)!.full).toBe('Rate limit exceeded: 3/3 calls/min for "t"');
    expect(await new ToolSlot().take("other", 3, co)).toBeNull();
    expect(await new ToolSlot().take("t", 3, randomUUID())).toBeNull();
    expect(await new ToolSlot().take("t", undefined, co)).toBeNull();
    const left = await real.pttl(toolSlotKey(co, "t"));
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThanOrEqual(60_000);
  });

  it("a call that did not begin gives its place back, one that began keeps it for a minute from its start", async () => {
    const { co, take } = world();
    const first = await take();
    expect((await take()).full).not.toBeNull();
    first.s.end();
    await vi.waitFor(async () => expect(await real.zcard(toolSlotKey(co, "t"))).toBe(0));
    const second = await take();
    expect(second.full).toBeNull();
    second.s.began();
    second.s.end();
    expect((await take()).full).not.toBeNull();
    const [id] = await real.zrange(toolSlotKey(co, "t"), 0, -1);
    await real.zadd(toolSlotKey(co, "t"), Date.now() - 61_000, id!);
    expect((await take()).full).toBeNull();
  });

  it("a Redis that fails or does not answer refuses nothing", async () => {
    for (const broken of [{ eval: () => Promise.reject(new Error("down")) }, { eval: () => new Promise(() => undefined), zrem: () => new Promise(() => undefined) }, {}]) {
      h.redis = broken as never;
      const slot = new ToolSlot();
      const began = Date.now();
      expect(await slot.take("t", 1, "co")).toBeNull();
      expect(Date.now() - began).toBeLessThan(2_000);
      expect(() => slot.end()).not.toThrow();
    }
  });
});
