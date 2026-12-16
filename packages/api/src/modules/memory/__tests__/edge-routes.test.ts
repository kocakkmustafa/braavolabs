/** BRA-220. Exercise the HTTP and tenant context boundary with synthetic memory rows. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { currentTenantId } from "../../../lib/tenant-context";
import { errorHandler } from "../../../middleware/error";

const key = randomBytes(32).toString("hex");
const db = vi.hoisted(() => ({
  user: { findFirst: vi.fn() },
  memoryItem: { findUnique: vi.fn() },
}));
const transaction = vi.hoisted(() => vi.fn());
const memory = vi.hoisted(() => ({ getRelatedMemories: vi.fn(), addEdge: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { JWT_SECRET: key, AUTH_COOKIE_MODE: false } }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: transaction }));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("@ai-company-os/memory", () => memory);

const { memoryRouter } = await import("../router");
let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), memoryRouter, errorHandler);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

const own = { tenantId: "tenant-A", userId: "user-A", role: "MEMBER" };
const headers = { Authorization: `Bearer ${jwt.sign(own, key)}`, "Content-Type": "application/json" };
const tx = { scopedTo: undefined as string | undefined };
const edge = { fromId: "first", toId: "second", relation: "supports" };
const post = (data: object) => fetch(`${base}/edges`, { method: "POST", headers, body: JSON.stringify(data) });

beforeEach(() => {
  vi.resetAllMocks();
  db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: own.role });
  db.memoryItem.findUnique.mockImplementation(async ({ where: { id }, include }) => {
    if (!["first", "second", "foreign"].includes(id)) return null;
    if (!include?.company?.select?.tenantId) return { id };
    return { id, company: { tenantId: id === "foreign" ? "tenant-B" : own.tenantId } };
  });
  transaction.mockImplementation(async fn => {
    tx.scopedTo = currentTenantId();
    return fn(tx);
  });
});

function expectNoGraphAccess() {
  expect(transaction).not.toHaveBeenCalled();
  expect(memory.addEdge).not.toHaveBeenCalled();
  expect(memory.getRelatedMemories).not.toHaveBeenCalled();
}

describe("memory graph routes", () => {
  it("requires authentication before looking up either endpoint", async () => {
    expect((await fetch(`${base}/first/related`)).status).toBe(401);
    expect((await fetch(`${base}/edges`, { method: "POST" })).status).toBe(401);
    expect(db.memoryItem.findUnique).not.toHaveBeenCalled();
    expectNoGraphAccess();
  });

  it("passes the authenticated scope, filter and transaction to the related lookup", async () => {
    memory.getRelatedMemories.mockResolvedValue([{ id: "second" }]);
    const res = await fetch(`${base}/first/related?relation=supports&tenantId=tenant-B`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: "second" }]);
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(memory.getRelatedMemories).toHaveBeenCalledTimes(1);
    expect(memory.getRelatedMemories.mock.calls[0].at(-1)).toBe(tx);
    expect(memory.getRelatedMemories).toHaveBeenCalledWith(own.tenantId, "first", "supports", "both", { scopedTo: own.tenantId });
  });

  it("creates a weighted edge in the session tenant, ignoring a supplied tenant", async () => {
    memory.addEdge.mockResolvedValue("edge-1");
    const res = await post({ ...edge, tenantId: "tenant-B", weight: 0.5 });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ edgeId: "edge-1" });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(memory.addEdge).toHaveBeenCalledTimes(1);
    expect(memory.addEdge.mock.calls[0].at(-1)).toBe(tx);
    expect(memory.addEdge).toHaveBeenCalledWith({ ...edge, weight: 0.5, tenantId: own.tenantId }, { scopedTo: own.tenantId });
  });

  it.each(["missing", "foreign"])("treats a %s related source as not found", async id => {
    const res = await fetch(`${base}/${id}/related`, { headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Memory item not found" });
    expectNoGraphAccess();
  });

  it.each(["fromId", "toId"])("rejects missing and foreign %s identically", async field => {
    const absent = await post({ ...edge, [field]: "missing" });
    const foreign = await post({ ...edge, [field]: "foreign" });
    expect(absent.status).toBe(404);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual(await absent.json());
    expectNoGraphAccess();
  });

  it("rejects an invalid weight before any memory lookup", async () => {
    expect((await post({ ...edge, weight: 1.5 })).status).toBe(400);
    expect(db.memoryItem.findUnique).not.toHaveBeenCalled();
    expectNoGraphAccess();
  });
});
