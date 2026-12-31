/** Commands that wait for a computer that is away: none is dropped without a word, and an expired one is told (disposable Redis). */
import { randomUUID } from "node:crypto";
import type { Router } from "express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { redis as Redis } from "../../../lib/redis";
import { registerSession, type SessionRecord } from "../relay.core";

vi.mock("../../../middleware/auth", () => ({ authMiddleware: () => undefined }));
vi.mock("../../../lib/account-closure", () => ({ isAccountClosed: async () => false }));

const url = process.env.REDIS_TEST_URL;
const FULL = 250, MINUTE = 60_000;

describe.skipIf(!url)("a relay queue nobody empties", () => {
  const auth = { tenantId: randomUUID(), userId: randomUUID(), role: "member" };
  let redis: typeof Redis, router: Router, state: typeof import("../router").relayState, bus: typeof import("../bus");
  let one: SessionRecord;
  const open: (() => void)[] = [];

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", url);
    ({ redis } = await import("../../../lib/redis"));
    bus = await import("../bus");
    ({ relayRouter: router, relayState: state } = await import("../router"));
  });
  beforeEach(async () => {
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
    vi.useFakeTimers({ toFake: ["Date"] });
    const { createRedisRegistryStore } = await import("../registry-store");
    const made = registerSession(state, auth.tenantId, auth.userId, { surface: "cli" }, { mintId: () => randomUUID() });
    if (!made.ok) throw new Error("not registered");
    one = made.record;
    await createRedisRegistryStore(redis).save(one, "create");
  });
  afterEach(() => { for (const close of open.splice(0)) close(); vi.useRealTimers(); });
  afterAll(async () => {
    const keys = await redis.keys(`relay:*${auth.tenantId}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
    vi.unstubAllEnvs();
  });

  const call = async (method: "get" | "post", path: string, extra: object) => {
    const layer = router.stack.find(l => l.route?.path === `/sessions/:id/${path}` && (l.route as any).methods[method])!;
    const chunks: string[] = [];
    const answer: { status: number; body?: any; error?: any; chunks: string[]; close: () => void } = { status: 200, chunks, close: () => {} };
    const req: any = { params: { id: one.sessionId }, query: {}, headers: {}, body: {}, auth, ...extra,
      on: (_: string, cb: () => void) => { answer.close = cb; open.push(cb); } };
    const res: any = { writeHead() {}, flushHeaders() {}, status(code: number) { answer.status = code; return this; },
      json(body: unknown) { answer.body = body; return this; }, write: (c: string) => chunks.push(c), end() {} };
    await layer.route!.stack.at(-1)!.handle(req, res, (err: unknown) => { answer.error = err; });
    return answer;
  };
  const send = (body: object) => call("post", "commands", { body });
  const steer = (n: number) => ({ type: "steer", message: `line ${n}`, commandId: `cmd_${String(n).padStart(8, "0")}` });
  const fill = async (from: number, to: number) => {
    for (let n = from; n <= to; n++) expect(await bus.publishControlCommand(one, steer(n) as never)).toBe(true);
  };
  const waiting = async () => (await bus.readControlCommands(one.sessionId, auth.tenantId)).map((c: any) => c.message ?? c.type);
  const handed = (a: { chunks: string[] }) => a.chunks.filter(c => c.includes("data: {\"")).map(c => JSON.parse(c.split("data: ")[1]!).message);
  const receipts = async () => (await call("get", "events/poll", { query: { include: "turn,command-receipt" } })).body.events
    .map((e: any) => [e.commandId, e.outcome]);
  const mark = async () => Number(await redis.zscore(`relay:sess:cmds:taken:${auth.tenantId}:${one.sessionId}`, "seq"));

  it("refuses a command for a full queue instead of dropping one that still waits; a Stop is taken", async () => {
    await fill(1, FULL);
    const refused = await send(steer(251));
    expect(refused.error).toMatchObject({ statusCode: 503, code: "RELAY_QUEUE_FULL" });
    expect(refused.error.message).toContain("not sent");
    expect((await waiting())).toHaveLength(FULL);
    expect((await waiting())[0]).toBe("line 1");
    // Not a claim that hangs: with room again the same command goes out.
    const computer = await call("get", "commands", {});
    expect(handed(computer)).toHaveLength(FULL);
    await vi.waitFor(async () => expect(await mark()).toBe(FULL));
    expect((await send(steer(251))).body).toMatchObject({ success: true, duplicate: false });
    await vi.waitFor(() => expect(handed(computer).at(-1)).toBe("line 251"));
    expect(await waiting()).toHaveLength(FULL); // the oldest one, which the computer had, made room
    expect((await waiting())[0]).toBe("line 2");
  }, 30_000);

  it("takes the Stop on top of a full queue and loses nothing for it", async () => {
    await fill(1, FULL);
    expect((await send({ type: "kill", commandId: "cmd_stop0001" })).body).toMatchObject({ success: true });
    const all = await waiting();
    expect(all).toHaveLength(FULL + 1);
    expect([all[0], all.at(-1)]).toEqual(["line 1", "kill"]);
  }, 30_000);

  it("a computer that comes back with its last number had everything before it", async () => {
    await fill(1, FULL);
    const computer = await call("get", "commands", { headers: { "last-event-id": "249" } });
    expect(handed(computer)).toEqual(["line 250"]);
    await vi.waitFor(async () => expect(await mark()).toBe(FULL));
    computer.close();
    // A number that never was hides nothing.
    const wrong = await call("get", "commands", { headers: { "last-event-id": "99999" } });
    wrong.close();
    await fill(251, 252);
    expect(await mark()).toBe(FULL);
  }, 30_000);

  it("a sealed command is refused by a full queue too", async () => {
    await fill(1, FULL);
    const frame = { type: "sealed", v: 1, alg: "x", epoch: 1, sender: "phone", nonce: "n", ct: "c" };
    expect(await bus.publishSealedFrame(one, "commands", frame as never)).toBe("full");
    expect((await waiting())[0]).toBe("line 1");
  }, 30_000);

  it("tells the phone about an instruction that expired while no computer came, once, and makes room", async () => {
    await fill(1, 2);
    expect(await receipts()).toEqual([]);
    vi.setSystemTime(Date.now() + 10 * MINUTE + 1_000);
    await redis.del(`relay:sess:cmds:look:${auth.tenantId}:${one.sessionId}`);
    expect(await receipts()).toEqual([]); // a computer may just have been handed it
    vi.setSystemTime(Date.now() + MINUTE);
    await redis.del(`relay:sess:cmds:look:${auth.tenantId}:${one.sessionId}`);
    const told = [["cmd_00000001", "refused_expired"], ["cmd_00000002", "refused_expired"]];
    expect(await receipts()).toEqual(told);
    expect(await waiting()).toEqual([]);
    await redis.del(`relay:sess:cmds:look:${auth.tenantId}:${one.sessionId}`);
    expect(await receipts()).toEqual(told);
    expect(handed(await call("get", "commands", {}))).toEqual([]);
  }, 30_000);

  it("says nothing about an instruction the computer had, to a phone that does not ask, or with the switch off", async () => {
    await fill(1, 1);
    (await call("get", "commands", {})).close();
    await vi.waitFor(async () => expect(await mark()).toBe(1));
    await fill(2, 2);
    vi.setSystemTime(Date.now() + 20 * MINUTE);
    await call("get", "events/poll", {});
    expect(await waiting()).toEqual(["line 1", "line 2"]);
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "false");
    expect(await receipts()).toEqual([]);
    expect(await waiting()).toEqual(["line 1", "line 2"]);
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
    expect(await receipts()).toEqual([["cmd_00000002", "refused_expired"]]);
    expect(await waiting()).toEqual(["line 1"]);
  }, 30_000);

  it("expired instructions make room in a full queue, each with its answer", async () => {
    await fill(1, FULL);
    vi.setSystemTime(Date.now() + 12 * MINUTE);
    expect((await send(steer(251))).body).toMatchObject({ success: true });
    expect(await waiting()).toEqual(["line 251"]);
    expect(await receipts()).toHaveLength(FULL);
  }, 30_000);

  it("a queue from before the mark works as it did", async () => {
    await fill(1, FULL);
    await redis.del(`relay:sess:cmds:taken:${auth.tenantId}:${one.sessionId}`);
    expect((await send(steer(251))).body).toMatchObject({ success: true });
    expect((await waiting())[0]).toBe("line 2");
  }, 30_000);
});
