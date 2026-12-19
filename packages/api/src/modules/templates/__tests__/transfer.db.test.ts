import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("transfers current and legacy definitions across tenants without bindings or execution", async () => {
  const key = randomUUID();
  const slug = randomUUID();
  const db = makeClient();
  const tenants: string[] = [];
  const http = globalThis.fetch;
  const outbound = vi.fn(async () => { throw new Error("Unexpected outbound request"); });
  vi.stubGlobal("fetch", outbound);
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  const { templatesRouter } = await import("../templates.router");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const { prisma } = await import("../../../lib/db");
  const app = express();
  app.use(express.json(), templatesRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/";
    async function actor(label: string) {
      const seed = await seedTenant(db, label);
      const { tenantId } = seed;
      tenants.push(tenantId);
      const userId = randomUUID();
      const email = userId + "@example.invalid";
      await db.user.create({ data: { id: userId, tenantId, email, role: "ADMIN", emailVerifiedAt: new Date() } });
      await db.companyMember.create({ data: { tenantId, userId, companyId: seed.companyId, role: "MEMBER" } });
      const token = jwt.sign({ tenantId, userId, role: "ADMIN" }, key);
      return { ...seed, email, request: (path: string, body?: unknown) => http(base + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      }) };
    }
    const src = await actor("source");
    const dst = await actor("recipient");
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", dst.email);
    const prose = "The orchid shipment arrives next Thursday";
    const config = { settings: [{ endpoint: "opaque-local-value" }] };
    const companyId = src.companyId;
    await db.company.update({ where: { id: companyId }, data: {
      name: "Editorial", description: prose, config, primitives: ["CONTENT"],
    } });
    const manager = await db.agent.create({ data: {
      companyId, name: "Editor", role: "lead", systemPrompt: prose, tools: ["mcp_orchid_submit"],
    } });
    await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: prose } });
    const schedule = "0 9 * * 1-5";
    const step = { name: "Draft", order: 1, agentRole: "writer", config: { needsApproval: true, risk: "high" } };
    const steps = [{ ...step, config: { ...step.config, ...config } }];
    await db.pipeline.update({ where: { id: src.pipelineId }, data: {
      name: "Morning", pipelineType: "HIERARCHICAL", managerAgentId: manager.id,
      description: prose, enabled: true, trigger: "SCHEDULED", schedule, config, steps,
    } });
    const publish = { sourceCompanyId: companyId, name: "Starter", vendor: "Studio", description: "Demo", visibility: "PUBLIC", slug };
    expect((await dst.request("publish", publish)).status).toBe(404);
    expect((await src.request("publish", publish)).status).toBe(200);
    const stored = await db.companyTemplate.findUniqueOrThrow({ where: { slug } });
    function clean(data: unknown) {
      const json = JSON.stringify(data);
      for (const value of [prose, "opaque-local-value", "mcp_orchid", manager.id, companyId]) expect(json).not.toContain(value);
    }
    clean(stored.snapshot);
    const review = await dst.request(slug + "/review");
    expect(review.status).toBe(200);
    clean(await review.json());
    expect((await dst.request(slug + "/approve", { id: stored.id, updatedAt: stored.updatedAt })).status).toBe(200);
    async function install() {
      const detail = await http(base + slug);
      expect(detail.status).toBe(200);
      clean(await detail.json());
      const response = await dst.request(slug + "/install", {});
      expect(response.status).toBe(201);
      const receipt = await response.json() as { companyId: string; setupRequired: unknown };
      expect(receipt.setupRequired).toEqual({ prompts: true, reviewBindings: true });
      const copy = await db.company.findUniqueOrThrow({ where: { id: receipt.companyId },
        include: { agents: { include: { mcpBindings: true } }, pipelines: { include: { runs: true } }, memoryItems: true, integrations: true } });
      clean(copy);
      expect(copy).toMatchObject({ tenantId: dst.tenantId, status: "DRAFT", name: "Editorial", description: null,
        primitives: ["CONTENT"], config: {}, memoryItems: [], integrations: [] });
      expect(copy.agents.map(a => a.role).sort()).toEqual(["lead", "writer"]);
      for (const agent of copy.agents) expect(agent).toMatchObject({ systemPrompt: "[redacted]", tools: [], mcpBindings: [] });
      expect(copy.pipelines).toHaveLength(1);
      expect(copy.pipelines[0]).toMatchObject({ managerAgentId: copy.agents.find(a => a.role === "lead")!.id,
        pipelineType: "HIERARCHICAL", enabled: false, trigger: "SCHEDULED", schedule, steps: [step], config: {}, runs: [] });
    }
    await install();
    const legacy = JSON.parse(JSON.stringify(stored.snapshot));
    Object.assign(legacy, { description: prose, memorySeeds: [{ content: prose }], config });
    for (const a of legacy.agents) Object.assign(a, { systemPrompt: prose, tools: ["mcp_orchid_submit"], config });
    legacy.agents.find((a: { role: string }) => a.role === "lead").handle = manager.id;
    Object.assign(legacy.pipelines[0], { managerAgentHandle: manager.id, config, description: prose, steps });
    const replace = () => db.companyTemplate.update({ where: { slug }, data: { snapshot: legacy } });
    await replace();
    await install();
    for (const role of [prose, "token=opaque-local-value", "a\nb", "x@example.invalid"]) {
      legacy.agents[0].role = role;
      await replace();
      for (const response of [await http(base + slug), await dst.request(slug + "/install", {})]) {
        expect(response.status).toBe(400);
        clean(await response.text());
      }
    }
    expect(await db.templateInstall.count({ where: { templateId: stored.id } })).toBe(2);
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await db.companyTemplate.deleteMany({ where: { slug } });
    await dropTenants(db, tenants);
    await Promise.all([prisma.$disconnect(), db.$disconnect()]);
  }
}, 30000);
