/** BRA-532 (SOH-11). Host composition: relayed desktop reader, membership hooks, sweep. Synthetic only. */
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync, statSync } from "node:fs";
import type { Server } from "node:http";
import { join as joinPath, relative } from "node:path";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const host = await import("../knowledge-selection-host");
const { createKnowledgeSelection } = await import("../knowledge-selection");

const own = { tenantId: "tenant-A", userId: "user-A" };
const other = { tenantId: "tenant-A", userId: "user-B" };
const actor = { ...own, companyId: "co-A" };
const join = (a: { tenantId: string; userId: string; companyId: string } = actor, v = "1") =>
  member.rows.set(`${a.tenantId}/${a.userId}/${a.companyId}`, v);
const run = <T>(fn: () => Promise<T>, tenantId = own.tenantId) => runWithTenant(tenantId, fn);
const DOC = "intro\nsynthetic fact";

let router = host.knowledgeSelectionHttpRouter();
let server: Server;
let base: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json({ limit: "1mb" }), (req, res, next) => router(req, res, next), errorHandler);
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No test port");
  base = `http://127.0.0.1:${address.port}`;
});
afterAll(() => new Promise<void>(resolve => server.close(() => resolve())));

beforeEach(() => {
  vi.stubEnv("KNOWLEDGE_SELECTION", "true");
  router = host.knowledgeSelectionHttpRouter();
  member.rows.clear();
  join();
  host.knowledgeSelection.revokeMember(own);
  host.knowledgeSelection.revokeMember(other);
  db.user.findFirst.mockReset();
  db.user.findFirst.mockImplementation(async ({ where }: { where: { id: string } }) =>
    ({ id: where.id, tenantId: own.tenantId, role: "MEMBER" }));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

const call = (method: string, path: string, body?: object, who = own) =>
  fetch(`${base}${path}`, {
    method,
    headers: { Authorization: `Bearer ${jwt.sign({ ...who, role: "MEMBER" }, key)}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
  });
const pick = async (content = DOC, who = own, companyId = "co-A") => {
  const issued = await call("POST", "/knowledge/selections/grants", { companyId, content }, who);
  if (issued.status !== 201) return null;
  const { grant } = await issued.json();
  const selected = await call("POST", "/knowledge/selections", { companyId, grant, content }, who);
  return selected.status === 201 ? (await selected.json()).documentId as string : null;
};
// content null: the desktop relays nothing (its reader returned null).
const ask = (documentId: string, content: string | null = DOC, who = own) =>
  call("POST", `/knowledge/selections/${documentId}/answer`, { companyId: "co-A", query: "fact", ...(content === null ? {} : { content }) }, who);

describe("relayed desktop picker contract", () => {
  it("issues, selects and answers from the text the desktop reader returned", async () => {
    const documentId = (await pick())!;
    expect(documentId).toMatch(/^[0-9a-f-]{36}$/);
    const answered = await ask(documentId);
    expect(answered.status).toBe(200);
    expect(answered.headers.get("cache-control")).toBe("private, no-store");
    expect(await answered.json()).toEqual({ text: "synthetic fact", citation: { documentId, line: 2 } });
    expect(await run(() => host.knowledgeSelection.list(own, "co-A"))).toEqual([{ documentId }]);
  });

  it("drops the selection for good when the desktop text changes or its read is missing", async () => {
    const changed = (await pick())!;
    expect((await ask(changed, "intro\nedited fact")).status).toBe(404);
    expect((await ask(changed)).status).toBe(404);
    const missing = (await pick())!;
    // Desktop permission lost: the #185 reader returned null, nothing is relayed.
    expect((await ask(missing, null)).status).toBe(404);
    expect((await ask(missing)).status).toBe(404);
    expect(await run(() => host.knowledgeSelection.list(own, "co-A"))).toEqual([]);
  });

  it("never accepts identity, oversized content or another user's selection", async () => {
    expect((await call("POST", "/knowledge/selections/grants", { companyId: "co-A", content: DOC, userId: "user-B" })).status).toBe(404);
    expect((await call("POST", "/knowledge/selections/grants", { companyId: "co-A", content: "x".repeat(65537) })).status).toBe(404);
    expect((await call("POST", "/knowledge/selections/grants", { companyId: "co-A" })).status).toBe(404);
    // Not a member of the company: no grant.
    expect(await pick(DOC, own, "co-Z")).toBeNull();
    const documentId = (await pick())!;
    join({ ...other, companyId: "co-A" });
    expect((await ask(documentId, DOC, other)).status).toBe(404);
    expect((await call("DELETE", `/knowledge/selections/${documentId}`, undefined, other)).status).toBe(404);
    // The owner's selection is untouched by the foreign attempts.
    expect((await ask(documentId)).status).toBe(200);
    // A grant issued for one user cannot be redeemed by another.
    const issued = await call("POST", "/knowledge/selections/grants", { companyId: "co-A", content: DOC });
    const { grant } = await issued.json();
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant, content: DOC }, other)).status).toBe(404);
  });

  it("is a uniform 404 before authentication while the flag is off", async () => {
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    expect((await fetch(`${base}/knowledge/selections/grants`, { method: "POST" })).status).toBe(404);
    expect((await call("POST", "/knowledge/selections/grants", { companyId: "co-A", content: DOC })).status).toBe(404);
    expect(db.user.findFirst).not.toHaveBeenCalled();
  });
});

describe("membership hooks", () => {
  it("revokeKnowledgeMember ends a member's selections in one company only", async () => {
    join({ ...actor, companyId: "co-B" });
    const a = (await pick())!;
    const b = (await pick(DOC, own, "co-B"))!;
    host.revokeKnowledgeMember(own, "co-A");
    expect((await ask(a)).status).toBe(404);
    expect(await run(() => host.knowledgeSelection.list(own, "co-B"))).toEqual([{ documentId: b }]);
    // Without a company (account erasure) everything of that user ends.
    host.revokeKnowledgeMember(own);
    expect(await run(() => host.knowledgeSelection.list(own, "co-B"))).toEqual([]);
  });

  it("revokeKnowledgeCompany ends every user's selections and grants in that company", async () => {
    join({ ...other, companyId: "co-A" });
    const mine = (await pick())!;
    const theirs = (await pick(DOC, other))!;
    const pending = await (await call("POST", "/knowledge/selections/grants", { companyId: "co-A", content: DOC })).json();
    host.revokeKnowledgeCompany("tenant-B", "co-A");
    expect((await ask(mine)).status).toBe(200);
    host.revokeKnowledgeCompany("tenant-A", "co-A");
    expect((await ask(mine)).status).toBe(404);
    expect((await ask(theirs, DOC, other)).status).toBe(404);
    expect((await call("POST", "/knowledge/selections", { companyId: "co-A", grant: pending.grant, content: DOC })).status).toBe(404);
  });

  it("hooks never throw into the membership transaction caller", () => {
    expect(() => host.revokeKnowledgeMember({ tenantId: "", userId: "" })).not.toThrow();
    expect(() => host.revokeKnowledgeCompany("", "")).not.toThrow();
  });
});

describe("in-process host and sweep", () => {
  const reader = (text: string | null = DOC) => {
    const controller = new AbortController();
    return { signal: controller.signal, read: vi.fn(async () => text), revoke: vi.fn(() => controller.abort()) };
  };

  it("issueKnowledgeGrant takes the #185 reader shape and revokes it on refusal", async () => {
    const ok = reader();
    expect(await run(() => host.issueKnowledgeGrant(actor, ok))).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(ok.revoke).not.toHaveBeenCalled();
    const refused = reader();
    expect(await run(() => host.issueKnowledgeGrant({ ...actor, companyId: "co-Z" }, refused))).toBeNull();
    expect(refused.revoke).toHaveBeenCalled();
  });

  it("the periodic sweep destroys everything when the flag is turned off without traffic", async () => {
    const documentId = (await pick())!;
    vi.useFakeTimers();
    const stop = host.startKnowledgeSelectionSweep(1_000);
    vi.stubEnv("KNOWLEDGE_SELECTION", "false");
    vi.advanceTimersByTime(1_000);
    expect(host.knowledgeSelection.tick()).toEqual({ grants: 0, selections: 0 });
    stop();
    vi.useRealTimers();
    vi.stubEnv("KNOWLEDGE_SELECTION", "true");
    expect((await ask(documentId)).status).toBe(404);
  });

  it("tick removes expired grants and selections", async () => {
    let t = 0;
    const selection = createKnowledgeSelection({ now: () => t });
    const source = { signal: new AbortController().signal, read: async () => DOC };
    await run(() => selection.issueGrant(actor, source));
    expect(selection.tick()).toEqual({ grants: 1, selections: 0 });
    t = 60_000;
    expect(selection.tick()).toEqual({ grants: 0, selections: 0 });
  });
});

// Every path that removes or downgrades a company membership, archives a
// company or erases a user must call a knowledge selection hook.
describe("membership change census", () => {
  const root = joinPath(__dirname, "../../..");
  const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const full = joinPath(dir, name);
    if (statSync(full).isDirectory()) return name === "__tests__" ? [] : files(full);
    return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : [];
  });
  const change = /companyMember\.(delete|deleteMany|update|updateMany)\(|tx\.user\.delete\(|status:\s*"ARCHIVED"/;
  it("finds a hook next to each change", () => {
    const hits = files(root).filter(f => change.test(readFileSync(f, "utf8")));
    const rel = hits.map(f => relative(root, f)).sort();
    expect(rel).toEqual(["modules/company/members.ts", "modules/company/router.ts", "modules/user/user.router.ts"]);
    for (const f of hits) expect(readFileSync(f, "utf8")).toMatch(/revokeKnowledge(Member|Company)\(/);
  });
});
