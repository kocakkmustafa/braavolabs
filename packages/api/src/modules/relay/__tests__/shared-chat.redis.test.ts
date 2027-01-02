/** SOH-03: what the owner wrote into the chat of the own computer, read from another place (disposable Redis). */
import { randomUUID } from "node:crypto";
import type { Router } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { redis as Redis } from "../../../lib/redis";
import { registerSession, type SessionRecord } from "../relay.core";

vi.mock("../../../middleware/auth", () => ({ authMiddleware: () => undefined }));
vi.mock("../../../lib/account-closure", () => ({ isAccountClosed: async () => false }));

const url = process.env.REDIS_TEST_URL;

describe.skipIf(!url)("the chat of the own computer from two places", () => {
  const auth = { tenantId: randomUUID(), userId: randomUUID(), role: "member" };
  let redis: typeof Redis, router: Router, state: typeof import("../router").relayState, one: SessionRecord;

  beforeAll(async () => {
    vi.stubEnv("REDIS_URL", url);
    ({ redis } = await import("../../../lib/redis"));
    ({ relayRouter: router, relayState: state } = await import("../router"));
  });
  const register = async (reg: object = { surface: "cli", label: "Braavo chat · example-host" }) => {
    const made = registerSession(state, auth.tenantId, auth.userId, reg as never, { mintId: () => randomUUID() });
    if (!made.ok) throw new Error("not registered");
    await (await import("../registry-store")).createRedisRegistryStore(redis).save(made.record, "create");
    return made.record;
  };
  beforeEach(async () => {
    vi.stubEnv("SHARED_CHATS", "true");
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "true");
    one = await register();
  });
  afterAll(async () => {
    const keys = await redis.keys(`relay:*${auth.tenantId}*`);
    if (keys.length) await redis.del(...keys);
    redis.disconnect();
    vi.unstubAllEnvs();
  });

  const call = async (method: "get" | "post", path: string, extra: object = {}) => {
    const layer = router.stack.find(l => l.route?.path === `/sessions/:id/${path}` && (l.route as any).methods[method])!;
    const answer: { status: number; body?: any; error?: any } = { status: 200 };
    const res: any = { set() {}, status(code: number) { answer.status = code; return this; }, json(body: unknown) { answer.body = body; return this; } };
    await layer.route!.stack.at(-1)!.handle({ params: { id: one.sessionId }, query: {}, headers: {}, body: {}, auth, ...extra } as any, res, (err: unknown) => { answer.error = err; });
    return answer;
  };
  const send = (body: object) => call("post", "commands", { body });
  const read = (extra: object = {}) => call("get", "messages", extra);
  const words = async () => (await read()).body.messages.map((m: any) => m.text);

  it("shows what both places wrote, in the order the computer gets it, and nothing but messages", async () => {
    await send({ type: "steer", message: "from the phone", commandId: "phone-0001" });
    await send({ type: "steer", message: "from the web", commandId: "web-000001" });
    await send({ type: "approve", actionId: "some-action" });
    await send({ type: "kill", commandId: "stop-00001" });
    const { body } = await read();
    expect(body.canWrite).toBe(true);
    expect(body.messages).toEqual([
      { seq: 1, at: expect.any(String), text: "from the phone", commandId: "phone-0001" },
      { seq: 2, at: expect.any(String), text: "from the web", commandId: "web-000001" },
    ]);
  });

  it("holds a message once when it is sent again, and every message when two write at once", async () => {
    const again = { type: "steer", message: "only once", commandId: "web-000002" };
    expect((await send(again)).body).toMatchObject({ duplicate: false });
    expect((await send(again)).body).toMatchObject({ duplicate: true });
    await Promise.all(Array.from({ length: 12 }, (_, n) => send({ type: "steer", message: `m${n}`, commandId: `${n % 2 ? "phone" : "web"}-at-once-${n}` })));
    const all = await words();
    expect(all).toHaveLength(13);
    expect(new Set(all).size).toBe(13);
  });

  it("hides what the relay hides for everybody", async () => {
    await send({ type: "steer", message: `look at ${"a1b2c3d4".repeat(5)} please`, commandId: "web-000003" });
    expect(await words()).toEqual(["look at «redacted» please"]);
  });

  it("only lets another place read while receipts are off", async () => {
    vi.stubEnv("RELAY_COMMAND_RECEIPTS", "false");
    await send({ type: "steer", message: "from an older phone" });
    expect((await read()).body).toMatchObject({ canWrite: false, messages: [{ text: "from an older phone" }] });
  });

  it("answers 404 while the switch is off, to anybody else, and for a session that is no readable chat", async () => {
    await send({ type: "steer", message: "private", commandId: "web-000004" });
    const no = { statusCode: 404 };
    for (const other of [{ ...auth, userId: randomUUID() }, { ...auth, tenantId: randomUUID() }]) expect((await read({ auth: other })).error).toMatchObject(no);
    expect((await read({ params: { id: "sess_unknown" } })).error).toMatchObject(no);
    for (const reg of [{ surface: "cli", label: "Braavo chat · example-host", cwd: "/work" }, { surface: "desktop", label: "Braavo chat · example-host" }, { surface: "cli", label: "my task" }]) {
      const other = await register(reg);
      expect((await read({ params: { id: other.sessionId } })).error).toMatchObject(no);
    }
    one.sealed = { hostKid: "k" };
    expect((await read()).error).toMatchObject(no);
    delete one.sealed;
    for (const off of ["false", "", "1", "TRUE"]) { vi.stubEnv("SHARED_CHATS", off); expect((await read()).error).toMatchObject(no); }
  });

  it("says that it could not read instead of showing an empty chat", async () => {
    const lrange = vi.spyOn(redis, "lrange").mockRejectedValueOnce(new Error("away"));
    expect((await read()).error).toMatchObject({ statusCode: 503 });
    lrange.mockRestore();
  });
});
