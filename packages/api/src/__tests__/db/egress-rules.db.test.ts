/**
 * BRA-504 / ONY-09: the whole path with EGRESS_RULES_ENFORCE on. The owner's
 * route (Express, real sign-in check, Postgres) approves a destination, the real
 * callers reach it, the owner removes it and the next request is refused.
 * Only DNS and the https socket are replaced; no provider is contacted.
 * Runs as the schema owner and as the restricted runtime role.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
if (process.env.TEST_REDIS_URL) process.env.REDIS_URL = process.env.TEST_REDIS_URL;

const wire = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", async original => ({ ...await original<typeof import("node:dns/promises")>(), lookup: wire.lookup }));
vi.mock("node:https", async original => ({ ...await original<typeof import("node:https")>(), request: wire.request }));

const LLM = "https://llm.example.com/v1";
const answer = { choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("ONY-09: approved destinations, whole path", () => {
  let db: PrismaClient;
  let server: Server;
  let base: string;
  let ai: typeof import("../../services/ai-client");
  let mcp: typeof import("../../lib/mcp");
  let external: typeof import("../../modules/external/adapters/types");
  let context: typeof import("../../lib/tenant-context");
  let stop: () => Promise<void>;
  const tenants: string[] = [];
  let sent: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    const { egressRulesRouter } = await import("../../modules/settings/egress-rules-router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    ai = await import("../../services/ai-client");
    mcp = await import("../../lib/mcp");
    external = await import("../../modules/external/adapters/types");
    context = await import("../../lib/tenant-context");
    const app = express();
    app.use("/egress-rules", express.json(), egressRulesRouter, errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/egress-rules`;
    stop = async () => { redis.disconnect(); await prisma.$disconnect(); };
  });
  afterAll(async () => {
    await new Promise<void>(done => { server.close(() => done()); });
    await dropTenants(db, tenants);
    await stop();
    await db.$disconnect();
  });
  beforeEach(() => {
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    vi.stubEnv("EGRESS_RULES_APPROVAL", "true");
    sent = [];
    wire.lookup.mockReset().mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    wire.request.mockReset().mockImplementation((options, callback) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
      req.destroy = () => undefined;
      req.end = () => {
        sent.push(`${options.method} ${options.headers?.host ?? options.servername ?? options.hostname}${options.path}`);
        const message = new EventEmitter() as EventEmitter & Record<string, unknown>;
        Object.assign(message, { rawHeaders: ["content-type", "application/json"], statusCode: 200, statusMessage: "OK", destroy: () => undefined });
        callback(message);
        const body = String(options.path).startsWith("/mcp") ? { jsonrpc: "2.0", id: "1", result: { tools: [] } } : answer;
        queueMicrotask(() => { message.emit("data", Buffer.from(JSON.stringify(body))); message.emit("end"); });
      };
      return req;
    });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  type Role = "OWNER" | "ADMIN" | "MEMBER";
  async function workspace(label: string) {
    const { tenantId, companyId } = await seedTenant(db, label);
    tenants.push(tenantId);
    const ids: Record<Role, string> = { OWNER: randomUUID(), ADMIN: randomUUID(), MEMBER: randomUUID() };
    await db.user.createMany({ data: (Object.keys(ids) as Role[]).map(role => ({ id: ids[role], tenantId, email: `${ids[role]}@example.invalid`, role })) });
    const call = async (role: Role, method = "GET", path = "", body?: unknown) => {
      const pass = jwt.sign({ userId: ids[role], tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "10m" });
      const res = await fetch(`${base}${path}`, {
        method, headers: { Authorization: `Bearer ${pass}`, "Content-Type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, body: res.status === 204 ? null : await res.json() };
    };
    const chat = () => context.runWithTenant(tenantId, () => ai.chatCompletion(
      { provider: "CUSTOM", model: "m", apiKey: randomUUID(), baseUrl: LLM }, "s", [{ role: "user", content: "hi" }], 16, { tenantId }));
    return { tenantId, companyId, ids, call, chat };
  }

  it("approve, use, remove: each step counts for the next request, and only for that tenant", async () => {
    const mine = await workspace("egress-a");
    const other = await workspace("egress-b");
    await db.userAIConfig.create({ data: { tenantId: mine.tenantId, provider: "CUSTOM", model: "m", baseUrl: LLM, encryptedApiKey: "x" } });

    await expect(mine.chat()).rejects.toThrow();
    expect(sent).toEqual([]);
    const before = await mine.call("OWNER");
    expect(before.body).toMatchObject({ enforced: true, canApprove: true, rules: [], pending: [{ purpose: "llm", source: "CUSTOM", url: LLM, approvable: true }] });

    const made = await mine.call("OWNER", "POST", "", { purpose: "llm", url: `${LLM}/` });
    expect(made).toMatchObject({ status: 201, body: { rule: { origin: "https://llm.example.com", pathPrefix: "/v1", methods: ["GET", "POST"] } } });
    expect((await mine.chat()).text ?? "hello").toContain("hello");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("/v1/chat/completions");
    expect((await mine.call("OWNER")).body.pending).toEqual([]);

    // Neither another tenant nor another purpose uses it.
    await expect(other.chat()).rejects.toThrow();
    await expect(context.runWithTenant(mine.tenantId, () => external.externalFetch(new URL(`${LLM}/x`)))).rejects.toThrow("denied by egress rules");
    expect((await other.call("OWNER")).body.rules).toEqual([]);
    expect((await other.call("OWNER", "DELETE", `/${made.body.rule.id}`)).status).toBe(404);
    expect(sent).toHaveLength(1);

    expect((await mine.call("ADMIN", "DELETE", `/${made.body.rule.id}`)).status).toBe(204);
    await expect(mine.chat()).rejects.toThrow();
    expect(sent).toHaveLength(1);
    expect((await mine.call("OWNER", "DELETE", `/${made.body.rule.id}`)).status).toBe(404);

    const trail = await db.activityLog.findMany({ where: { tenantId: mine.tenantId, resource: "egress_rule" }, orderBy: { createdAt: "asc" } });
    expect(trail.map(r => [r.action, r.actor, r.resourceId])).toEqual([
      ["egress.rule_approved", mine.ids.OWNER, made.body.rule.id], ["egress.rule_revoked", mine.ids.ADMIN, made.body.rule.id],
    ]);
    expect(trail[0]!.details).toMatchObject({ purpose: "llm", origin: "https://llm.example.com", pathPrefix: "/v1" });
    // Approved again: a new row, usable at once.
    expect((await mine.call("OWNER", "POST", "", { purpose: "llm", url: LLM })).status).toBe(201);
    await mine.chat();
    expect(sent).toHaveLength(2);
  });

  it("connector discovery and external automation use their own approvals", async () => {
    const { tenantId, call } = await workspace("egress-c");
    const list = () => context.runWithTenant(tenantId, () => mcp.listTools("https://mcp.example.com/mcp", "NONE", undefined));
    await expect(list()).rejects.toThrow("denied by egress rules");
    await call("OWNER", "POST", "", { purpose: "connector", url: "https://mcp.example.com/mcp", methods: ["POST"] });
    await expect(list()).resolves.toEqual([]);
    const flows = () => context.runWithTenant(tenantId, () => external.externalFetch(new URL("https://n8n.example.com/api/v1/workflows")));
    await expect(flows()).rejects.toThrow("denied by egress rules");
    await call("OWNER", "POST", "", { purpose: "external", url: "https://n8n.example.com/" });
    expect((await flows()).status).toBe(200);
    // Approved, but it now resolves to a private address.
    wire.lookup.mockResolvedValue([{ address: "10.1.2.3", family: 4 }]);
    await expect(flows()).rejects.toThrow();
    expect(sent).toHaveLength(2);
  });

  it("only the current owner approves; members see nothing; off means not found", async () => {
    const { tenantId, ids, call } = await workspace("egress-d");
    const body = { purpose: "llm", url: LLM };
    expect((await call("ADMIN", "POST", "", body)).status).toBe(403);
    expect((await call("MEMBER", "POST", "", body)).status).toBe(403);
    expect((await call("MEMBER")).status).toBe(403);
    expect((await call("ADMIN")).body).toMatchObject({ canApprove: false });
    // The session still says OWNER, the database does not.
    await db.user.update({ where: { id: ids.OWNER, tenantId }, data: { role: "ADMIN" } });
    expect((await call("OWNER", "POST", "", body)).status).toBe(403);
    await db.user.update({ where: { id: ids.OWNER, tenantId }, data: { role: "OWNER" } });
    vi.stubEnv("EGRESS_RULES_ENFORCE", "false");
    expect((await call("OWNER", "POST", "", body)).status).toBe(201);
    vi.stubEnv("EGRESS_RULES_APPROVAL", "false");
    for (const [method, path] of [["GET", ""], ["POST", ""], ["DELETE", "/x"]] as const) {
      expect((await call("OWNER", method, path, method === "POST" ? body : undefined)).status).toBe(404);
    }
    vi.stubEnv("EGRESS_RULES_ENFORCE", "true");
    expect((await call("OWNER")).status).toBe(200);
    expect(await db.tenantEgressRule.count({ where: { tenantId } })).toBe(1);
  });

  it("refuses what an approval can never open, a duplicate and unknown fields", async () => {
    const { tenantId, call } = await workspace("egress-e");
    for (const url of ["http://llm.example.com/", "https://llm.example.com:8443/", "https://u:p@llm.example.com/", "https://10.0.0.1/", "https://[::1]/",
      "https://localhost/", "https://llm.example.com/?k=1", "https://llm.example.com/#a", "https://llm.example.com/a/../b", "https://llm.example.com/%2e%2e/b",
      "https://llm.example.com/a%2Fb", "https://llm.example.com\\b", "ftp://llm.example.com/", "llm.example.com", `https://llm.example.com/${"a".repeat(600)}`]) {
      expect(await call("OWNER", "POST", "", { purpose: "llm", url }), url).toMatchObject({ status: 400, body: { code: "EGRESS_DESTINATION_INVALID" } });
    }
    expect((await call("OWNER", "POST", "", { purpose: "billing", url: LLM })).status).toBe(400);
    expect((await call("OWNER", "POST", "", { purpose: "llm", url: LLM, methods: ["DELETE"] })).status).toBe(400);
    expect((await call("OWNER", "POST", "", { purpose: "llm", url: LLM, tenantId: "x" })).status).toBe(400);
    expect(await db.tenantEgressRule.count({ where: { tenantId } })).toBe(0);
    expect((await call("OWNER", "POST", "", { purpose: "llm", url: "  HTTPS://LLM.example.com:443/v1 " })).status).toBe(201);
    expect(await call("OWNER", "POST", "", { purpose: "llm", url: LLM })).toMatchObject({ status: 409, body: { code: "EGRESS_RULE_EXISTS" } });
    expect(await db.activityLog.count({ where: { tenantId, resource: "egress_rule" } })).toBe(1);
  });

  it("lists every kind of configured destination without credentials, and holds the limit", async () => {
    const { tenantId, companyId, ids, call } = await workspace("egress-f");
    await db.oidcConnection.create({ data: {
      tenantId, issuer: "https://login.example.com/", clientId: "c", encryptedSecret: "x", redirectUri: "https://app.example.com/cb",
      tokenEndpoint: "https://login.example.com/oauth", jwksUri: "https://keys.example.com/jwks?v=2",
    } });
    await db.integration.create({ data: { companyId, provider: "HUBSPOT", credentials: "x" } });
    await db.userAIConfig.createMany({ data: [
      { tenantId, provider: "CUSTOM", model: "m", baseUrl: "http://user:pw@10.0.0.9:8000/v1?k=v", encryptedApiKey: "x" },
      { tenantId, provider: "OLLAMA", model: "m", baseUrl: "http://localhost:11434", encryptedApiKey: "x" },
      { tenantId, provider: "OPENAI", model: "m", baseUrl: "https://api.openai.com/v1", encryptedApiKey: "x" },
    ] });
    const { pending } = (await call("ADMIN")).body as { pending: Array<{ purpose: string; url: string; approvable: boolean }> };
    expect(pending.map(p => `${p.purpose} ${p.url} ${p.approvable}`).sort()).toEqual([
      "integration https://api.hubapi.com/ true",
      "llm http://10.0.0.9:8000/v1 false",
      "sso https://keys.example.com/jwks true",
      "sso https://login.example.com/.well-known/openid-configuration true",
      "sso https://login.example.com/oauth true",
    ]);
    // Approving the listed address clears it, although the stored one carries a query.
    expect((await call("OWNER", "POST", "", { purpose: "sso", url: "https://keys.example.com/jwks", methods: ["GET"] })).status).toBe(201);
    expect(JSON.stringify((await call("ADMIN")).body.pending)).not.toContain("keys.example.com");
    await db.tenantEgressRule.createMany({ data: Array.from({ length: 200 }, (_, i) => ({
      tenantId, purpose: "llm", origin: `https://h${i}.example.com`, pathPrefix: "/", methods: ["POST"], approvedBy: ids.OWNER,
    })) });
    expect(await call("OWNER", "POST", "", { purpose: "llm", url: LLM })).toMatchObject({ status: 409, body: { code: "EGRESS_RULE_LIMIT" } });
  });
});
