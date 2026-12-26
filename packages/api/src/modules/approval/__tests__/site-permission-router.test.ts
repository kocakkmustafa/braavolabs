/**
 * BRA-474 ONY-06 c site-permission HTTP route. The policy functions are mocked
 * (their behaviour is covered by scoped-policy.db.test.ts, site-inventory.test.ts
 * and site-permission-router.db.test.ts); this checks the route: 404 while
 * off, token required, actor only from req.auth, strict bodies, epoch
 * returned, revoke audited, no caching.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";

const m = vi.hoisted(() => ({
  executor: true, exact: true,
  list: vi.fn(), approvals: vi.fn(), check: vi.fn(), revoke: vi.fn(), epoch: vi.fn(), observe: vi.fn(), user: vi.fn(), audit: vi.fn(),
  ask: vi.fn(), claim: vi.fn(), open: vi.fn(), withdraw: vi.fn(),
}));
vi.mock("../../../middleware/auth", async () => {
  const { runWithTenant } = await import("../../../lib/tenant-context");
  return {
    authMiddleware: (req: any, res: any, next: any) => {
      const h = req.headers.authorization;
      if (!h) return res.status(401).json({ error: "unauthorized" });
      const [tenantId, userId] = String(h).replace("Bearer ", "").split(":");
      req.auth = { tenantId, userId, role: "OWNER" };
      // The bound tenant can differ from the token's only by a server fault.
      return runWithTenant((req.headers["x-test-bound"] as string) ?? tenantId!, async () => next());
    },
  };
});
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: any, _res: any, next: any) => next() }));
vi.mock("../../run/executor-dispatch", () => ({ executorContractEnabled: () => m.executor }));
vi.mock("../exact-action", () => ({ isExactActionApprovalEnabled: () => m.exact }));
vi.mock("../../../lib/db", () => ({
  tenantTx: (fn: (tx: unknown) => unknown) => Promise.resolve().then(() => fn({
    user: { findFirst: m.user }, approval: { findMany: m.approvals }, activityLog: { create: m.audit },
  })),
}));
vi.mock("../site-inventory", () => ({ listSitePermissions: m.list }));
vi.mock("../scoped-policy", async (orig) => {
  const real = await orig<typeof import("../scoped-policy")>();
  return {
    permissionAuthority: real.permissionAuthority, permissionChoice: real.permissionChoice,
    PERMISSION_RECORD: real.PERMISSION_RECORD,
    checkPermission: m.check, revokePermission: m.revoke,
    currentPolicyRevision: m.epoch, observePermissionRole: m.observe,
  };
});

vi.mock("../site-permission-request", async () => {
  const { z } = await import("zod");
  return { askSitePermission: m.ask, claimSitePermission: m.claim, permissionRequest: z.strictObject({ origin: z.string() }),
    permissionContext: z.strictObject({ companyId: z.string(), agentId: z.string(), runId: z.string(), planVersion: z.number() }) };
});

vi.mock("../site-question-open", () => ({ openSiteQuestion: m.open, withdrawSiteQuestion: m.withdraw }));

const T = "tenant-1", U = "user-1";
const auth = { authorization: `Bearer ${T}:${U}` };
const ctx = { companyId: "co-1", agentId: "ag-1", runId: "run-1", planVersion: 2 };
const authority = {
  ...ctx, role: "OWNER", authorizationRevision: "rev", policyRevision: "7",
  toolName: "browser.read", origin: "https://example.com",
  baseline: "inherit", restriction: "inherit", mode: "auto", costMicros: 0, thresholdMicros: 1,
};
let server: Server;
let base: string;

beforeAll(async () => {
  const express = (await import("express")).default;
  const { sitePermissionRouter } = await import("../site-permission-router");
  const app = express();
  app.use(express.json());
  app.use("/api/v1/site-permissions/v1", sitePermissionRouter());
  app.use((err: Error, _req: any, res: any, _next: any) => res.status(500).json({ error: err.message }));
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/site-permissions/v1`;
});
afterAll(() => new Promise<void>(r => server.close(() => r())));
beforeEach(() => {
  m.executor = true;
  m.exact = true;
  for (const f of [m.list, m.approvals, m.check, m.revoke, m.epoch, m.observe, m.user, m.audit, m.ask, m.claim, m.open, m.withdraw]) f.mockReset();
  m.epoch.mockResolvedValue("7");
});

const call = (path: string, body?: unknown, headers: Record<string, string> = auth) =>
  fetch(base + path, { method: "POST", headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

describe("site permission router", () => {
  it("is 404 while either flag is off, before authentication", async () => {
    m.executor = false;
    expect((await call("/list", {}, {})).status).toBe(404);
    m.executor = true;
    m.exact = false;
    expect((await call("/revoke", { decisionId: "d1" })).status).toBe(404);
    expect(m.revoke).not.toHaveBeenCalled();
  });

  it("is 404 on every path when the bound tenant is not the caller's", async () => {
    const wrong = { ...auth, "x-test-bound": "tenant-2" };
    for (const [path, body] of [["/list", {}], ["/check", { decisionId: "d1", authority }], ["/revoke", { decisionId: "d1" }],
      ["/request", { origin: "https://example.com" }], ["/claim", { decisionId: "d1" }]] as const) {
      const res = await call(path, body, wrong);
      expect([path, res.status, await res.json()]).toEqual([path, 404, { error: "Not found" }]);
    }
    for (const f of [m.list, m.check, m.revoke, m.epoch, m.audit, m.ask, m.claim]) expect(f).not.toHaveBeenCalled();
  });

  it("opens and takes back a question that waits, for the caller only; 404 while APPROVALS_WAIT is off", async () => {
    m.open.mockResolvedValue({ state: "later" });
    m.withdraw.mockResolvedValue(true);
    for (const path of ["/open", "/withdraw"]) expect((await call(path, { decisionId: "d1" })).status).toBe(404);
    expect(m.open).not.toHaveBeenCalled();
    vi.stubEnv("APPROVALS_WAIT", "true");
    try {
      expect(await (await call("/open", { decisionId: "d1" })).json()).toEqual({ opened: { state: "later" } });
      expect(await (await call("/withdraw", { decisionId: "d1" })).json()).toEqual({ withdrawn: true });
      for (const f of [m.open, m.withdraw]) expect(f).toHaveBeenCalledWith({ tenantId: T, userId: U }, "d1");
      for (const path of ["/open", "/withdraw"]) {
        expect((await call(path, { decisionId: "d1", userId: "other" })).status).toBe(400);
        expect((await call(path, { decisionId: "d1" }, {})).status).toBe(401);
      }
    } finally { vi.unstubAllEnvs(); }
  });

  it("asks and claims for the caller only, with strict bodies", async () => {
    m.ask.mockResolvedValue(null);
    m.claim.mockResolvedValue({ status: "pending" });
    expect(await (await call("/request", { origin: "https://example.com" })).json()).toEqual({ asked: null });
    expect(m.ask).toHaveBeenCalledWith(expect.anything(), { tenantId: T, userId: U }, { origin: "https://example.com" });
    expect(await (await call("/claim", { decisionId: "d1" })).json()).toEqual({ status: "pending" });
    expect(m.claim).toHaveBeenCalledWith({ tenantId: T, userId: U }, "d1");
    expect((await call("/request", { origin: "https://example.com", userId: "other" })).status).toBe(400);
    expect((await call("/claim", { decisionId: "d1", userId: "other" })).status).toBe(400);
  });

  it("requires the token, JSON and a strict body", async () => {
    expect((await call("/list", {}, {})).status).toBe(401);
    const form = await fetch(base + "/list", { method: "POST", headers: { ...auth, "content-type": "text/plain" }, body: "x" });
    expect(form.status).toBe(415);
    expect((await call("/list", { tenantId: "other" })).status).toBe(400);
    expect((await call("/revoke", { decisionId: "d1", userId: "other" })).status).toBe(400);
    expect((await call("/check", { decisionId: "d1", authority: { ...authority, tenantId: "other" } })).status).toBe(400);
    expect((await call("/check", { decisionId: "d1", authority: { ...authority, actionHash: "v1:" + "1".repeat(64) } })).status).toBe(400);
    // Content-Type application/json is required.
    expect((await fetch(base + "/list", { method: "POST", headers: auth })).status).toBe(415);
    expect(m.list).not.toHaveBeenCalled();
    expect(m.check).not.toHaveBeenCalled();
  });

  it("lists the caller's own entries with the epoch and no principal without context", async () => {
    m.list.mockResolvedValue({ entries: [{ decisionId: "d1", duration: "always", surface: "desktop",
      expiresAt: new Date(5000), verified: false }], truncated: false, next: null });
    const res = await call("/list", { after: "d0" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ policyRevision: "7", principal: null, truncated: false, next: null,
      entries: [{ decisionId: "d1", duration: "always", surface: "desktop", expiresAt: 5000, verified: false }] });
    expect(m.list).toHaveBeenCalledWith(expect.anything(), { tenantId: T, userId: U }, { after: "d0" });
    expect(m.epoch).toHaveBeenCalledWith(expect.anything(), T);
    expect(m.observe).not.toHaveBeenCalled();
    expect(m.approvals).not.toHaveBeenCalled();
  });

  it("returns the stored check binding of a verified entry from its own decision record", async () => {
    const entry = { decisionId: "d1", duration: "task", surface: "desktop", expiresAt: new Date(5000), verified: true,
      origin: "https://example.com", toolName: "browser.read", companyId: "co-1", agentId: "ag-1", runId: "run-1" };
    const gone = { ...entry, decisionId: "d2", duration: "always", runId: null };
    m.list.mockResolvedValue({ entries: [entry, gone], truncated: false, next: null });
    const actionHash = "v1:" + "a".repeat(64);
    m.approvals.mockResolvedValue([
      { id: "d1", actionHash, metadata: { scopedPermission: { authority: { ...authority, tenantId: T, userId: U },
        choice: { duration: "task", surface: "desktop", actionHash: "v1:" + "1".repeat(64), expiresAt: 5000 } } } },
    ]);
    const { entries } = await (await call("/list", {})).json();
    const { companyId: _c, agentId: _a, toolName: _t, origin: _o, ...stored } = authority;
    expect(entries[0].check).toEqual({ ...stored, actionHash });
    expect(entries[1].check).toBeNull();
    expect(m.approvals).toHaveBeenCalledWith({ where: { tenantId: T, decidedBy: U, id: { in: ["d1", "d2"] } },
      select: { id: true, actionHash: true, metadata: true } });
    // A record naming another user is never echoed.
    m.approvals.mockResolvedValue([{ id: "d1", actionHash, metadata: { scopedPermission: {
      authority: { ...authority, tenantId: T, userId: "other" }, choice: { duration: "task", surface: "desktop",
        actionHash: "v1:" + "1".repeat(64), expiresAt: 5000 } } } }]);
    expect((await (await call("/list", {})).json()).entries[0].check).toBeNull();
  });

  it("returns the current principal (role and revisions) for a run context", async () => {
    m.list.mockResolvedValue({ entries: [], truncated: false, next: null });
    m.observe.mockResolvedValue("rev-x");
    m.user.mockResolvedValue({ role: "ADMIN" });
    const res = await call("/list", { context: ctx });
    expect((await res.json()).principal).toEqual({ tenantId: T, userId: U, ...ctx, role: "ADMIN",
      authorizationRevision: "rev-x", policyRevision: "7" });
    expect(m.observe).toHaveBeenCalledWith(expect.anything(), { tenantId: T, userId: U, ...ctx });
    expect(m.user).toHaveBeenCalledWith({ where: { tenantId: T, id: U }, select: { role: true } });
    // Lock order: authority rows before the epoch row (no deadlock with writers).
    expect(m.observe.mock.invocationCallOrder[0]).toBeLessThan(m.epoch.mock.invocationCallOrder[0]!);
    m.observe.mockResolvedValue(null);
    expect((await (await call("/list", { context: ctx })).json()).principal).toBeNull();
  });

  it("fails rather than answering without an epoch", async () => {
    m.epoch.mockResolvedValue(null);
    m.list.mockResolvedValue({ entries: [], truncated: false, next: null });
    expect((await call("/list", {})).status).toBe(500);
  });

  it("checks with the identity from the token only", async () => {
    m.check.mockResolvedValue(true);
    const res = await call("/check", { decisionId: "d1", authority });
    expect(await res.json()).toEqual({ allowed: true, policyRevision: "7" });
    expect(m.check).toHaveBeenCalledWith(expect.anything(), { ...authority, tenantId: T, userId: U }, "d1");
    m.check.mockResolvedValue(false);
    expect(await (await call("/check", { decisionId: "d1", authority })).json()).toEqual({ allowed: false, policyRevision: "7" });
  });

  it("revokes only the caller's own decision and audits a revoke", async () => {
    m.revoke.mockResolvedValue(true);
    expect(await (await call("/revoke", { decisionId: "d1" })).json()).toEqual({ revoked: true, policyRevision: "7" });
    expect(m.revoke).toHaveBeenCalledWith(expect.anything(), { tenantId: T, userId: U }, "d1");
    expect(m.audit).toHaveBeenCalledWith({ select: { id: true }, data: { tenantId: T, actor: U,
      action: "site_permission.revoke", resource: "scoped_permission", resourceId: "d1" } });
    m.audit.mockReset();
    m.revoke.mockResolvedValue(false);
    expect(await (await call("/revoke", { decisionId: "d1" })).json()).toEqual({ revoked: false, policyRevision: "7" });
    expect(m.audit).not.toHaveBeenCalled();
  });
});
