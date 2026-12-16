import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { SessionRecord } from "../relay.core";
import { createRedisRegistryStore, REGISTRY_ENDED_TTL_SECONDS, sessionKey } from "../registry-store";

vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const url = process.env.REDIS_TEST_URL;

it.skipIf(!url)("a terminal frame fences the next writer before the HTTP request saves its snapshot", async () => {
  vi.stubEnv("REDIS_URL", url);
  const { redis } = await import("../../../lib/redis");
  const { publishControlCommand, publishSessionEvent, getBufferedControlCommands, relayHostEnd } = await import("../bus");
  const store = createRedisRegistryStore(redis);
  const tenantId = randomUUID();
  try {
    for (const mode of ["daemon", "kill", "host", "lost reply"]) {
      const sessionId = randomUUID();
      const record: SessionRecord = {
        tenantId, sessionId, userId: randomUUID(), surface: "cli", createdAt: new Date().toISOString(),
        label: mode === "daemon" ? "Braavo chat · laptop" : "job",
        status: "active", sequence: { commands: 0, events: 0 },
      };
      const stale = structuredClone(record);
      try {
        await store.save(record, "create");
        if (mode === "host") await publishSessionEvent(record, { type: "status", state: "ended" });
        else if (mode === "lost reply") {
          // Execute the real script, then drop only the acknowledgement.
          const evaluate = redis.eval.bind(redis);
          const drop = vi.spyOn(redis, "eval").mockImplementationOnce(async (...args) => {
            await evaluate(...args);
            throw new Error("lost Redis acknowledgement");
          });
          try {
            expect(await publishControlCommand(record, { type: "kill" })).toBe(false);
          } finally {
            drop.mockRestore();
          }
          expect(await getBufferedControlCommands(sessionId, tenantId)).toMatchObject([{ type: "kill", seq: 1 }]);
        } else expect(await publishControlCommand(record, { type: "kill" })).toBe(true);
        // Intentionally no persistSession here. A different process is ready to publish.
        const accepted = await publishControlCommand(stale, { type: "steer", message: "next" });
        expect(accepted, mode).toBe(mode === "daemon");
        expect((await store.load(tenantId, sessionId))?.status).toBe(mode === "daemon" ? "active" : "ended");
        if (mode !== "daemon") {
          const ttl = await redis.ttl(sessionKey(tenantId, sessionId));
          expect(ttl).toBeGreaterThan(0);
          expect(ttl).toBeLessThanOrEqual(REGISTRY_ENDED_TTL_SECONDS);
        }
      } finally {
        await store.remove(tenantId, sessionId);
        await redis.del(`relay:sess:cmds:buf:${tenantId}:${sessionId}`, `relay:sess:events:buf:${tenantId}:${sessionId}`,
          relayHostEnd(tenantId, sessionId));
      }
    }
  } finally {
    redis.disconnect();
    vi.unstubAllEnvs();
  }
});
