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
  company: { findFirst: vi.fn() },
  activityLog: { create: vi.fn() },
  memoryItem: { findUnique: vi.fn(), findMany: vi.fn() },
}));
const transaction = vi.hoisted(() => vi.fn());
const memory = vi.hoisted(() => ({
  getRelatedMemories: vi.fn(), addEdge: vi.fn(), generateEmbedding: vi.fn(),
  searchMemory: vi.fn(), searchMemoryText: vi.fn(), storeSemanticMemory: vi.fn(),
  storeEpisodicMemory: vi.fn(), storeProceduralMemory: vi.fn(),
}));
const embed = vi.hoisted(() => vi.fn());
vi.mock("../embed-background", () => ({ embedInBackground: embed }));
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
afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const own = { tenantId: "tenant-A", userId: "user-A", role: "MEMBER" };
const headers = { Authorization: `Bearer ${jwt.sign(own, key)}`, "Content-Type": "application/json" };
const tx = {
  $queryRaw: vi.fn(),
  memoryItem: { findMany: db.memoryItem.findMany, count: vi.fn() },
  scopedTo: undefined as string | undefined };
const edge = { fromId: "first", toId: "second", relation: "supports" };
const post = (data: object) => fetch(`${base}/edges`, { method: "POST", headers, body: JSON.stringify(data) });

beforeEach(() => {
  vi.resetAllMocks();
  tx.$queryRaw.mockResolvedValue([{ role: "MEMBER" }]);
  tx.memoryItem.count.mockResolvedValue(2);
  db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: own.role });
  db.memoryItem.findUnique.mockImplementation(async ({ where }) => {
    expect(where).toMatchObject({
      status: "APPROVED",
      company: { tenantId: own.tenantId, members: { some: { userId: own.userId, tenantId: own.tenantId } } },
    });
    return ["first", "second"].includes(where.id) ? { companyId: "co" } : null;
  });
  transaction.mockImplementation(async (fn) => {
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
    expect(memory.getRelatedMemories.mock.calls[0].at(-2)).toBe(tx);
    expect(memory.getRelatedMemories).toHaveBeenCalledWith(own.tenantId, "first", "supports", "both", tx, "co");
  });

  it("creates a weighted edge in the session tenant, ignoring a supplied tenant", async () => {
    memory.addEdge.mockResolvedValue("edge-1");
    const res = await post({ ...edge, tenantId: "tenant-B", weight: 0.5 });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ edgeId: "edge-1" });
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(memory.addEdge).toHaveBeenCalledTimes(1);
    expect(memory.addEdge.mock.calls[0].at(-1)).toBe(tx);
    expect(memory.addEdge).toHaveBeenCalledWith({ ...edge, weight: 0.5, tenantId: own.tenantId }, tx);
  });

  it.each(["missing", "foreign"])("treats a %s related source as not found", async (id) => {
    const res = await fetch(`${base}/${id}/related`, { headers });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "Memory item not found" });
    expectNoGraphAccess();
  });

  it.each(["fromId", "toId"])("rejects missing and foreign %s identically", async (field) => {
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

describe("memory query validation", () => {
  it.each([
    "",
    "companyId=",
    "companyId=%20",
    "companyId=alpha&companyId=beta",
    "companyId=alpha&type=UNKNOWN",
    "companyId=alpha&status=UNKNOWN",
    "companyId=alpha&type=SEMANTIC&type=EPISODIC",
    "companyId=alpha&status=APPROVED&status=DEPRECATED",
  ])("rejects ambiguous list scope or filters before reading a company: %s", async (query) => {
    db.company.findFirst.mockResolvedValue({ id: "alpha" });
    db.memoryItem.findMany.mockResolvedValue([]);
    const res = await fetch(`${base}/?${query}`, { headers });
    expect(res.status).toBe(400);
    expect(db.company.findFirst).not.toHaveBeenCalled();
    expect(db.memoryItem.findMany).not.toHaveBeenCalled();
  });

  it("lists only the requested company under the session tenant with valid filters", async () => {
    db.company.findFirst.mockResolvedValue({ id: "alpha" });
    db.memoryItem.findMany.mockResolvedValue([{ id: "first" }]);
    const res = await fetch(`${base}/?companyId=alpha&type=SEMANTIC&status=APPROVED&tenantId=other`, { headers });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([{ id: "first" }]);
    expect(tx.$queryRaw).toHaveBeenCalledWith(expect.anything(), own.tenantId, "alpha", own.userId, null, null, "decision", null, null);
    expect(db.memoryItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { companyId: "alpha", type: "SEMANTIC", status: "APPROVED" },
      }),
    );
  });

  it("keeps empty optional filters equivalent to an unfiltered list", async () => {
    db.company.findFirst.mockResolvedValue({ id: "alpha" });
    db.memoryItem.findMany.mockResolvedValue([]);
    const res = await fetch(`${base}/?companyId=alpha&type=&status=`, { headers });
    expect(res.status).toBe(200);
    expect(db.memoryItem.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { companyId: "alpha", status: "APPROVED" } }));
  });

  it("preserves not found for a well-formed but unavailable company", async () => {
    tx.$queryRaw.mockResolvedValue([]);
    const res = await fetch(`${base}/?companyId=unavailable`, { headers });
    expect(res.status).toBe(404);
    expect(db.memoryItem.findMany).not.toHaveBeenCalled();
  });

  it("rejects multiple relation values before looking up a memory", async () => {
    const res = await fetch(`${base}/first/related?relation=supports&relation=contradicts`, { headers });
    expect(res.status).toBe(400);
    expect(db.memoryItem.findUnique).not.toHaveBeenCalled();
    expectNoGraphAccess();
  });
});

