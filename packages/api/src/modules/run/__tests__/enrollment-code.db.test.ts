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

  it("sends five an hour, and asking again does not make the wait longer", async () => {
    const p = await person();
    const c = await computer(p);
    for (let i = 0; i < 5; i++) expect((await c.ask()).status).toBe(202);
    const { redis } = await import("../../../lib/redis");
    const counters = (await redis.keys("executor:enroll-code-sends:*"));
    for (const key of counters) await redis.expire(key, 100);
    expect((await c.ask()).status).toBe(429);
    expect((await c.ask()).status).toBe(429);
    for (const key of counters) expect(await redis.ttl(key)).toBeLessThanOrEqual(100);
    expect(sendEmail).toHaveBeenCalledTimes(5);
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

  it("counts per login, and one login leaves a whole key's worth for another, with its id and without", async () => {
    const me = await person();
    const one = signIn(me);
    const asked = async (p: Person) => {
      const answers: number[] = [];
      for (let k = 0; k < 3; k++) {
        const c = await computer(p);
        for (let i = 0; i < 4; i++) answers.push((await c.ask()).status);
      }
      return answers;
    };
    const five = [...Array(5).fill(202), ...Array(7).fill(429)];
    expect(await asked(one)).toEqual(five);
    // A login whose push session has ended goes on without its id after the next renewal; all of these count as one.
    expect(await asked(me)).toEqual(five);
    expect(await asked({ ...one, bearer: me.bearer })).toEqual(Array(12).fill(429));
    const real = await computer(signIn(me));
    for (let i = 0; i < 5; i++) expect((await real.ask()).status).toBe(202);
    expect((await real.ask()).status).toBe(429);
    expect((await real.enroll(mailed())).status).toBe(201);
    expect(sendEmail).toHaveBeenCalledTimes(15);
  });

  it("does not count what the person's limit refused against the key", async () => {
    const p = await person();
    for (let k = 0; k < 3; k++) {
      const other = await computer(signIn(p));
      for (let i = 0; i < 5; i++) expect((await other.ask()).status).toBe(202);
    }
    const { redis } = await import("../../../lib/redis");
    const before = new Set(await redis.keys("executor:enroll-code-sends:*"));
    const real = await computer(p);
    for (let i = 0; i < 6; i++) expect((await real.ask()).status).toBe(429);
    const own = (await redis.keys("executor:enroll-code-sends:*")).filter(key => !before.has(key));
    // Of the key and of its login.
    expect(await Promise.all(own.map(key => redis.get(key)))).toEqual(["0", "0"]);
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
    const down = vi.spyOn(redis, "incr").mockRejectedValue(new Error("down"));
    try {
      expect((await c.enroll(mailed())).body.error).toBe("code_invalid");
      expect((await c.ask()).status).toBeGreaterThanOrEqual(500);
      expect(sendEmail).toHaveBeenCalledTimes(1);
    } finally { down.mockRestore(); }
  });
});
