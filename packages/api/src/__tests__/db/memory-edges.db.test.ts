/** BRA-220 — authenticated graph routes on migrated PostgreSQL, with and without RLS enforcement. */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
const redisUrl = process.env.TEST_REDIS_URL;

describe.skipIf(!hasTestDb || !redisUrl)("BRA-220: memory edges on PostgreSQL", () => {
  let db: ReturnType<typeof makeClient>;
  let base: string;
  let tenantId: string;
  const key = randomUUID();
  const userId = randomUUID();
  const root = randomUUID();
  const incoming = randomUUID();
  const outgoing = randomUUID();
  const foreign = randomUUID();

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", redisUrl);
    vi.stubEnv("VOYAGE_API_KEY", undefined);
    const { memoryRouter } = await import("../../modules/memory/router");
    const { errorHandler } = await import("../../middleware/error");
    const { redis } = await import("../../lib/redis");
    const { prisma } = await import("../../lib/db");
    db = makeClient();
    const tenants: string[] = [];
    const app = express();
    app.use("/memory", express.json(), memoryRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/memory`;
      const a = await seedTenant(db, "memory-a");
      tenantId = a.tenantId;
      tenants.push(tenantId);
      const b = await seedTenant(db, "memory-b");
      tenants.push(b.tenantId);
      await db.user.create({ data: { id: userId, tenantId, role: "MEMBER", email: `${userId}@example.invalid` } });
      await db.companyMember.create({ data: { tenantId, companyId: a.companyId, userId } });
      await db.memoryItem.createMany({
        data: [root, incoming, outgoing, foreign].map((id) => ({
          id,
          companyId: id === foreign ? b.companyId : a.companyId,
          type: "SEMANTIC" as const,
          status: "APPROVED" as const, content: id,
        })),
      });
      // Include inconsistent rows in both directions via the owner client. Only same-tenant links should be returned.
      await db.memoryEdge.createMany({
        data: [
          { fromId: incoming, toId: root, relation: "contradicts" },
          { fromId: root, toId: outgoing, relation: "supports" },
          { fromId: root, toId: foreign, relation: "supports" },
          { fromId: foreign, toId: root, relation: "contradicts" },
        ],
      });
    } catch (error) {
      await cleanup();
      throw error;
    }
    async function cleanup() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
      await dropTenants(db, tenants);
      await Promise.all([prisma.$disconnect(), db.$disconnect()]);
      vi.unstubAllEnvs();
    }
    return cleanup;
  });

  function request(path: string, body?: object) {
    const token = jwt.sign({ tenantId, userId, role: "MEMBER" }, key);
    return fetch(base + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("upserts a link, preserving its id when weight changes to zero", async () => {
    const edge = { fromId: incoming, toId: outgoing, relation: "supports" };
    const first = await request("/edges", edge);
    expect(first.status).toBe(201);
    const { edgeId } = await first.json();
    expect(await db.memoryEdge.findMany({ where: edge })).toEqual([expect.objectContaining({ id: edgeId, weight: 1 })]);
    const retry = await request("/edges", { ...edge, weight: 0 });
    expect(retry.status).toBe(201);
    expect(await retry.json()).toEqual({ edgeId });
    expect(await db.memoryEdge.findMany({ where: edge })).toEqual([expect.objectContaining({ id: edgeId, weight: 0 })]);
  });

  it("returns both directions, filtering by relation and both endpoints even as owner", async () => {
    const to = { id: outgoing, content: outgoing, type: "SEMANTIC", direction: "outgoing", relation: "supports", weight: 1 };
    const from = { id: incoming, content: incoming, type: "SEMANTIC", direction: "incoming", relation: "contradicts", weight: 1 };
    const all = await request(`/${root}/related`);
    expect(all.status).toBe(200);
    const rows = await all.json();
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([to, from]));
    const filtered = await request(`/${root}/related?relation=supports`);
    expect(filtered.status).toBe(200);
    expect(await filtered.json()).toEqual([to]);
  });

  it("rejects a foreign source or target without persisting either link", async () => {
    const links = [
      { fromId: incoming, toId: foreign, relation: "supports" },
      { fromId: foreign, toId: outgoing, relation: "supports" },
    ];
    for (const edge of links) expect((await request("/edges", edge)).status).toBe(404);
    expect(await db.memoryEdge.count({ where: { OR: links } })).toBe(0);
  });

  it("binds the transaction and checks row visibility independently of graph filters", async () => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { tenantTx } = await import("../../lib/db");
    await runWithTenant(tenantId, () =>
      tenantTx(async (tx) => {
        const [scope] = await tx.$queryRaw<{ tenant: string; active: boolean }[]>`
        SELECT current_tenant_id() AS tenant, row_security_active('memory_edges') AS active
      `;
        expect(scope).toEqual({ tenant: tenantId, active: hasRuntimeRoleDb });
        const visible = await tx.memoryEdge.count({ where: { OR: [{ fromId: root }, { toId: root }] } });
        expect(visible).toBe(hasRuntimeRoleDb ? 2 : 4);
      }),
    );
  });
});