describe("memory request bodies", () => {
  const search = { companyId: "co", query: "hello" };
  const create = { companyId: "co", type: "SEMANTIC", content: "  indented\n" };
  const send = (path: string, data: object) => fetch(base + path, { method: "POST", headers, body: JSON.stringify(data) });

  beforeEach(() => {
    db.company.findFirst.mockResolvedValue({ id: "co" });
    memory.searchMemoryText.mockResolvedValue([]);
    memory.searchMemory.mockResolvedValue([]);
    memory.storeSemanticMemory.mockResolvedValue("mem-1");
  });

  function expectNoWork() {
    expect(db.company.findFirst).not.toHaveBeenCalled();
    expect(db.memoryItem.findUnique).not.toHaveBeenCalled();
    expect(memory.generateEmbedding).not.toHaveBeenCalled();
    expect(transaction).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect(db.activityLog.create).not.toHaveBeenCalled();
  }

  it.each([
    { companyId: "  " }, { query: "\t " }, { query: " ", mode: "text" },
    { limit: 1.5 }, { limit: "1.5", mode: "text" }, { limit: [5] }, { limit: true },
    { limit: 0 }, { limit: 51 }, { limit: "0x10" },
  ])("rejects invalid searches before lookup or embedding (%j)", async invalid => {
    expect((await send("/search", { ...search, ...invalid })).status).toBe(400);
    expectNoWork();
  });

  it.each([null, false, true, "", " ", "0b1", [], [0.5], -0.1, 1.1].map(value => ({ value })))(
    "rejects invalid confidence and weight ($value)", async ({ value }) => {
      expect((await send("/search", { ...search, minConfidence: value })).status).toBe(400);
      expect((await send("/", { ...create, confidence: value })).status).toBe(400);
      expect((await post({ ...edge, weight: value })).status).toBe(400);
      expectNoWork();
    },
  );

  it("rejects empty identifiers and whitespace-only content or relations", async () => {
    for (const invalid of [{ content: "  \n " }, { companyId: " " }]) {
      expect((await send("/", { ...create, ...invalid })).status).toBe(400);
    }
    for (const invalid of [{ fromId: "" }, { toId: " " }, { relation: "  " }]) {
      expect((await post({ ...edge, ...invalid })).status).toBe(400);
    }
    expectNoWork();
  });

  it("normalizes identifiers and applies the default edge weight", async () => {
    expect((await send("/search", { ...search, companyId: " co " })).status).toBe(200);
    expect(db.company.findFirst).toHaveBeenCalledWith({
      where: { id: "co", tenantId: own.tenantId, members: { some: {
        tenantId: own.tenantId, userId: own.userId, role: { in: ["MEMBER", "OWNER"] },
      } } }, select: { id: true },
    });
    expect((await post({ ...edge, fromId: " first ", toId: " second " })).status).toBe(201);
    expect(memory.addEdge).toHaveBeenCalledWith(expect.objectContaining({ ...edge, weight: 1 }), tx);
  });

  it("keeps defaults, numeric strings, boundary values and significant whitespace", async () => {
    expect((await send("/search", search)).status).toBe(200);
    expect(memory.searchMemory).toHaveBeenCalledWith(expect.objectContaining({ limit: 10, minConfidence: 0 }), tx);
    const query = "  hello ";
    expect((await send("/search", { ...search, mode: "text", query, limit: "50", minConfidence: "1" })).status).toBe(200);
    expect(memory.searchMemoryText).toHaveBeenCalledWith(expect.objectContaining({ query, limit: 50, minConfidence: 1 }), tx);
    tx.$queryRaw.mockResolvedValue([{ role: "OWNER", tenantRole: "ADMIN", now: new Date() }]);
    // Legacy requests cannot imply human consent. The DB capture suite
    // exercises successful writes with unchanged text, defaults and numeric strings.
    expect((await send("/", create)).status).toBe(400);
    expect((await send("/", { ...create, confidence: "0" })).status).toBe(400);
    expect(memory.storeSemanticMemory).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    expect((await post({ ...edge, weight: "0.25" })).status).toBe(201);
    expect(memory.addEdge).toHaveBeenCalledWith(expect.objectContaining({ ...edge, weight: 0.25 }), tx);
  });
});

