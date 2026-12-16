/**
 * BRA-145 — GET /users/me/export sits behind the REAL authentication middleware: the real router is mounted on a
 * real HTTP server and no/invalid/refresh tokens are answered 401 before any export code runs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";

const SECRET = "export-auth-test-secret-at-least-32-chars";
const exportMock = vi.hoisted(() => vi.fn());
const dbMock = vi.hoisted(() => ({
  user: { findFirst: vi.fn() },
  activityLog: { create: vi.fn(async () => undefined) },
}));

vi.mock("../../config/env", () => ({ env: { JWT_SECRET: SECRET, AUTH_COOKIE_MODE: false, ERASURE_LEDGER_PATH: "/synthetic/ledger.jsonl" } }));
vi.mock("../../lib/db", () => ({ prisma: dbMock, tenantTx: vi.fn() }));
vi.mock("../../lib/redis", () => ({ redis: { incr: vi.fn(async () => 1), expire: vi.fn(async () => 1) } }));
vi.mock("../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../services/trial-llm", () => ({ getTrialStatus: vi.fn() }));
vi.mock("./personal-export", () => ({ buildPersonalExport: (...a: unknown[]) => exportMock(...a) }));

const { userRouter } = await import("./user.router");

let server: http.Server;
let base: string;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/users", userRouter);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/users/me/export`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));

describe("BRA-145: export endpoint requires authentication", () => {
  it("protects POST continuation and passes only the authenticated scope to the exporter", async () => {
    exportMock.mockClear();
    const post = (token?: string) => fetch(`${base}/page`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ cursor: "opaque" }),
    });
    expect((await post()).status).toBe(401);
    expect(exportMock).not.toHaveBeenCalled();
    dbMock.user.findFirst.mockResolvedValue({ id: "u1", tenantId: "t1", role: "OWNER" });
    exportMock.mockResolvedValue({ exportLimits: { page: 2 } });
    const res = await post(jwt.sign({ userId: "u1", tenantId: "t1", role: "OWNER" }, SECRET));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.has("content-disposition")).toBe(false);
    expect(exportMock).toHaveBeenCalledWith("u1", "t1", { paged: true, cursor: "opaque" });
  });

  it("no token -> 401, export never built", async () => {
    exportMock.mockClear();
    const res = await fetch(base);
    expect(res.status).toBe(401);
    expect(exportMock).not.toHaveBeenCalled();
  });

  it("garbage and wrongly signed tokens -> 401", async () => {
    exportMock.mockClear();
    for (const token of ["not-a-jwt", jwt.sign({ userId: "u", tenantId: "t", role: "OWNER" }, "x".repeat(40))]) {
      const res = await fetch(base, { headers: { Authorization: `Bearer ${token}` } });
      expect(res.status).toBe(401);
    }
    expect(exportMock).not.toHaveBeenCalled();
  });

  it("a refresh token in the bearer slot -> 401", async () => {
    const token = jwt.sign({ userId: "u", tenantId: "t", role: "OWNER", typ: "refresh" }, SECRET, { algorithm: "HS256" });
    const res = await fetch(base, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(401);
    expect(exportMock).not.toHaveBeenCalled();
  });

  it("control: a valid token reaches the export with its own user and tenant", async () => {
    dbMock.user.findFirst.mockResolvedValue({ id: "u1", tenantId: "t1", role: "OWNER" });
    exportMock.mockResolvedValue({ ok: true });
    const token = jwt.sign({ userId: "u1", tenantId: "t1", role: "OWNER" }, SECRET, { algorithm: "HS256" });
    const res = await fetch(base, { headers: { Authorization: `Bearer ${token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="braavolabs-data-export-\d{4}-\d{2}-\d{2}\.json"$/);
    expect(exportMock).toHaveBeenCalledWith("u1", "t1");
  });
});
