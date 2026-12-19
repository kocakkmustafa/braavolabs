import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";

const m = vi.hoisted(() => ({
  role: "ADMIN", findUnique: vi.fn(), create: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
  user: vi.fn(), exportCompany: vi.fn(), installs: vi.fn(), install: vi.fn(), rate: vi.fn(),
}));
vi.mock("../../../middleware/auth", () => ({
  authMiddleware(req: any, _res: unknown, next: () => void) {
    req.auth = { userId: "actor", tenantId: "team", role: m.role };
    next();
  },
}));
vi.mock("../../../lib/db", () => ({ prisma: {
  company: { findFirst: async () => ({ id: "source" }) }, companyTemplate: m, user: { findUnique: m.user }, templateInstall: { findMany: m.installs },
} }));
vi.mock("../templates.service", () => ({
  exportCompanyToTemplate: m.exportCompany, assertSnapshotPublishable: vi.fn(),
  installTemplate: m.install, rateTemplate: m.rate,
}));
vi.mock("../../agent/tool-policy", () => ({ guardAgentTools: vi.fn() }));

let server: Server;
let base: string;
beforeAll(async () => {
  const { templatesRouter } = await import("../templates.router");
  const app = express();
  app.use(express.json(), templatesRouter);
  app.use((e: any, _q: any, res: any, _n: any) => res.status(e.statusCode ?? 500).json({}));
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", "mod@example.invalid");
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await new Promise<void>(resolve => server.close(() => resolve()));
});
const post = (path: string, body: object = {}) => fetch(base + path, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
});
const input = { sourceCompanyId: "source", slug: "abc", name: "Example", description: "Demo",
  vendor: "Demo", visibility: "PUBLIC", role: "OWNER", publisherTenantId: "forged", isApproved: true };
const row = { id: "tpl", slug: "abc", publisherTenantId: "team", version: "1.0.0",
  updatedAt: new Date(), visibility: "PUBLIC", isApproved: true };
beforeEach(() => {
  vi.resetAllMocks();
  m.role = "ADMIN";
  m.findUnique.mockResolvedValue(row);
  m.exportCompany.mockResolvedValue({ agents: [], primitives: [] });
});

describe("team library", () => {
  it("rejects unsupported or stale direct approvals without writing", async () => {
    m.user.mockResolvedValue({ email: "mod@example.invalid", emailVerifiedAt: new Date() });
    m.findUnique.mockResolvedValueOnce({ snapshot: {
      schemaVersion: 2, name: "N", description: null, primitives: [], agents: [], pipelines: [],
    } }).mockResolvedValueOnce(null);
    for (const status of [400, 409]) {
      expect((await post("/abc/approve", { id: row.id, updatedAt: row.updatedAt })).status).toBe(status);
    }
    expect(m.updateMany).not.toHaveBeenCalled();
  });

  it.each(["MEMBER", "constructor", ""])("denies %s before accessing tenant resources", async role => {
    m.role = role;
    for (const path of ["/publish", "/abc/rate", "/abc/install"]) {
      expect((await post(path, input)).status).toBe(403);
    }
    expect((await fetch(base + "/my-installs")).status).toBe(403);
    for (const fn of [m.findUnique, m.exportCompany, m.installs, m.install, m.rate]) expect(fn).not.toHaveBeenCalled();
  });
  it("scopes reads and installs to authenticated team and actor", async () => {
    m.role = "OWNER";
    m.installs.mockResolvedValue([]);
    expect((await fetch(base + "/my-installs")).status).toBe(200);
    expect(m.installs).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: "team" } }));
    expect((await post("/abc/install", input)).status).toBe(201);
    expect(m.install).toHaveBeenCalledWith("tpl", "team", {}, "actor", { role: "OWNER" });
  });
  it("resets approval on same-version replacement with conditional ownership", async () => {
    m.update.mockImplementation(({ data }) => Promise.resolve({ ...row, ...data }));
    const res = await post("/publish", input);
    expect(await res.json()).toMatchObject({ pendingReview: true });
    expect(m.exportCompany).toHaveBeenCalledWith("source", "team");
    const [{ where, data }] = m.update.mock.calls[0];
    expect(where).toEqual({ id: "tpl", slug: "abc", publisherTenantId: "team", updatedAt: row.updatedAt });
    expect(data).not.toHaveProperty("publisherTenantId");
    expect(data.updatedAt.getTime()).toBeGreaterThan(row.updatedAt.getTime());
  });
  it("blocks foreign ownership and a racing slug claim", async () => {
    m.findUnique.mockResolvedValueOnce({ ...row, publisherTenantId: "other" }).mockResolvedValueOnce(null);
    m.create.mockRejectedValue({ code: "P2002" });
    expect((await post("/publish", input)).status).toBe(409);
    expect((await post("/publish", input)).status).toBe(409);
    expect(m.create.mock.calls[0][0].data).toMatchObject({ publisherTenantId: "team", isApproved: false });
    expect(m.update).not.toHaveBeenCalled();
  });
  it("requires verified moderation of the reviewed foreign revision", async () => {
    m.user.mockResolvedValueOnce({ email: "mod@example.invalid" })
      .mockResolvedValue({ email: "mod@example.invalid", emailVerifiedAt: new Date() });
    m.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    expect((await fetch(base + "/abc/review")).status).toBe(403);
    expect(m.findUnique).not.toHaveBeenCalled();
    m.findUnique.mockResolvedValue({ ...row, isApproved: false, publisherTenantId: "other",
      snapshot: { name: "N", description: null, primitives: [], agents: [], pipelines: [] } });
    const response = await fetch(base + "/abc/review");
    const pending = await response.json();
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(pending).toMatchObject({ id: "tpl", updatedAt: row.updatedAt.toISOString(), snapshot: { name: "N" } });
    expect(pending.snapshotSchemaVersion).toBe(1);
    expect(pending.snapshot).not.toHaveProperty("schemaVersion");
    expect(pending).not.toHaveProperty("publisherTenantId");
    expect(m.findUnique.mock.calls[0][0].where).toEqual({ slug: "abc", visibility: "PUBLIC",
      isApproved: false, publisherTenantId: { not: "team" } });
    for (const status of [409, 200]) expect((await post("/abc/approve", pending)).status).toBe(status);
    expect(m.updateMany).toHaveBeenCalledTimes(2);
    expect(m.updateMany.mock.calls[0][0].where).toEqual({ id: "tpl", slug: "abc", updatedAt: row.updatedAt,
      visibility: "PUBLIC", isApproved: false, publisherTenantId: { not: "team" } });
  });
});
