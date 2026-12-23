import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

// The replay record with the one Redis command it uses; the e-mail code tests use a real Redis.
const seen = vi.hoisted(() => new Set<string>());
vi.mock("../../../lib/redis", () => ({ redis: {
  set: async (key: string) => seen.has(key) ? null : (seen.add(key), "OK"),
} }));
bindEnvToTestDb();

describe.skipIf(!hasTestDb)("EK1-06 calling app on routes that start a model or a run (Postgres)", () => {
  let db: PrismaClient;
  let server: Server;
  let base = "";
  let tenantId = "";
  const served = vi.fn();
  type Person = { id: string; bearer: string };
  let owner: Person;
  let member: Person;
  let app: { computerId: string; keyId: string; sign(text: string): Promise<string> };

  async function person(role: "OWNER" | "MEMBER"): Promise<Person> {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, role, email: id + "@example.invalid", emailVerifiedAt: new Date() } });
    return { id, bearer: jwt.sign({ userId: id, tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" }) };
  }
  async function enrolled(p: Person) {
    const k = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]) as CryptoKeyPair;
    const computerId = randomUUID();
    const keyId = randomUUID();
    await db.executorCredential.create({ data: { computerId, tenantId, userId: p.id, keyId,
      publicKey: Buffer.from(await crypto.subtle.exportKey("raw", k.publicKey)).toString("hex") } });
    return { computerId, keyId, sign: async (text: string) => Buffer.from(await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" }, k.privateKey, new TextEncoder().encode(text))).toString("base64url") };
  }
  async function proof(p: Person, operation: string, body: unknown, by = app) {
    const { callerStatement, sha256 } = await import("../caller-identity");
    const { canonical } = await import("../../run/executor-contract");
    const claim = { kind: "executor" as const, credentialId: by.computerId, keyId: by.keyId, requestId: randomUUID(), issuedAtMs: Date.now() };
    const signature = await by.sign(callerStatement({ tenantId, userId: p.id }, operation, claim, sha256(canonical(body))));
    return ["1", claim.kind, claim.credentialId, claim.keyId, claim.requestId, claim.issuedAtMs, signature].join(".");
  }
  async function send(p: Person | null, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + "/api/v1" + path, { method, headers: { ...(p ? { authorization: `Bearer ${p.bearer}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) as Record<string, any> : {} };
  }

  beforeAll(async () => {
    db = makeClient();
    vi.stubEnv("JWT_SECRET", randomUUID() + randomUUID());
    vi.stubEnv("ALLOWED_ORIGINS", "https://web.example.invalid");
    for (const on of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(on, "true");
    ({ tenantId } = await seedTenant(db, "ek106-gate"));
    owner = await person("OWNER");
    member = await person("MEMBER");
    app = await enrolled(owner);
    const { generationCallerGate } = await import("../generation-caller");
    const { errorHandler } = await import("../../../middleware/error");
    const web = express();
    web.use(express.json());
    const api = express.Router();
    api.use(generationCallerGate());
    // Mounted at a prefix, as in index.ts: this is what swallows a doubled slash.
    const pipelines = express.Router();
    pipelines.post("/:id/run", (req, res) => { served(req.method, req.url, req.body); res.json({ served: true }); });
    api.use("/pipelines", pipelines);
    api.use((req, res) => { served(req.method, req.url, req.body); res.json({ served: true }); });
    web.use("/api/v1", api);
    web.use(errorHandler);
    await new Promise<void>(done => { server = web.listen(0, "127.0.0.1", () => done()); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 60_000);
  beforeEach(() => { served.mockClear(); vi.stubEnv("GENERATION_CALLER_IDENTITY", "true"); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    server?.closeAllConnections();
    if (server) await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, [tenantId]);
    await db.$disconnect();
  });
  const id = randomUUID();
  const run = `/pipelines/${id}/run`;

  it("changes nothing while it is off, not even for a broken header or without a login", async () => {
    for (const off of ["", "false", "1", "TRUE"]) {
      vi.stubEnv("GENERATION_CALLER_IDENTITY", off);
      expect((await send(owner, "POST", run, {})).status).toBe(200);
      expect((await send(null, "POST", run, {}, { "x-braavo-caller": "nonsense" })).status).toBe(200);
    }
    expect(served).toHaveBeenCalledTimes(8);
  });

  it("asks an owner's app for its proof on every listed route, and leaves other routes alone", async () => {
    const { generationRoutes } = await import("../generation-caller");
    for (const [method, pattern] of generationRoutes) {
      const path = pattern.replace(/:\w+/g, id);
      const refused = await send(owner, method.toUpperCase(), path, {});
      expect([path, refused.status, refused.body.code]).toEqual([path, 403, "CALLER_IDENTITY_REQUIRED"]);
      expect((await send(owner, method.toUpperCase(), path, { a: 1 },
        { "x-braavo-caller": await proof(owner, `${method.toUpperCase()} ${path}`, { a: 1 }) })).status).toBe(200);
    }
    expect(served).toHaveBeenCalledTimes(generationRoutes.length);
    expect((await send(owner, "GET", `/runs/${id}`)).status).toBe(200);
    expect((await send(owner, "GET", "/pipelines")).status).toBe(200);
    expect((await send(null, "POST", run, {})).status).toBe(401);
  }, 60_000);

  it("knows other spellings of an address, and signs the address as it was sent", async () => {
    for (const path of [run + "/", run.replace("run", "RUN"), run.replace("pipelines", "Pipelines"), run + "?x=1", "/pipelines/%61b%2Fc/run"]) {
      expect((await send(owner, "POST", path, {})).status).toBe(403);
      expect((await send(owner, "POST", path, {}, { "x-braavo-caller": await proof(owner, "POST " + path, {}) })).status).toBe(200);
      expect((await send(owner, "POST", path, {}, { "x-braavo-caller": await proof(owner, "POST " + run, {}) })).status).toBe(403);
    }
  });

  it("lets no doubled slash past it, and leaves such an address alone while it is off", async () => {
    for (const path of [`/pipelines//${id}/run`, "/pipelines//", "/jobs//start", "/research//"]) {
      expect((await send(owner, "POST", path, {})).status).toBe(404);
    }
    expect((await send(owner, "POST", `//pipelines/${id}/run`, {})).status).not.toBe(200);
    expect(served).not.toHaveBeenCalled();
    vi.stubEnv("GENERATION_CALLER_IDENTITY", "");
    expect((await send(owner, "POST", `/pipelines//${id}/run`, {})).status).toBe(200);
  });

  it("tells an owner without a verified address what to do first", async () => {
    const p = await person("OWNER");
    await db.user.update({ where: { id: p.id }, data: { emailVerifiedAt: null } });
    expect(await send(p, "POST", run, {})).toMatchObject({ status: 403, body: { code: "EMAIL_VERIFICATION_REQUIRED" } });
  });

  it("refuses a proof beside a body that is not JSON", async () => {
    const res = await fetch(base + "/api/v1" + run, { method: "POST", body: "input=a", headers: { authorization: `Bearer ${owner.bearer}`,
      "content-type": "application/x-www-form-urlencoded", "x-braavo-caller": await proof(owner, "POST " + run, {}) } });
    expect(res.status).toBe(403);
  });

  it("takes a proof once, for this person, address, method and body only", async () => {
    const good = { "x-braavo-caller": await proof(owner, "POST " + run, { input: "a" }) };
    expect((await send(owner, "POST", run, { input: "b" }, good)).status).toBe(403);
    expect((await send(owner, "POST", `/pipelines/${randomUUID()}/run`, { input: "a" }, good)).status).toBe(403);
    const peer = await person("OWNER");
    expect((await send(peer, "POST", run, { input: "a" }, good)).status).toBe(403);
    expect((await send(owner, "POST", run, { input: "a" }, good)).status).toBe(200);
    expect((await send(owner, "POST", run, { input: "a" }, good)).status).toBe(403); // replay
    const patch = { "x-braavo-caller": await proof(owner, `POST /pipelines/${id}`, {}) };
    expect((await send(owner, "PATCH", `/pipelines/${id}`, {}, patch)).status).toBe(403);
    // A proof for pictures is no proof here.
    expect((await send(owner, "POST", run, {}, { "x-braavo-caller": await proof(owner, "media.generate", {}) })).status).toBe(403);
  });

  it("tells no body from an empty one", async () => {
    const path = `/runs/${id}/retry`;
    expect((await send(owner, "POST", path, undefined, { "x-braavo-caller": await proof(owner, "POST " + path, null) })).status).toBe(200);
    expect((await send(owner, "POST", path, undefined, { "x-braavo-caller": await proof(owner, "POST " + path, {}) })).status).toBe(403);
    expect((await send(owner, "POST", path, {}, { "x-braavo-caller": await proof(owner, "POST " + path, null) })).status).toBe(403);
  });

  it("keeps our website and people who cannot enroll an app, but no wrong proof from the website", async () => {
    const web = { origin: "https://web.example.invalid" };
    expect((await send(owner, "POST", run, {}, web)).status).toBe(200);
    expect((await send(owner, "POST", run, {}, { origin: "https://web.example.invalid.evil.example" })).status).toBe(403);
    expect((await send(owner, "POST", run, {}, { origin: "null" })).status).toBe(403);
    expect((await send(member, "POST", run, {})).status).toBe(200);
    expect((await send(owner, "POST", run, {}, { ...web, "x-braavo-caller": "nonsense" })).status).toBe(403);
    // Somebody who lost the role still has an app that sends its proof: no worse off than without it.
    expect((await send(member, "POST", run, {}, { "x-braavo-caller": "nonsense" })).status).toBe(200);
  });

  it("shuts a removed installation out at once and records the admitted ones without the input", async () => {
    const other = await enrolled(owner);
    const text = randomUUID();
    const ask = async () => (await send(owner, "POST", run, { text },
      { "x-braavo-caller": await proof(owner, "POST " + run, { text }, other) })).status;
    expect(await ask()).toBe(200);
    await db.executorCredential.updateMany({ where: { tenantId, computerId: other.computerId }, data: { revokedAt: new Date() } });
    expect(await ask()).toBe(403);
    const log = await db.activityLog.findMany({ where: { tenantId, action: "caller.verified", resourceId: "executor:" + other.computerId } });
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({ actor: owner.id, resource: "caller", details: { operation: "POST /pipelines/:id/run" } });
    expect(JSON.stringify(log)).not.toContain(text);
  });
});
