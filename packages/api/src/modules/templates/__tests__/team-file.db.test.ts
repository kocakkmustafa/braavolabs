import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("transfers a team file across tenants without bindings or execution", async () => {
  const key = randomUUID();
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
    const exportPath = "file/export";
    const importPath = "file/import";
    const source = { sourceCompanyId: companyId };
    expect((await dst.request(exportPath, source)).status).toBe(404);
    const response = await src.request(exportPath, source);
    expect(response.status).toBe(200);
    const { file } = await response.json();
    for (const privateText of [companyId, manager.id, prose, "opaque-local-value", "mcp_orchid_submit"])
      expect(file).not.toContain(privateText);
    const count = () => db.company.count({ where: { tenantId: dst.tenantId } });
    const before = await count();
    for (const bad of [{ file }, { file: file.slice(1), confirm: true },
      { file: file.replace(schedule, "invalid"), confirm: true }]) {
      expect((await dst.request(importPath, bad)).status).toBe(400);
    }
    expect(await count()).toBe(before);
    const result = await dst.request(importPath, { file, confirm: true });
    expect(result.status).toBe(201);
    const draft = await result.json();
    const where = { companyId: draft.companyId };
    const agents = await db.agent.findMany({ where });
    expect(agents).toHaveLength(2);
    expect(agents.every(a => a.systemPrompt === "[redacted]" && JSON.stringify(a.tools) === "[]")).toBe(true);
    const lead = agents.find(a => a.role === "lead")!;
    expect(lead.id).not.toBe(manager.id);
    expect(await db.pipeline.findMany({ where })).toMatchObject([{
      schedule, enabled: false, trigger: "SCHEDULED", managerAgentId: lead.id,
      pipelineType: "HIERARCHICAL", steps: [step],
    }]);
    expect(await db.company.findUnique({ where: { id: draft.companyId } })).toMatchObject({
      status: "DRAFT", tenantId: dst.tenantId, name: "Editorial",
    });
    await db.schedulePolicy.create({ data: {
      tenantId: src.tenantId, companyId, pipelineId: src.pipelineId, threshold: 3n,
    } });
    expect((await src.request(exportPath, source)).status).toBe(409);
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await dropTenants(db, tenants);
    await Promise.all([prisma.$disconnect(), db.$disconnect()]);
  }
}, 30000);
