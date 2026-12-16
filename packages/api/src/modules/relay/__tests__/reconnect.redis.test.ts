import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer, type Socket } from "node:net";
import Redis from "ioredis";
import { expect, it, vi } from "vitest";
import { createRedisRegistryStore } from "../registry-store";
import type { SessionRecord } from "../relay.core";

vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const url = process.env.REDIS_TEST_URL;

// Drop the actual Redis reply before ioredis can remove the pending EVAL.
// No concurrent requests run through this bridge while the cut is armed.
async function replyBridge(target: URL) {
  const sockets = new Set<Socket>();
  let armed = false;
  let dropped = false;
  const server = createServer(client => {
    const upstream = createConnection(Number(target.port || 6379), target.hostname);
    const close = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
    };
    sockets.add(client);
    for (const socket of [client, upstream]) {
      socket.on("error", close);
      socket.on("close", close);
    }
    client.pipe(upstream);
    const reply: Buffer[] = [];
    upstream.on("data", chunk => {
      if (!armed) return client.write(chunk);
      reply.push(chunk);
      const bytes = Buffer.concat(reply);
      if (!bytes.includes("\r\n")) return;
      armed = false;
      dropped = bytes.toString() === ":1\r\n";
      close();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing bridge port");
  const local = new URL(target);
  local.hostname = "127.0.0.1";
  local.port = String(address.port);
  return {
    url: local.href,
    arm() { armed = true; },
    dropped: () => dropped,
    close() {
      for (const socket of sockets) socket.destroy();
      server.close();
    },
  };
}

it.skipIf(!url)("a dropped Redis reply never resends a nonterminal command on reconnect", async () => {
  const bridge = await replyBridge(new URL(url!));
  vi.stubEnv("REDIS_URL", bridge.url);
  const { redis } = await import("../../../lib/redis");
  const { publishControlCommand, relayCommandChannel, getBufferedControlCommands } = await import("../bus");
  const observer = new Redis(url!);
  const sub = observer.duplicate();
  const store = createRedisRegistryStore(observer);
  const tenantId = randomUUID();
  const sessionId = randomUUID();
  const record: SessionRecord = {
    tenantId, sessionId, userId: randomUUID(), surface: "desktop", createdAt: new Date().toISOString(),
    status: "active", sequence: { commands: 0, events: 0 },
  };
  const live: unknown[] = [];
  sub.on("message", (_, message) => live.push(JSON.parse(message)));
  try {
    await store.save(record, "create");
    await sub.subscribe(relayCommandChannel(tenantId, sessionId));
    const publisher = redis;
    await publisher.ping();
    const reconnected = once(publisher, "ready", { signal: AbortSignal.timeout(5000) });
    bridge.arm();
    const confirmed = await publishControlCommand(record, { type: "steer", message: "first" });
    await reconnected;
    expect(bridge.dropped()).toBe(true);
    expect(await publishControlCommand(record, { type: "steer", message: "second" })).toBe(true);
    const history = await getBufferedControlCommands(sessionId, tenantId);
    expect(history).toMatchObject([{ message: "first", seq: 1 }, { message: "second", seq: 2 }]);
    await vi.waitFor(() => expect(live).toEqual(history));
    expect((await store.load(tenantId, sessionId))?.sequence.commands).toBe(2);
    expect(confirmed).toBe(false);
  } finally {
    redis.disconnect();
    sub.disconnect();
    bridge.close();
    await observer.del(`relay:sess:cmds:buf:${tenantId}:${sessionId}`);
    await store.remove(tenantId, sessionId);
    observer.disconnect();
    vi.unstubAllEnvs();
  }
}, 10000);
