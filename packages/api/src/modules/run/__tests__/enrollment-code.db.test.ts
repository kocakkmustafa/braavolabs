import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

const sendEmail = vi.hoisted(() => vi.fn());
vi.hoisted(() => { if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL; });
vi.mock("../../../integrations/email", () => ({ sendEmail }));
vi.mock("../../../middleware/rateLimit", async (original) => ({
  ...await original<typeof import("../../../middleware/rateLimit")>(),
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));
bindEnvToTestDb();

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("EK1-06 code at enrollment (Postgres and Redis)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  let tenantId = "";

  async function person(role: "OWNER" | "ADMIN" | "MEMBER" = "OWNER", verified = true) {
    const id = randomUUID();
    const email = id + "@example.invalid";
    await db.user.create({ data: { id, tenantId, role, email, emailVerifiedAt: verified ? new Date() : null } });
    return { id, email, bearer: jwt.sign({ userId: id, tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" }) };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  /** The same person, signed in once more. */
  const signIn = (p: Person): Person =>
    ({ ...p, bearer: jwt.sign({ userId: p.id, tenantId, role: "OWNER", pushSessionId: randomUUID() }, process.env.JWT_SECRET!, { expiresIn: "10m" }) });
  async function computer(p: Person) {
    const { computerIdFor, statement } = await import("../executor-contract");
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex");
    const actor = { tenantId, userId: p.id };
    const computerId = computerIdFor(actor, publicKey);
    const keyId = randomUUID();
    return { computerId, publicKey, enroll: async (code?: string) => {
      const body = { computerId, keyId, publicKey, issuedAtMs: Date.now(), app: "cli" as const };
      const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, k.privateKey,
        new TextEncoder().encode(statement.enroll(actor, body)))).toString("base64url");
      return call(p, "/enroll", { ...body, signature, ...(code === undefined ? {} : { code }) });
    }, ask: (headers?: Record<string, string>) => call(p, "/enroll/code", { computerId, publicKey }, headers) };
  }
  async function call(p: Person, path: string, body: object, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, { method: "POST", body: JSON.stringify(body),
      headers: { authorization: `Bearer ${p.bearer}`, "content-type": "application/json", ...headers } });
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) as Record<string, any> : {} };
  }
  async function asks(c: { ask: () => Promise<{ status: number }> }, times: number) {
    const answers: number[] = [];
    for (let i = 0; i < times; i++) answers.push((await c.ask()).status);
    return answers;
  }
  /** So many minutes go by for the mails already counted. */
  async function pass(minutes: number) {
    const { redis } = await import("../../../lib/redis");
    for (const key of await redis.keys("executor:enroll-code-mails:*")) {
      for (const entry of await redis.zrange(key, 0, -1)) await redis.zincrby(key, -minutes * 60_000, entry);
    }
  }
  const mailed = () => />([0-9]{8})<\/p>/.exec(sendEmail.mock.calls.at(-1)![0].body)![1];
  const wrong = (code: string) => String((Number(code) + 1) % 100_000_000).padStart(8, "0");

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    ({ tenantId } = await seedTenant(db, "ek106-code"));
    const { executorRouter } = await import("../executor.router");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use(express.json());
    web.use(executorRouter());
    web.use(errorHandler);
    await new Promise<void>(done => { server = web.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  beforeEach(() => {
    sendEmail.mockReset().mockResolvedValue({ messageId: "test" });
    for (const on of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "ENROLLMENT_CODE"]) vi.stubEnv(on, "true");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, [tenantId]);
    await db.$disconnect();
    const { redis } = await import("../../../lib/redis");
    redis.disconnect();
  });

  it("enrolls as before while it is off, and offers no code", async () => {
    vi.stubEnv("ENROLLMENT_CODE", "");
    const c = await computer(await person());
    expect((await c.ask()).status).toBe(404);
    expect((await c.enroll()).status).toBe(201);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("enrolls only with the code from the person's own mail, once", async () => {
    const p = await person();
    const c = await computer(p);
    expect(await c.enroll()).toMatchObject({ status: 409, body: { error: "code_required" } });
    expect(await c.enroll("12345678")).toMatchObject({ status: 409, body: { error: "code_invalid" } });
    expect(await c.ask({ "accept-language": "tr" })).toEqual({ status: 202, body: { expiresInSeconds: 600 } });
    const mail = sendEmail.mock.calls[0][0];
    expect(mail).toMatchObject({ to: p.email, tracking: false });
    expect(mail.subject).not.toContain(mailed());
    expect(mail.body).toContain(c.computerId.slice(-12));
    expect(await c.enroll(wrong(mailed()))).toMatchObject({ status: 409, body: { error: "code_invalid" } });
    expect(await db.executorCredential.count({ where: { tenantId, userId: p.id } })).toBe(0);
    expect((await c.enroll(mailed())).status).toBe(201);
    expect((await c.enroll(mailed())).body.error).toBe("code_invalid");
    expect(await db.executorCredential.count({ where: { tenantId, userId: p.id, revokedAt: null } })).toBe(1);
  });

  it("binds the code to one key and one person, and a new code ends the old one", async () => {
    const p = await person();
    const [a, b, foreign] = [await computer(p), await computer(p), await computer(await person())];
    await a.ask();
    const first = mailed();
    expect((await b.enroll(first)).body.error).toBe("code_invalid");
    expect((await foreign.enroll(first)).body.error).toBe("code_invalid");
    await a.ask();
    if (mailed() !== first) expect((await a.enroll(first)).body.error).toBe("code_invalid");
    expect((await a.enroll(mailed())).status).toBe(201);
    // Somebody else's computer id and key are no address to send to.
    expect((await call(p, "/enroll/code", { computerId: foreign.computerId, publicKey: foreign.publicKey })).status).toBe(409);
  });

  it("ends a code after five tries, also when they come at the same time", async () => {
    const c = await computer(await person());
    await c.ask();
    const code = mailed();
    const guesses = await Promise.all(Array.from({ length: 5 }, () => c.enroll(wrong(code))));
    expect(guesses.every(g => g.body.error === "code_invalid")).toBe(true);
    expect((await c.enroll(code)).body.error).toBe("code_invalid");
    await c.ask();
    const both = await Promise.all([c.enroll(mailed()), c.enroll(mailed())]);
    expect(both.map(r => r.status).sort()).toEqual([201, 409]);
  });

  it("sends five in any 60 minutes, and asking again does not make the wait longer", async () => {
    const c = await computer(await person());
    expect(await asks(c, 2)).toEqual([202, 202]);
    await pass(30);
    expect(await asks(c, 6)).toEqual([202, 202, 202, 429, 429, 429]);
    await pass(29);
    expect(await asks(c, 1)).toEqual([429]);
    await pass(1);
    expect(await asks(c, 3)).toEqual([202, 202, 429]);
    await pass(30);
    expect(await asks(c, 4)).toEqual([202, 202, 202, 429]);
    expect(sendEmail).toHaveBeenCalledTimes(10);
    expect((await (await computer(await person())).ask()).status).toBe(202);
  });

  it("counts a mail that may have arrived without an answer", async () => {
    const c = await computer(await person());
    sendEmail.mockRejectedValue(Object.assign(new Error("no answer"), { name: "TimeoutError" }));
    for (let i = 0; i < 5; i++) expect((await c.ask()).status).toBeGreaterThanOrEqual(500);
    expect((await c.ask()).status).toBe(429);
    expect(sendEmail).toHaveBeenCalledTimes(5);
  });

  it("does not count a mail that could not be sent", async () => {
    const c = await computer(await person());
    sendEmail.mockRejectedValue(new TypeError("mail down", { cause: { code: "ECONNREFUSED" } }));
    for (let i = 0; i < 16; i++) expect((await c.ask()).status).toBeGreaterThanOrEqual(500);
    sendEmail.mockResolvedValue({ messageId: "test" });
    for (let i = 0; i < 5; i++) expect((await c.ask()).status).toBe(202);
    expect((await c.ask()).status).toBe(429);
  });

  it("counts per key, so another key does not use up the real computer's codes, and per person", async () => {
    const p = await person();
    const [other, real, third] = [await computer(p), await computer(signIn(p)), await computer(signIn(p))];
    for (let i = 0; i < 12; i++) await other.ask();
    expect(sendEmail).toHaveBeenCalledTimes(5);
    for (const c of [real, third]) for (let i = 0; i < 5; i++) expect((await c.ask()).status).toBe(202);
    expect((await (await computer(signIn(p))).ask()).status).toBe(429);
    expect(sendEmail).toHaveBeenCalledTimes(15);
  });

  it("counts one key over all logins", async () => {
    const p = await person();
    const c = await computer(p);
    const { computerId, publicKey } = c;
    const elsewhere = signIn(p);
    expect(await asks(c, 3)).toEqual([202, 202, 202]);
    expect(await asks({ ask: () => call(elsewhere, "/enroll/code", { computerId, publicKey }) }, 3)).toEqual([202, 202, 429]);
    expect(await asks(await computer(elsewhere), 4)).toEqual([202, 202, 202, 429]);
  });

  it("counts per login, all without an id as one, also when they ask at the same time", async () => {
    const me = await person();
    const one = signIn(me);
    const at = async (p: Person, n: number) =>
      (await Promise.all(Array.from({ length: n }, async () => (await (await computer(p)).ask()).status))).sort();
    const five = [...Array(5).fill(202), ...Array(7).fill(429)];
    expect(await at(one, 12)).toEqual(five);
    expect(await at(me, 12)).toEqual(five);
    expect(await at({ ...me }, 3)).toEqual([429, 429, 429]);
    const real = await computer(signIn(me));
    expect(await asks(real, 6)).toEqual([202, 202, 202, 202, 202, 429]);
    expect((await real.enroll(mailed())).status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(15);
  });

  it("leaves a whole key's worth for another login, however one login asks", async () => {
    // One login: with its id, and without it once its push session has ended (the older token still carries the id).
    const plans: Array<Array<[wait: number, id: boolean, mails: number]>> = [
      [[0, true, 12], [0, false, 12]],
      // A little early, the rest late in that hour and again right after it.
      [[1, true, 1], [2, false, 1], [57, true, 4], [0, false, 4], [1, true, 5], [2, false, 5]],
      [[0, false, 1], [59, false, 5], [0, true, 5], [2, false, 5], [58, true, 5], [2, true, 5]],
    ];
    // And some without a plan: the same ones at every run.
    let seed = 7;
    const next = (below: number) => (seed = seed * 48271 % 2147483647) % below;
    for (let n = 0; n < 5; n++) plans.push(Array.from({ length: 8 }, () => [next(45), next(2) === 1, 1 + next(6)]));
    for (const [n, plan] of plans.entries()) {
      const me = await person();
      const [one, other] = [signIn(me), signIn(me)];
      // The person's hour has begun before, with another login that asked once and is not used up.
      expect(await asks(await computer(other), 1)).toEqual([202]);
      let since = 0;
      for (const [wait, id, mails] of plan) {
        await pass(wait);
        since += wait;
        for (let i = 0; i < mails; i++) await (await computer(id ? one : me)).ask();
      }
      const left = since >= 60 ? 5 : 4;
      expect([n, await asks(await computer(other), 6)]).toEqual([n, [...Array(left).fill(202), ...Array(6 - left).fill(429)]]);
    }
  });

  it("sends ten to one login and thirty to one person in any 24 hours, and leaves a third for another login", async () => {
    const me = await person();
    const [one, other] = [signIn(me), signIn(me)];
    const all = async (p: Person, hours: number) => {
      let sent = 0;
      for (let h = 0; h < hours; h++) {
        for (let i = 0; i < 6; i++) if ((await (await computer(p)).ask()).status === 202) sent++;
        await pass(61);
      }
      return sent;
    };
    // One login asks hour after hour, with its id and then without it.
    expect(await all(one, 5)).toBe(10);
    expect(await all(me, 5)).toBe(10);
    expect(await all(other, 3)).toBe(10);
    // The person's thirty are out, for a new login too, until the first ones are a day old.
    expect(await asks(await computer(signIn(me)), 1)).toEqual([429]);
    expect(await asks(await computer(await person()), 1)).toEqual([202]);
    await pass(24 * 60 - 13 * 61 - 1);
    expect(await asks(await computer(one), 1)).toEqual([429]);
    await pass(1);
    expect(await asks(await computer(one), 6)).toEqual([202, 202, 202, 202, 202, 429]);
    expect(sendEmail).toHaveBeenCalledTimes(36);
  });

  it("keeps the list for the whole day, not only for the hour", async () => {
    const { redis } = await import("../../../lib/redis");
    const before = new Set(await redis.keys("executor:enroll-code-mails:*"));
    await (await computer(await person())).ask();
    const [key] = (await redis.keys("executor:enroll-code-mails:*")).filter(k => !before.has(k));
    expect(await redis.pttl(key!)).toBeGreaterThan(23 * 3_600_000);
  });

  it("does not count what the person's limit refused against the key", async () => {
    const p = await person();
    for (let k = 0; k < 3; k++) {
      const other = await computer(signIn(p));
      for (let i = 0; i < 5; i++) expect((await other.ask()).status).toBe(202);
    }
    const real = await computer(signIn(p));
    expect(await asks(real, 6)).toEqual(Array(6).fill(429));
    await pass(60);
    expect(await asks(real, 6)).toEqual([202, 202, 202, 202, 202, 429]);
  });

  it("sends nothing to an unverified address or to somebody who may not enroll", async () => {
    for (const p of [await person("OWNER", false), await person("MEMBER")]) {
      expect((await (await computer(p)).ask()).status).toBe(409);
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it("fails closed without the store", async () => {
    const c = await computer(await person());
    await c.ask();
    const { redis } = await import("../../../lib/redis");
    const down = [vi.spyOn(redis, "incr"), vi.spyOn(redis, "eval")];
    for (const command of down) command.mockRejectedValue(new Error("down"));
    try {
      expect((await c.enroll(mailed())).body.error).toBe("code_invalid");
      expect((await c.ask()).status).toBeGreaterThanOrEqual(500);
      expect(sendEmail).toHaveBeenCalledTimes(1);
    } finally { for (const command of down) command.mockRestore(); }
  });
});