describe("memory search provider failures", () => {
  it.each([
    ["malformed JSON", () => new Response("provider-private"), 502, "EMBEDDING_INVALID_RESPONSE"],
    ["invalid data", () => Response.json({ data: [] }), 502, "EMBEDDING_INVALID_RESPONSE"],
    ["wrong width", () => Response.json({ data: [{ embedding: Array(1024).fill(1) }] }), 503, "EMBEDDING_DIM_MISMATCH"],
    ["upstream rejection", () => new Response("provider-private", { status: 503 }), 502, "EMBEDDING_PROVIDER_ERROR"],
    ["network error", () => { throw new TypeError("provider-private"); }, 502, "EMBEDDING_PROVIDER_ERROR"],
    ["response timeout", () => ({ ok: true, json: async () => { throw new DOMException("provider-private", "AbortError"); } }),
      504, "EMBEDDING_TIMEOUT"],
  ] as const)("maps %s without treating it as invalid caller input", async (_, response, expectedStatus, code) => {
    const { generateEmbedding } = await vi.importActual<typeof import("@ai-company-os/memory")>("@ai-company-os/memory");
    memory.generateEmbedding.mockImplementationOnce(generateEmbedding);
    db.company.findFirst.mockResolvedValue({ id: "co" });
    const http = globalThis.fetch;
    vi.stubEnv("VOYAGE_API_KEY", "test-placeholder-voyage");
    const provider = vi.fn(async () => response());
    vi.stubGlobal("fetch", provider);
    try {
      const result = await http(`${base}/search`, {
        method: "POST", headers, body: JSON.stringify({ companyId: "co", query: "private-query" }),
      });
      expect(provider).toHaveBeenCalledTimes(1);
      expect(result.status).toBe(expectedStatus);
      expect(result.headers.has("x-memory-search-disabled")).toBe(false);
      const body = await result.json();
      expect(body.code).toBe(code);
      expect(JSON.stringify(body)).not.toMatch(/provider-private|private-query|voyage|1024|1536/i);
      expect(transaction).not.toHaveBeenCalled();
      expect(db.activityLog.create).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it("keeps malformed caller JSON a 400", async () => {
    const res = await fetch(`${base}/search`, { method: "POST", headers, body: "{" });
    expect(res.status).toBe(400);
    expect(memory.generateEmbedding).not.toHaveBeenCalled();
  });
});
