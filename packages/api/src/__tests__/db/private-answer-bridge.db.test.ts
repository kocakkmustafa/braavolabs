/**
 * BRA-533 (EK1-02). Private cited answer over the authenticated bridge on real
 * PostgreSQL with real JWT authentication: a trusted host grant is the only
 * way in, the actor is the verified session, and the answer never enters the
 * company memory index. Synthetic document only, KNOWLEDGE_SELECTION stubbed
 * on for the test; no provider, no network beyond 127.0.0.1.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
// The shared limiter needs Redis; the bridge's process-local ceiling still applies.
vi.mock("../../middleware/rateLimit", () => ({
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

describe.skipIf(!hasTestDb)("private document answer over the authenticated bridge", () => {
  const owner = randomUUID();
  const peer = randomUUID();
  const secret = "private synthetic fact 7f3a";
  let db: ReturnType<typeof makeClient>;
  let own: Seed;
  let foreign: Seed;
  let server: Server;
  let base: string;
  let selection: import("../../modules/memory/knowledge-selection").KnowledgeSelection;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  const tenants: string[] = [];
  const controller = new AbortController();
  const read = vi.fn(async () => `heading\n${secret}\ntrailer`);
  const source = { signal: controller.signal, read };

  const token = (userId: string, tenantId = own.tenantId) =>
    jwt.sign({ userId, tenantId, role: "MEMBER" }, process.env.JWT_SECRET!, { algorithm: "HS256" });
  const post = (path: string, body: unknown, bearer?: string) => fetch(`${base}/memory/knowledge/selections${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify(body),
  });
  const grantFor = (userId: string, companyId = own.companyId) =>
    runWithTenant(own.tenantId, () => selection.issueGrant({ tenantId: own.tenantId, userId, companyId }, source));
  const memoryRows = () => db.memoryItem.count({ where: { content: { contains: secret } } });

  beforeAll(async () => {
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const { createKnowledgeSelection } = await import("../../modules/memory/knowledge-selection");
    const { knowledgeSelectionRouter } = await import("../../modules/memory/knowledge-selection-router");
    const { errorHandler } = await import("../../middleware/error");
    db = makeClient();
    own = await seedTenant(db, "ek1-bridge");
    foreign = await seedTenant(db, "ek1-bridge-foreign");
    tenants.push(own.tenantId, foreign.tenantId);
    for (const id of [owner, peer]) {
      await db.user.create({ data: { id, tenantId: own.tenantId, role: "MEMBER", email: `${id}@example.invalid` } });
      await db.companyMember.create({ data: { tenantId: own.tenantId, companyId: own.companyId, userId: id, role: "MEMBER" } });
    }
    selection = createKnowledgeSelection();
    const app = express();
    app.use("/memory", express.json(), knowledgeSelectionRouter(selection), errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    const { prisma } = await import("../../lib/db");
    if (db) await dropTenants(db, tenants);
    await Promise.all([db?.$disconnect(), prisma.$disconnect()]);
  });

  it("answers only through a host grant redeemed by the verified actor", async () => {
    const before = await memoryRows();
    // No grant, no answer: a bare documentId or a forged grant is the same 404.
    expect((await post("", { companyId: own.companyId, grant: "A".repeat(43) }, token(owner))).status).toBe(404);
    expect((await post(`/${randomUUID()}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(404);

    // Unauthenticated callers never reach the registry.
    const grant = (await grantFor(owner))!;
    expect(grant).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await post("", { companyId: own.companyId, grant })).status).toBe(401);
    // Identity in the body is refused by the strict selector, even from the
    // grant's own actor, before the grant is consumed.
    expect((await post("", { companyId: own.companyId, grant, userId: owner }, token(owner))).status).toBe(404);
    expect((await post("", { companyId: own.companyId, grant, tenantId: own.tenantId }, token(owner))).status).toBe(404);

    // Another verified member cannot redeem the owner's grant; it is consumed.
    const stolen = (await grantFor(owner))!;
    expect((await post("", { companyId: own.companyId, grant: stolen }, token(peer))).status).toBe(404);
    expect((await post("", { companyId: own.companyId, grant: stolen }, token(owner))).status).toBe(404);

    // A token for another tenant with the same user id is not the actor.
    const crossed = (await grantFor(owner))!;
    expect((await post("", { companyId: own.companyId, grant: crossed }, token(owner, foreign.tenantId))).status).toBe(401);

    // The refused body-identity attempts above did not consume the grant.
    const fresh = grant;
    const selected = await post("", { companyId: own.companyId, grant: fresh }, token(owner));
    expect(selected.status).toBe(201);
    expect(selected.headers.get("cache-control")).toBe("private, no-store");
    const { documentId } = await selected.json() as { documentId: string };
    // Single use.
    expect((await post("", { companyId: own.companyId, grant: fresh }, token(owner))).status).toBe(404);

    const answered = await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact 7f3a" }, token(owner));
    expect(answered.status).toBe(200);
    expect(await answered.json()).toEqual({ text: secret, citation: { documentId, line: 2 } });

    // A miss never falls back to the company memory index.
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "absent" }, token(owner))).status).toBe(404);
    // The peer cannot use the owner's selection, nor name the owner in the body.
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(peer))).status).toBe(404);
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact", userId: owner }, token(peer))).status).toBe(404);
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact", userId: owner }, token(owner))).status).toBe(404);
    // ...and the owner's selection is still live afterwards.
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(200);

    // The private text never became a memory row.
    expect(await memoryRows()).toBe(before);
    expect(before).toBe(0);
    // Nor did it reach the activity log of the tenant.
    const logs = await db.activityLog.findMany({ where: { tenantId: own.tenantId } });
    expect(JSON.stringify(logs)).not.toContain(secret);
  });

  it("drops the answer when the verified actor loses authority and never revives it", async () => {
    const grant = (await grantFor(owner))!;
    const { documentId } = await (await post("", { companyId: own.companyId, grant }, token(owner))).json() as { documentId: string };
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(200);

    await db.companyMember.updateMany({ where: { tenantId: own.tenantId, companyId: own.companyId, userId: owner }, data: { role: "OWNER" } });
    read.mockClear();
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    await db.companyMember.updateMany({ where: { tenantId: own.tenantId, companyId: own.companyId, userId: owner }, data: { role: "MEMBER" } });
    expect((await post(`/${documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(404);

    // A deleted account's token stops at authentication.
    const gone = (await grantFor(peer))!;
    await db.companyMember.deleteMany({ where: { tenantId: own.tenantId, userId: peer } });
    await db.user.deleteMany({ where: { tenantId: own.tenantId, id: peer } });
    expect((await post("", { companyId: own.companyId, grant: gone }, token(peer))).status).toBe(401);

    // Flag off: same 404 before authentication, and everything is destroyed.
    const kept = (await grantFor(owner))!;
    const picked = await post("", { companyId: own.companyId, grant: kept }, token(owner));
    expect(picked.status).toBe(201);
    const live = await picked.json() as { documentId: string };
    expect((await post(`/${live.documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(200);
    read.mockClear();
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect((await post(`/${live.documentId}/answer`, { companyId: own.companyId, query: "fact" })).status).toBe(404);
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect((await post(`/${live.documentId}/answer`, { companyId: own.companyId, query: "fact" }, token(owner))).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });
});
