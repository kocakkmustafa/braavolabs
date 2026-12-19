import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../../pipeline/runner", () => ({ enqueueRun: enqueue, registerSchedule: enqueue, removeSchedule: vi.fn() }));
vi.mock("../../../lib/queue", () => ({ scheduleQueue: { upsertJobScheduler: enqueue } }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("exports inert files and reprojects untrusted definitions before preview and storage", async () => {
  const db = makeClient();
  const key = randomUUID();
  const tenants: string[] = [];
  const http = globalThis.fetch;
  const outbound = vi.fn(async () => { throw new Error("Unexpected outbound request"); });
  vi.stubGlobal("fetch", outbound);
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  const { exportRouter } = await import("../../export/router");
  const { automationImporterRouter } = await import("../../automation-importer/router");
  const { pipelineRouter } = await import("../../pipeline/router");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const { prisma } = await import("../../../lib/db");
  const app = express();
  app.use(express.json());
  app.use("/export", exportRouter);
  app.use("/automation-imports", automationImporterRouter);
  app.use("/pipelines", pipelineRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    async function actor(label: string) {
      const seed = await seedTenant(db, label);
      const { tenantId } = seed;
      tenants.push(tenantId);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", role: "ADMIN", emailVerifiedAt: new Date() } });
      await db.companyMember.create({ data: { tenantId, userId, companyId: seed.companyId, role: "MEMBER" } });
      const token = jwt.sign({ tenantId, userId, role: "ADMIN" }, key);
      return { ...seed, request: (path: string, body?: unknown) => http(base + path, {
        method: body ? "POST" : "GET", body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      }) };
    }
    const a = await actor("sender");
    const b = await actor("recipient");
    const marker = "hidden-" + randomUUID();
    const config = { setting: marker };
    await db.company.update({ where: { id: a.companyId }, data: { name: marker, description: marker, config } });
    await db.agent.create({ data: {
      companyId: a.companyId, name: marker, role: "content_writer", tools: ["create_draft", "mcp_personal_send"], systemPrompt: marker,
    } });
    await db.pipeline.update({ where: { id: a.pipelineId }, data: {
      name: marker, trigger: "SCHEDULED", schedule: "* * * * *", steps: [{ order: 1, name: marker, config }], config,
    } });
    const clean = (text: string) => {
      for (const item of [marker, a.companyId, a.pipelineId, "mcp_personal", "Bearer", "curl ", "#!/bin", "Bash(", "mcpServers"]) {
        expect(text.includes(item)).toBe(false);
      }
    };
    const path = "/export/" + a.companyId + "/";
    expect((await b.request(path + "skills")).status).toBe(404);
    let bundle = "";
    for (const file of ["skills", "hooks", "claude-md", "bundle?format=n8n", "bundle"]) {
      const response = await a.request(path + file);
      expect(response.status).toBe(200);
      const text = await response.text();
      clean(text);
      if (file === "bundle") bundle = text;
    }
    const legacy = JSON.parse(bundle);
    expect(legacy.skills[0].role).toBe("content_writer");
    legacy.skills[0].content = marker;
    legacy.skills[0].tools.push({ name: "mcp_personal_send", password: marker });
    legacy.nodes = [{ type: "http", name: marker, parameters: { url: marker } }];
    legacy.settings = { command: marker };
    const payload = JSON.stringify(legacy);
    const request = { source: "openclaw", payload, name: marker, companyId: b.companyId };
    expect((await a.request("/automation-imports", request)).status).toBe(404);
    const preview = await b.request("/automation-imports/preview", request);
    expect(preview.status).toBe(200);
    const text = await preview.text();
    clean(text);
    expect(text).toContain("content_writer");
    expect(await db.pipeline.count({ where: { companyId: b.companyId } })).toBe(1);
    const invalid = await b.request("/automation-imports", { ...request, payload: marker });
    expect(invalid.status).toBe(400);
    clean(await invalid.text());
    for (const source of ["openclaw", "nemoclaw", "n8n", "generic", "mcp", "claude-code-routine", "claude-automation"]) {
      const result = await b.request("/automation-imports", {
        ...request, source, payload: source.startsWith("claude") ? legacy.claudeMd + "\n" + marker : payload,
      });
      expect(result.status).toBe(201);
      const body = await result.text();
      clean(body);
      const id = JSON.parse(body).pipelineId;
      const row = await db.pipeline.findUniqueOrThrow({ where: { id } });
      expect(row).toMatchObject({ companyId: b.companyId, trigger: "MANUAL", enabled: false, steps: [], schedule: null });
      clean(JSON.stringify(row));
      expect(row.config).toMatchObject({ definitions: [{ role: "content_writer", tools: ["create_draft"] }] });
      const reread = await b.request("/pipelines/" + id);
      expect(reread.status).toBe(200);
      clean(await reread.text());
      expect((await a.request("/pipelines/" + id)).status).toBe(404);
      expect((await b.request("/pipelines/" + id + "/run", {})).status).toBe(422);
      expect(await db.run.count({ where: { pipelineId: id } })).toBe(0);
    }
    expect(await db.agent.count({ where: { companyId: b.companyId } })).toBe(0);
    expect(enqueue).not.toHaveBeenCalled();
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    redis.disconnect();
    await dropTenants(db, tenants);
    await Promise.all([prisma.$disconnect(), db.$disconnect()]);
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  }
}, 30000);
