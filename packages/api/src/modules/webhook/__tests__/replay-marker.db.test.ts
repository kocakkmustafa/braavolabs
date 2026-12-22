/** OTO-09 b — the replay marker against a real Redis (the atomic compare runs as a script there). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import net from "net";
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

  it("OTO-09 c: a claim whose reply was lost, so that ioredis sends the SET again, is still our own", async () => {
    // A proxy that cuts the connection instead of passing on the first reply to the claim.
    const target = new URL(url!);
    let cuts = 0;
    let sets = 0;
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(target.port || 6379), target.hostname);
      let cut = false;
      client.on("data", (data) => {
        if (data.includes("processing:")) { sets++; cut = cuts === 0; }
        server.write(data);
      });
      server.on("data", (data) => {
        if (!cut) { client.write(data); return; }
        if (cuts++ > 0) return;
        // Only once the SET was applied: otherwise the second one would simply succeed.
        void vi.waitFor(async () => expect(await redis.exists(key)).toBe(1)).finally(() => { client.destroy(); server.destroy(); });
      });
      client.on("error", () => undefined).on("close", () => server.destroy());
      server.on("error", () => undefined).on("close", () => client.destroy());
    });
    await new Promise<void>((ok) => { proxy.listen(0, "127.0.0.1", ok); });
    // The options of lib/redis.ts
    const lossy = new Redis({
      host: "127.0.0.1", port: (proxy.address() as net.AddressInfo).port, maxRetriesPerRequest: null, enableReadyCheck: false,
      db: Number(target.pathname.slice(1) || 0),
      ...(target.username ? { username: decodeURIComponent(target.username) } : {}),
      ...(target.password ? { password: decodeURIComponent(target.password) } : {}),
    });
    lossy.on("error", () => undefined);
    try {
      const m = await ReplayMarker.claim(lossy, key);
      expect([cuts, sets]).toEqual([1, 2]);
      expect(m).toBeInstanceOf(ReplayMarker);
      expect(await ReplayMarker.claim(redis, key)).toBe("busy"); // another copy still is
      await (m as ReplayMarker).starting(); // the script accepts the token of the re-sent claim
      expect(await redis.get(key)).toMatch(/^starting:/);
      await (m as ReplayMarker).drop();
      expect(await redis.exists(key)).toBe(0);
    } finally {
      lossy.disconnect();
      await new Promise((ok) => { proxy.close(ok); });
      await redis.del(key);
    }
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
