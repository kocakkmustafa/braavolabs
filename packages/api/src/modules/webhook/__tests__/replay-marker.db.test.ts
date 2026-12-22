/** OTO-09 b — the replay marker against a real Redis (the atomic compare runs as a script there). */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import crypto from "crypto";
import { Redis } from "ioredis";
import { NATIVE_REPLAY_TTL_S } from "../provider-signature";
import { PROCESSING_TTL_S, ReplayMarker } from "../replay-marker";

const url = process.env.TEST_REDIS_URL;

(url ? describe : describe.skip)("OTO-09 b · replay marker on real Redis", () => {
  let redis: Redis;
  let key: string;
  beforeAll(() => { redis = new Redis(url!); });
  afterAll(async () => { await redis.quit(); });
  beforeEach(() => { key = `test:wh:native:${crypto.randomUUID()}`; });

  const claimed = async () => {
    const m = await ReplayMarker.claim(redis, key);
    if (!(m instanceof ReplayMarker)) throw new Error(`not claimed: ${m}`);
    return m;
  };

  it("a second copy is busy until a run started, then a duplicate; only the last phases live long", async () => {
    const m = await claimed();
    expect(await ReplayMarker.claim(redis, key)).toBe("busy");
    expect(await redis.ttl(key)).toBeLessThanOrEqual(PROCESSING_TTL_S);
    await m.starting();
    expect(await ReplayMarker.claim(redis, key)).toBe("busy");
    expect(await redis.ttl(key)).toBeGreaterThan(NATIVE_REPLAY_TTL_S - 60);
    await m.done();
    expect(await ReplayMarker.claim(redis, key)).toBe("duplicate");
    expect(await redis.ttl(key)).toBeGreaterThan(NATIVE_REPLAY_TTL_S - 60);
    await redis.del(key);
  });

  it("a dropped marker can be claimed again", async () => {
    const m = await claimed();
    await m.starting();
    await m.drop();
    await (await claimed()).drop();
    expect(await redis.exists(key)).toBe(0);
  });

  it("a change that was applied although its reply was lost can still be repeated or dropped", async () => {
    let lose = true;
    const lossy = {
      set: redis.set.bind(redis), get: redis.get.bind(redis),
      eval: async (...a: Parameters<Redis["eval"]>) => {
        const reply = await redis.eval(...a);
        if (lose) throw new Error("reply lost");
        return reply;
      },
    } as unknown as Redis;
    const m = (await ReplayMarker.claim(lossy, key)) as ReplayMarker;
    await expect(m.starting()).rejects.toThrow("reply lost");
    expect(await redis.get(key)).toMatch(/^starting:/);
    lose = false;
    await m.starting();
    await m.drop();
    expect(await redis.exists(key)).toBe(0);
  });

  it("a handler whose marker lapsed cannot start, and does not touch the next copy's marker", async () => {
    const stalled = await claimed();
    await redis.del(key); // the 5 minutes passed
    const next = await claimed();
    await expect(stalled.starting()).rejects.toThrow("lost");
    await stalled.drop();
    await next.starting();
    await next.done();
    expect(await ReplayMarker.claim(redis, key)).toBe("duplicate");
    await redis.del(key);
  });
});
