/** BRA-532 (SOH-11). Trusted selection grant and authenticated bridge, synthetic only. */
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../../../middleware/error";
import { runWithTenant } from "../../../lib/tenant-context";

const key = randomBytes(32).toString("hex");
const db = vi.hoisted(() => ({ user: { findFirst: vi.fn() } }));
const member = vi.hoisted(() => ({ rows: new Map<string, string>() }));
vi.mock("../../../config/env", () => ({ env: { JWT_SECRET: key, AUTH_COOKIE_MODE: false } }));
vi.mock("../../../lib/db", () => ({ prisma: db, tenantTx: async (fn: (tx: unknown) => unknown) => fn({}) }));
vi.mock("../../../lib/logger", () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../access", () => ({
  lockMembership: async (_tx: unknown, a: { tenantId: string; userId: string }, companyId: string) => {
    const v = member.rows.get(`${a.tenantId}/${a.userId}/${companyId}`);
    if (!v) throw new Error("Memory item not found");
    return { membershipId: "m", role: "OWNER", tenantRole: "ADMIN", authorityVersion: v };
  },
}));

const { createKnowledgeSelection } = await import("../knowledge-selection");
const { knowledgeSelectionRouter } = await import("../knowledge-selection-router");

const own = { tenantId: "tenant-A", userId: "user-A" };
const actor = { ...own, companyId: "co-A" };
const join = (a = actor, v = "1") => member.rows.set(`${a.tenantId}/${a.userId}/${a.companyId}`, v);
const source = (text = "intro\nsynthetic fact") => {
  const controller = new AbortController();
  return { controller, signal: controller.signal, read: vi.fn(async () => text) };
};

let selection = createKnowledgeSelection();
let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json(), (req, res, next) => knowledgeSelectionRouter(selection)(req, res, next), errorHandler);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
  vi.stubEnv("KNOWLEDGE_SELECTION", "true");
  member.rows.clear();
  join();
  selection = createKnowledgeSelection();
  db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: "MEMBER" });
});

const headersFor = (who = own) => ({
  Authorization: `Bearer ${jwt.sign({ ...who, role: "MEMBER" }, key)}`, "Content-Type": "application/json",
});
const call = (method: string, path: string, body?: object, who = own) =>
  fetch(`${base}${path}`, { method, headers: headersFor(who), body: body && JSON.stringify(body) });
const grant = (a = actor, s = source()) => runWithTenant(a.tenantId, () => selection.issueGrant(a, s));

describe("knowledge selection bridge", () => {
  it("is off by default and before authentication", async () => {
    vi.stubEnv("KNOWLEDGE_SELECTION", "");
    expect(await grant()).toBeNull();
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: "x".repeat(43) })).status).toBe(404);
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    const res = await fetch(`${base}/knowledge/selections`, { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("selects once with a host grant, answers with a citation and revokes", async () => {
    const doc = source();
    const token = (await grant(actor, doc))!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const selected = await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token });
    expect(selected.status).toBe(201);
    expect(selected.headers.get("cache-control")).toBe("private, no-store");
    const { documentId } = await selected.json();
    // Single use.
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token })).status).toBe(404);
    const answered = await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" });
    expect(await answered.json()).toEqual({ text: "synthetic fact", citation: { documentId, line: 2 } });
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "absent" })).status).toBe(404);
    expect((await call("DELETE", `/knowledge/selections/${documentId}`)).status).toBe(204);
    doc.read.mockClear();
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" })).status).toBe(404);
    expect(doc.read).not.toHaveBeenCalled();
  });

  it("never takes identity from the body or another user's grant or selection", async () => {
    const other = { tenantId: "tenant-A", userId: "user-B" };
    join({ ...other, companyId: "co-A" });
    const token = (await grant())!;
    // Another authenticated user cannot redeem it, and the attempt consumes it.
    db.user.findFirst.mockResolvedValue({ id: other.userId, tenantId: other.tenantId, role: "MEMBER" });
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token }, other)).status).toBe(404);
    db.user.findFirst.mockResolvedValue({ id: own.userId, tenantId: own.tenantId, role: "MEMBER" });
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: token })).status).toBe(404);
    // Extra identity fields are rejected outright.
    const fresh = (await grant())!;
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: fresh, userId: "user-B" })).status).toBe(404);
    // Company mismatch against the grant.
    join({ ...actor, companyId: "co-B" });
    const t2 = (await grant())!;
    expect((await call("POST", "/knowledge/selections", { companyId: "co-B", grant: t2 })).status).toBe(404);
    const t3 = (await grant())!;
    const { documentId } = await (await call("POST", "/knowledge/selections", { companyId: "co-A", grant: t3 })).json();
    db.user.findFirst.mockResolvedValue({ id: other.userId, tenantId: other.tenantId, role: "MEMBER" });
    expect((await call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact" }, other)).status).toBe(404);
    expect((await call("DELETE", `/knowledge/selections/${documentId}`, undefined, other)).status).toBe(404);
    expect(selection.list(own, "co-A")).toEqual([{ documentId }]);
    expect(selection.list(other, "co-A")).toEqual([]);
  });

  it("refuses a grant when membership changed between pick and select", async () => {
    const token = (await grant())!;
    join(actor, "2");
    expect(await runWithTenant(own.tenantId, () => selection.select(own, { companyId: "co-A", grant: token }))).toBeNull();
    const t2 = (await grant())!;
    member.rows.clear();
    expect(await runWithTenant(own.tenantId, () => selection.select(own, { companyId: "co-A", grant: t2 }))).toBeNull();
    expect(await grant()).toBeNull();
  });

  it("drops a selection once membership changes or is removed", async () => {
    const doc = source();
    const token = (await grant(actor, doc))!;
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: token })))!;
    const ask = () => run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }));
    expect(await ask()).not.toBeNull();
    join(actor, "2");
    expect(await ask()).toBeNull();
    expect(selection.list(own, "co-A")).toEqual([]);
    // Restoring the old version does not revive it.
    join(actor, "1");
    expect(await ask()).toBeNull();
  });

  it("expires grants and selections, caps per user and honours revokeMember", async () => {
    let t = 0;
    selection = createKnowledgeSelection({ now: () => t });
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const late = (await grant())!;
    t = 60_000;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: late }))).toBeNull();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const g = (await grant())!;
      ids.push((await run(() => selection.select(own, { companyId: "co-A", grant: g })))!.documentId);
    }
    const fifth = (await grant())!;
    expect(await run(() => selection.select(own, { companyId: "co-A", grant: fifth }))).toBeNull();
    expect(selection.revokeMember(own, "co-A")).toBe(4);
    expect(selection.list(own, "co-A")).toEqual([]);
    const g = (await grant())!;
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: g })))!;
    t += 30 * 60_000;
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    // Pending grants are capped too.
    for (let i = 0; i < 4; i++) expect(await grant()).not.toBeNull();
    expect(await grant()).toBeNull();
  });

  it("refuses an aborted source, a foreign tenant context and a disabled flag at answer time", async () => {
    const aborted = source();
    aborted.controller.abort();
    expect(await grant(actor, aborted)).toBeNull();
    expect(await runWithTenant("tenant-B", () => selection.issueGrant(actor, source()))).toBeNull();
    const token = (await grant())!;
    const run = <T>(fn: () => Promise<T>) => runWithTenant(own.tenantId, fn);
    const { documentId } = (await run(() => selection.select(own, { companyId: "co-A", grant: token })))!;
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId, query: "fact" }))).toBeNull();
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect(await run(() => selection.answer(own, { companyId: "co-A", documentId: randomUUID(), query: "fact" }))).toBeNull();
  });
});
