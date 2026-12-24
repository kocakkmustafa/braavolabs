/** The instruction queue on a disposable Redis: a script sent again, and a real loss of the subscriber's connection (SOH-04). */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Router } from "express";
import { expect, it, vi } from "vitest";
import { createRedisRegistryStore } from "../registry-store";
import { registerSession, type SessionRecord } from "../relay.core";

vi.mock("../../../middleware/auth", () => ({ authMiddleware: () => undefined }));
vi.mock("../../../lib/account-closure", () => ({ isAccountClosed: async () => false }));

const url = process.env.REDIS_TEST_URL;

it.skipIf(!url)("a script that is sent again adds nothing; a cut subscriber gets what was sent meanwhile, once and in order", async () => {
  vi.stubEnv("REDIS_URL", url);
  const { redis } = await import("../../../lib/redis");
  const { getBufferedSessionEvents, publishControlCommand, readControlCommands, reportExpiredCommand } = await import("../bus");
  const { relayRouter, relayState } = await import("../router");
  const store = createRedisRegistryStore(redis);
  const tenantId = randomUUID(), userId = randomUUID();
  const made: SessionRecord[] = [];
  const session = async () => {
    const result = registerSession(relayState, tenantId, userId, { surface: "cli" }, { mintId: () => randomUUID() });
    if (!result.ok) throw new Error("not registered");
    made.push(result.record);
    await store.save(result.record, "create");
    return result.record;
  };
  const run = vi.spyOn(redis, "eval"), subscribers = vi.spyOn(redis, "duplicate");
  let close = () => {};
  try {
    // ioredis repeats a script whose answer was lost with the connection.
    const again = async () => (redis.eval as (...a: unknown[]) => Promise<unknown>)(...run.mock.calls.at(-1)!);
    const one = await session();
    expect(await publishControlCommand(one, { type: "steer", message: "only once" })).toBe(true);
    expect(await again()).toBe(1);
    expect(await publishControlCommand(one, { type: "kill" })).toBe(true);
    expect(await again()).toBe(2); // the Stop ended the session; its repeated script still says "delivered"
    expect((await readControlCommands(one.sessionId, tenantId)).map(c => [c.seq, c.type])).toEqual([[1, "steer"], [2, "kill"]]);

    // The phone tries again after the API died before it settled the claim: still one entry. Other words are another one.
    const three = await session();
    const steer = { type: "steer", message: "go", commandId: randomUUID() } as const;
    for (const message of ["go", "go", "other"]) expect(await publishControlCommand(three, { ...steer, message })).toBe(true);
    expect((await readControlCommands(three.sessionId, tenantId)).map((c: any) => c.message)).toEqual(["go", "other"]);
    // The first answer to SET NX is lost and the client sends it again: the expiry is still told, and only once.
    const set = redis.set.bind(redis) as (...a: unknown[]) => Promise<unknown>;
    const lost = vi.spyOn(redis, "set").mockImplementationOnce((async (...a: unknown[]) => { await set(...a); return set(...a); }) as never);
    await reportExpiredCommand(three, steer.commandId);
    lost.mockRestore();
    await reportExpiredCommand(three, steer.commandId);
    expect((await getBufferedSessionEvents(three.sessionId, tenantId)).map((e: any) => e.outcome)).toEqual(["refused_expired"]);

    const two = await session();
    const layer = (relayRouter as Router).stack.find(l => l.route?.path === "/sessions/:id/commands" && (l.route as any).methods.get)!;
    const chunks: string[] = [];
    const req: any = { params: { id: two.sessionId }, query: {}, headers: {}, auth: { tenantId, userId, role: "member" }, on: (_: string, cb: () => void) => { close = cb; } };
    const res: any = { writeHead() {}, flushHeaders() {}, status() { return this; }, json() {}, write: (c: string) => chunks.push(c), end() {} };
    await layer.route!.stack.at(-1)!.handle(req, res, () => {});
    const got = () => chunks.filter(c => c.includes("data: {\"")).map(c => JSON.parse(c.split("data: ")[1]!).message);
    await publishControlCommand(two, { type: "steer", message: "before" });
    await vi.waitFor(() => expect(got()).toEqual(["before"]));
    for (let round = 1; round <= 3; round++) {
      const sub = subscribers.mock.results.at(-1)!.value as typeof redis; // only this stream's connection: the server is shared
      await vi.waitFor(() => expect(sub.status).toBe("ready"));
      const closed = once(sub, "close");
      sub.stream.destroy();
      await closed;
      await publishControlCommand(two, { type: "steer", message: `gap ${round}a` });
      await publishControlCommand(two, { type: "steer", message: `gap ${round}b` });
      await vi.waitFor(() => expect(got().at(-1)).toBe(`gap ${round}b`), { timeout: 10_000 });
    }
    expect(got()).toEqual(["before", "gap 1a", "gap 1b", "gap 2a", "gap 2b", "gap 3a", "gap 3b"]);
  } finally {
    close();
    run.mockRestore();
    subscribers.mockRestore();
    for (const s of made) {
      await redis.del(`relay:sess:cmds:buf:${tenantId}:${s.sessionId}`, `relay:sess:events:buf:${tenantId}:${s.sessionId}`);
      await store.remove(tenantId, s.sessionId);
    }
    redis.disconnect();
    vi.unstubAllEnvs();
  }
}, 60_000);
