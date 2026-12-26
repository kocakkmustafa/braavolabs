/** BRA-240 PR-B — GET /inbox/waiting-count: authentication, tenant scope in the query, window, headers (no database). */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import jwt from "jsonwebtoken";

const h = vi.hoisted(() => ({
  secret: "x".repeat(40),
  user: vi.fn(), approvalCount: vi.fn(), runCount: vi.fn(),
}));
vi.mock("../../../config/env", () => ({ env: { JWT_SECRET: h.secret, AUTH_COOKIE_MODE: false, OFFLINE_MODE: false, NODE_ENV: "test" } }));
vi.mock("../../../lib/db", () => ({
  prisma: { user: { findFirst: h.user }, approval: { count: h.approvalCount }, run: { count: h.runCount } },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { inboxRouter } from "../router";
import { errorHandler } from "../../../middleware/error";

let server: http.Server;
let base: string;
const token = (tenantId: string) => jwt.sign({ userId: "u-1", tenantId, role: "MEMBER" }, h.secret, { expiresIn: "1h" });

beforeAll(async () => {
  const app = express();
  app.use("/api/v1/inbox", inboxRouter);
  app.use(errorHandler);
  server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/inbox`;
});
afterAll(() => new Promise<void>((r) => (server?.listening ? server.close(() => r()) : r())));
beforeEach(() => {
  vi.clearAllMocks();
  h.user.mockImplementation(async ({ where }: any) => ({ id: where.id, tenantId: where.tenantId, role: "MEMBER" }));
  h.approvalCount.mockResolvedValue(2);
  h.runCount.mockResolvedValue(3);
});

describe("GET /inbox/waiting-count", () => {
  it("without a token: 401 and nothing is counted", async () => {
    const res = await fetch(base + "/waiting-count");
    expect(res.status).toBe(401);
    expect(h.approvalCount).not.toHaveBeenCalled();
    expect(h.runCount).not.toHaveBeenCalled();
  });

  it("with a token: the counts, not cacheable", async () => {
    const res = await fetch(base + "/waiting-count", { headers: { Authorization: `Bearer ${token("t-a")}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ approvals: 2, stuck: 3, stuckWindowHours: 24 });
  });

  it("scopes both counts to the session tenant and ignores a tenant in the query string", async () => {
    await fetch(base + "/waiting-count?tenantId=t-b&companyId=c-b", { headers: { Authorization: `Bearer ${token("t-a")}` } });
    const scope = { pipeline: { company: { tenantId: "t-a", members: { some: { tenantId: "t-a", userId: "u-1" } } } } };
    expect(h.approvalCount).toHaveBeenCalledWith({ where: { status: "PENDING", run: scope } });
    const runWhere = h.runCount.mock.calls[0][0].where.AND;
    expect(runWhere[0]).toEqual(scope);
    expect(JSON.stringify(h.approvalCount.mock.calls) + JSON.stringify(h.runCount.mock.calls)).not.toContain("t-b");
  });

  it("the stuck count is bounded to the last 24 hours", async () => {
    const before = Date.now();
    await fetch(base + "/waiting-count", { headers: { Authorization: `Bearer ${token("t-a")}` } });
    const runWhere = h.runCount.mock.calls[0][0].where.AND;
    const bounds = runWhere.filter((part: { updatedAt?: { gte: Date } }) => part.updatedAt);
    expect(bounds).toHaveLength(1);
    const cutoff = bounds[0].updatedAt.gte as Date;
    expect(Math.abs(before - 24 * 3_600_000 - cutoff.getTime())).toBeLessThan(5_000);
  });

  it("a failing count is an error response, never zeros", async () => {
    h.approvalCount.mockRejectedValue(new Error("db down"));
    const res = await fetch(base + "/waiting-count", { headers: { Authorization: `Bearer ${token("t-a")}` } });
    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});
