/**
 * OTO-02: an outside flow asks for an approval, on real Postgres, through the mounted routes and the one decision route.
 * The code under test runs on the runtime connection (aicos_app in the second pass); seeds and assertions use the owner.
 * Only the sign-in, the push service and the queue are stand-ins; no outside service is called.
 */
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

const { push, enqueue, counts } = vi.hoisted(() => ({ push: vi.fn(async () => {}), enqueue: vi.fn(async () => {}), counts: new Map<string, number>() }));
vi.mock("../../../middleware/auth", async () => {
  const { runWithTenant } = await import("../../../lib/tenant-context");
  return { authMiddleware: (req: any, res: any, next: any) => {
    const [tenantId, userId, role] = String(req.headers.authorization ?? "").split(" ");
    if (!tenantId) return res.status(401).json({ error: "unauthorized" });
    req.auth = { tenantId, userId, role };
    return runWithTenant(tenantId, async () => next());
  } };
});
vi.mock("../../../services/push", async (orig) => ({ ...await orig<object>(), notifyTenantUsers: push }));
vi.mock("../../pipeline/runner", async (orig) => ({ ...await orig<object>(), enqueueRun: enqueue }));
vi.mock("../../../lib/redis", async (orig) => {
  const real = await orig<{ redis: object }>();
  const redis = new Proxy(real.redis, { get: (t: any, k) => k === "incr" ? async (key: string) => { const n = (counts.get(key) ?? 0) + 1; counts.set(key, n); return n; }
    : k === "expire" ? async () => 1 : typeof t[k] === "function" ? t[k].bind(t) : t[k] });
  return { ...real, redis };
});

const woken = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/lock-wake", async (orig) => ({ ...await orig<object>(), wakeAfterClose: woken }));
bindEnvToTestDb();

type Reply = { status: number; body: any; headers: Headers; text: string };

describe.skipIf(!hasTestDb)("OTO-02 an outside flow asks for an approval (db)", () => {
  let db: PrismaClient, server: Server, base: string;
  let a: Seed, b: Seed, slug: string;
  let owner: string, stranger: string, ownerB: string;
  let conn: string, wide: string, connB: string;
  let secret: string;
  const mac = (key: string, time: string, body: string) => createHmac("sha256", key).update(`${time}.${body}`).digest("hex");

  const connection = async (tenantId: string, companyId: string | null, label = "Orders") => (await db.externalConnection.create({
    data: { tenantId, companyId, platform: "N8N", label, baseUrl: "https://flow.example.test", encryptedCredentials: "" } })).id;
  const http = async (method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await fetch(base + path, { method, body, headers });
    const text = await res.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, body: json, headers: res.headers, text };
  };
  type Over = { key?: string; source?: string; time?: string; slug?: string; raw?: string; sign?: string };
  const flow = (message: unknown, o: Over = {}) => {
    const body = o.raw ?? JSON.stringify(message), time = o.time ?? String(Date.now());
    return http("POST", `/hooks/outside/asks/${o.slug ?? slug}`, body, { "content-type": "application/json",
      "x-webhook-source": o.source ?? `flow:${conn}`, "x-webhook-timestamp": time, "x-webhook-signature": o.sign ?? mac(o.key ?? secret, time, body) });
  };
  const person = (method: string, path: string, body?: unknown, who = `${a.tenantId} ${owner} OWNER`) =>
    http(method, path, body === undefined ? undefined : JSON.stringify(body), { "content-type": "application/json", authorization: who });
  const grant = async (connectionId: string, companyId = a.companyId, who?: string) =>
    (await person("POST", `/api/external-connections/${connectionId}/asks`, { companyId }, who)).body.secret as string;
  const decide = (id: string, decision: string, extra: object = {}, who?: string) => person("POST", `/api/approvals/${id}/decide`, { decision, ...extra }, who);
  const cardOf = (request: string, tenantId = a.tenantId) => db.approval.findFirstOrThrow({ where: { tenantId, metadata: { path: ["outsideAsk", "request"], equals: request } }, include: { run: { include: { pipeline: true } } } });
  const asked = async (text = "Send invoice 1042?") => { const request = randomUUID(); const r = await flow({ op: "ask", request, text }); expect(r.status, r.text).toBe(201); return { request, r, card: await cardOf(request) }; };
  const status = async (request: string) => (await flow({ op: "answer", request })).body?.status;
  const asks = (tenantId = a.tenantId) => db.approval.count({ where: { tenantId, type: "OUTSIDE_ASK" } });

  beforeAll(async () => {
    process.env.OUTSIDE_APPROVAL_ASKS = "true";
    db = makeClient();
    a = await seedTenant(db, "oto02a"); b = await seedTenant(db, "oto02b");
    slug = (await db.company.findUniqueOrThrow({ where: { id: a.companyId } })).slug;
    [owner, stranger, ownerB] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, tenantId] of [[owner, a.tenantId], [stranger, a.tenantId], [ownerB, b.tenantId]] as const) {
      await db.user.create({ data: { id, tenantId, name: "Person", email: `${id}@example.test`, role: "OWNER" } });
    }
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: owner, role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: b.tenantId, companyId: b.companyId, userId: ownerB, role: "OWNER" } });
    const express = (await import("express")).default;
    const { outsideAskRouter } = await import("../outside-ask-routes");
    const { externalRouter } = await import("../router");
    const { approvalRouter } = await import("../../approval/router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use("/hooks/outside/asks", outsideAskRouter);
    app.use(express.json());
    app.use("/api/external-connections", externalRouter);
    app.use("/api/approvals", approvalRouter);
    app.use("/api/runs", (await import("../../run/router")).runRouter);
    app.use("/api/governance", (await import("../../governance/router")).governanceRouter);
    app.use((_req, res) => { res.status(404).json({ error: "none" }); });
    app.use(errorHandler);
    await new Promise<void>((ready) => { server = app.listen(0, "127.0.0.1", ready); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  beforeEach(async () => {
    counts.clear(); push.mockClear(); enqueue.mockClear();
    process.env.OUTSIDE_APPROVAL_ASKS = "true";
    conn = await connection(a.tenantId, a.companyId);
    wide = await connection(a.tenantId, null, "Everything");
    connB = await connection(b.tenantId, b.companyId);
    secret = await grant(conn);
  });
  afterEach(async () => { await db.externalConnection.deleteMany({ where: { tenantId: { in: [a.tenantId, b.tenantId] } } }); });
  afterAll(async () => {
    delete process.env.OUTSIDE_APPROVAL_ASKS;
    server?.close();
    await dropTenants(db, [a?.tenantId, b?.tenantId].filter(Boolean) as string[]);
    await db?.$disconnect();
  });

  it("asks, waits for the person and reads a signed yes that starts nothing", async () => {
    const { request, r, card } = await asked();
    expect(r.body).toEqual({ request, status: "waiting", expiresAt: card.expiresAt!.toISOString(), decidedAt: null });
    expect(r.headers.get("x-webhook-signature")).toBe(mac(secret, r.headers.get("x-webhook-timestamp")!, r.text));
    expect(card).toMatchObject({ type: "OUTSIDE_ASK", status: "PENDING", tenantId: a.tenantId, amountUsd: null });
    expect(card.run).toMatchObject({ status: "WAITING_APPROVAL", trigger: "outside", tenantId: a.tenantId, workspaceId: a.companyId });
    expect(card.run.pipeline).toMatchObject({ companyId: a.companyId, enabled: false, steps: [] });
    const listed = (await person("GET", "/api/approvals")).body.find((x: any) => x.id === card.id);
    expect(listed).toMatchObject({ type: "OUTSIDE_ASK", artifact: null, metadata: {}, outsideAsk: { program: "Orders", platform: "N8N", text: "Send invoice 1042?" } });
    expect(push).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(push.mock.calls)).not.toContain("1042");
    const yes = await decide(card.id, "APPROVED", { note: "a private word" });
    expect(yes.status, yes.text).toBe(200);
    const read = await flow({ op: "answer", request });
    expect(read.body).toEqual({ request, status: "approved", expiresAt: card.expiresAt!.toISOString(), decidedAt: expect.any(String) });
    expect(read.text).not.toContain(owner); expect(read.text).not.toContain("private");
    expect(await db.run.findUniqueOrThrow({ where: { id: card.runId } })).toMatchObject({ status: "COMPLETED" });
    expect(enqueue).not.toHaveBeenCalled();
    // Repeatable without a second effect.
    expect((await flow({ op: "answer", request })).body).toEqual(read.body);
    expect((await flow({ op: "ask", request, text: "Send invoice 1042?" })).body).toEqual(read.body);
    expect((await flow({ op: "withdraw", request })).body).toEqual(read.body);
    expect((await decide(card.id, "REJECTED")).status).toBe(409);
  });

  it("reads a no, an end of time and its own withdrawal, each as what it is", async () => {
    const no = await asked(), late = await asked(), back = await asked(), stopped = await asked();
    expect((await decide(no.card.id, "REJECTED", { reason: "a private reason" })).status).toBe(200);
    const read = await flow({ op: "answer", request: no.request });
    expect(read.body.status).toBe("refused"); expect(read.text).not.toContain("private");
    expect((await db.run.findUniqueOrThrow({ where: { id: no.card.runId } })).status).toBe("CANCELLED");

    await db.approval.update({ where: { id: late.card.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect(await status(late.request)).toBe("expired");
    expect((await decide(late.card.id, "APPROVED")).status).toBe(409);
    expect((await flow({ op: "withdraw", request: late.request })).body.status).toBe("expired");
    const { runApprovalExpiry } = await import("../../approval/expiry-cron");
    await runApprovalExpiry([a.tenantId, b.tenantId]);
    expect((await db.approval.findUniqueOrThrow({ where: { id: late.card.id } })).status).toBe("REJECTED");
    expect(await status(late.request)).toBe("expired");

    woken.mockClear();
    const w = await flow({ op: "withdraw", request: back.request });
    expect(w.body.status).toBe("withdrawn");
    expect((await flow({ op: "withdraw", request: back.request })).body).toEqual(w.body);
    expect(woken.mock.calls).toEqual([[a.tenantId]]); // the one that closed the card, not the one that found it closed
    expect((await db.run.findUniqueOrThrow({ where: { id: back.card.runId } })).status).toBe("CANCELLED");
    for (const answer of ["APPROVED", "REJECTED"]) expect(await decide(back.card.id, answer)).toMatchObject({ status: 409, body: { error: "Approval already decided", code: "APPROVAL_TAKEN_BACK" } });
    expect((await decide(no.card.id, "APPROVED")).body).toEqual({ error: "Approval already decided" }); // a person's no is no withdrawal
    expect(await status(back.request)).toBe("withdrawn");

    await db.approval.update({ where: { id: stopped.card.id }, data: { status: "REJECTED", decidedAt: new Date() } }); // as /stop
    expect(await status(stopped.request)).toBe("refused");
  });

  it("a yes whose person may no longer give it before the program had it is asked again; one the program had stays", async () => {
    const asker = randomUUID();
    await db.user.create({ data: { id: asker, tenantId: a.tenantId, name: "Person", email: `${asker}@example.test`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: asker, role: "MEMBER" } });
    const who = `${a.tenantId} ${asker} ADMIN`, text = "Send invoice 1042?";
    const had = await asked(), read = await asked(), again = await asked(), over = await asked(), back = await asked(), kept = await asked(), held = await asked(), heldBack = await asked();
    for (const x of [had, read, again, over, back, kept, held, heldBack]) expect((await decide(x.card.id, "APPROVED", { note: "a private word" }, who)).status).toBe(200);
    expect((await flow({ op: "withdraw", request: kept.request })).body.status).toBe("approved"); // told here for the first time
    expect(await status(had.request)).toBe("approved"); // the program has it: it may have acted on it
    await db.approval.update({ where: { id: over.card.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    await db.user.update({ where: { id: asker }, data: { role: "MEMBER" } });
    push.mockClear();

    // A Stop holds the company: nothing is asked until it is over.
    process.env.GOVERNANCE_SCOPE_STOP = "true";
    try {
      expect((await person("POST", "/api/governance/scope-stop", { scope: "company", id: a.companyId })).status).toBeLessThan(300);
      for (let i = 0; i < 2; i++) for (const x of [held, heldBack]) expect(await status(x.request)).toBe("waiting");
      expect((await flow({ op: "withdraw", request: heldBack.request })).body.status).toBe("withdrawn"); // one that waits can be taken back
      expect(push).not.toHaveBeenCalled();
      // The yes is over once it was seen to have fallen: the right that comes back during the Stop does not bring it back.
      await db.user.update({ where: { id: asker }, data: { role: "ADMIN" } });
      expect(await status(held.request)).toBe("waiting");
      await person("POST", "/api/governance/scope-stop/release", { scope: "company", id: a.companyId });
      expect(await status(heldBack.request)).toBe("withdrawn");
      expect(await status(held.request)).toBe("waiting");
      expect(push).toHaveBeenCalledTimes(1);
      await db.user.update({ where: { id: asker }, data: { role: "MEMBER" } });
    } finally { delete process.env.GOVERNANCE_SCOPE_STOP; }
    push.mockClear();

    for (const x of [had, kept]) expect(await status(x.request)).toBe("approved");
    for (let i = 0; i < 2; i++) expect((await flow({ op: "withdraw", request: back.request })).body.status).toBe("withdrawn");
    expect(push).not.toHaveBeenCalled();
    expect(await status(over.request)).toBe("expired"); // the end the ask had still holds
    // Both ways to read the answer, and many at once: one new card each.
    const first = await Promise.all(Array.from({ length: 4 }, () => status(read.request)));
    expect(first).toEqual(Array(4).fill("waiting"));
    expect((await flow({ op: "ask", request: again.request, text })).body).toMatchObject({ status: "waiting", decidedAt: null });
    expect(push).toHaveBeenCalledTimes(2);
    for (const x of [read, again]) {
      expect(await db.approval.findUniqueOrThrow({ where: { id: x.card.id } })).toMatchObject({ status: "EXPIRED", consumedAt: null, metadata: { closedBy: "system:right_lost" } });
      const cards = await db.approval.findMany({ where: { tenantId: a.tenantId, status: "PENDING", metadata: { path: ["outsideAsk", "request"], equals: x.request } } });
      expect(cards).toHaveLength(1);
      expect(cards[0]).toMatchObject({ description: x.card.description, expiresAt: x.card.expiresAt, metadata: { askedAgain: "approver_right_lost" } });
      expect(JSON.stringify(cards[0]!.metadata)).not.toContain("private");
    }
    // The right that comes back does not bring the old yes back; a new one of somebody who may counts.
    await db.user.update({ where: { id: asker }, data: { role: "ADMIN" } });
    expect(await status(read.request)).toBe("waiting");
    const card = await db.approval.findFirstOrThrow({ where: { tenantId: a.tenantId, status: "PENDING", metadata: { path: ["outsideAsk", "request"], equals: read.request } } });
    const said = await decide(card.id, "APPROVED");
    expect(said.status, said.text).toBe(200);
    expect(await status(read.request)).toBe("approved");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("refuses everything that is not signed by this connection's own credential, in one voice", async () => {
    const before = await asks();
    const ask = { op: "ask", request: "r", text: "t" };
    const other = await grant(wide);
    await db.company.update({ where: { id: b.companyId }, data: { config: { webhookSecret: "0".repeat(64) } } });
    const secretB = await grant(connB, b.companyId, `${b.tenantId} ${ownerB} OWNER`);
    const slugB = (await db.company.findUniqueOrThrow({ where: { id: b.companyId } })).slug;
    const time = String(Date.now()), body = JSON.stringify(ask);
    const bad: Array<[string, Over]> = [
      ["another key", { key: randomBytes(32).toString("hex") }],
      ["another connection's key", { key: other }],
      ["this key for another connection", { source: `flow:${wide}` }],
      ["another tenant's key", { key: secretB }],
      ["another tenant's company", { slug: slugB }],
      ["another tenant's connection", { source: `flow:${connB}`, key: secretB }],
      ["an unknown company", { slug: "nobody" }],
      ["an unknown connection", { source: `flow:${randomUUID()}` }],
      ["an intake source", { source: "github" }],
      ["no source", { source: "" }],
      ["an old time", { time: String(Date.now() - 6 * 60_000) }],
      ["a time ahead", { time: String(Date.now() + 6 * 60_000) }],
      ["a time in another form", { time: `${Date.now()}x` }],
      ["another body", { time, sign: mac(secret, time, body + " ") }],
      ["no signature", { sign: "" }],
    ];
    for (const [why, over] of bad) {
      const r = await flow(ask, over);
      expect([r.status, r.body?.error], why).toEqual([401, "Invalid webhook signature"]);
      expect(r.headers.get("x-webhook-signature"), why).toBeNull();
    }
    expect(await asks()).toBe(before); expect(await asks(b.tenantId)).toBe(0);
  });

  it("reads the connection, the company and the credential again for every call", async () => {
    const { request, card } = await asked();
    await db.externalConnection.update({ where: { id: conn }, data: { enabled: false } });
    expect((await flow({ op: "answer", request })).status).toBe(401);
    const off = await decide(card.id, "APPROVED");
    expect(off.status, off.text).toBe(409);
    expect((await db.approval.findUniqueOrThrow({ where: { id: card.id } })).status).toBe("PENDING"); // the claim went back
    await db.externalConnection.update({ where: { id: conn }, data: { enabled: true } });
    await db.company.update({ where: { id: a.companyId }, data: { status: "PAUSED" } });
    expect((await flow({ op: "answer", request })).status).toBe(401);
    await db.company.update({ where: { id: a.companyId }, data: { status: "ACTIVE" } });
    // A new credential takes the place of the old one; the open ask stays the connection's.
    const old = secret; secret = await grant(conn);
    expect((await flow({ op: "answer", request }, { key: old })).status).toBe(401);
    expect(await status(request)).toBe("waiting");
    expect((await person("POST", `/api/external-connections/${conn}/asks/revoke`, { companyId: a.companyId })).status).toBe(200);
    expect((await flow({ op: "answer", request })).status).toBe(401);
    expect((await decide(card.id, "APPROVED")).status).toBe(409);
    expect((await decide(card.id, "REJECTED")).status).toBe(200);
  });

  it("a yes needs the ask as it was asked and a run that still waits", async () => {
    const words = await asked(), who = await asked(), run = await asked(), moved = await asked();
    await db.approval.update({ where: { id: words.card.id }, data: { description: "Something else" } });
    const meta = who.card.metadata as any;
    await db.approval.update({ where: { id: who.card.id }, data: { metadata: { outsideAsk: { ...meta.outsideAsk, connectionId: wide } } } });
    await db.run.update({ where: { id: run.card.runId }, data: { status: "PAUSED" } });
    await db.approval.update({ where: { id: moved.card.id }, data: { actionHash: words.card.actionHash } });
    for (const { card } of [words, who, run, moved]) {
      expect((await decide(card.id, "APPROVED")).status).toBe(409);
      expect((await db.approval.findUniqueOrThrow({ where: { id: card.id } })).status).toBe("PENDING");
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("only who may decide decides: another tenant, a person outside the company and a viewer do not", async () => {
    const { request, card } = await asked();
    expect((await decide(card.id, "APPROVED", {}, `${b.tenantId} ${ownerB} OWNER`)).status).toBe(404);
    expect((await decide(card.id, "APPROVED", {}, `${a.tenantId} ${stranger} OWNER`)).status).toBe(404);
    expect((await decide(card.id, "APPROVED", {}, `${a.tenantId} ${owner} NOBODY`)).status).toBe(403);
    expect(await status(request)).toBe("waiting");
  });

  it("the credential is given, replaced and taken back only by a person of that company, and shown once", async () => {
    const path = `/api/external-connections/${conn}/asks`;
    expect((await person("POST", path, { companyId: a.companyId }, `${a.tenantId} ${stranger} OWNER`)).status).toBe(404);
    expect((await person("POST", path, { companyId: a.companyId }, `${b.tenantId} ${ownerB} OWNER`)).status).toBe(404);
    expect((await person("POST", path, { companyId: b.companyId })).status).toBe(404);
    expect((await person("POST", `/api/external-connections/${wide}/asks`, { companyId: b.companyId })).status).toBe(404);
    expect((await person("POST", path, { companyId: a.companyId }, `${a.tenantId} ${owner} MEMBER`)).status).toBe(403);
    expect((await http("GET", path)).status).toBe(401);
    const list = await person("GET", path);
    expect(list.body).toEqual({ source: `flow:${conn}`, companies: [{ companyId: a.companyId, name: "Co-oto02a", path: `/hooks/outside/asks/${slug}`, active: true, grantedAt: expect.any(String) }] });
    const kept = JSON.stringify([list.body, await db.company.findUniqueOrThrow({ where: { id: a.companyId } }), await db.activityLog.findMany({ where: { tenantId: a.tenantId } }),
      (await db.webhookCredential.findMany({ where: { companyId: a.companyId } })).map(({ epoch: _e, ...row }) => row)]);
    expect(kept).not.toContain(secret);
    expect(await db.activityLog.count({ where: { tenantId: a.tenantId, action: "external.asks.grant", resourceId: conn, actor: owner } })).toBe(1);
    expect((await person("POST", `${path}/revoke`, { companyId: a.companyId })).status).toBe(200);
    expect((await person("POST", `${path}/revoke`, { companyId: a.companyId })).status).toBe(404);
  });

  it.each(["true", "false"])("removing a connection takes back what it was given, in every company (asking switched on: %s)", async (on) => {
    const other = await db.company.create({ data: { tenantId: a.tenantId, name: "Second", slug: `second-${randomUUID()}` } });
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: other.id, userId: owner, role: "OWNER" } });
    await grant(wide); await grant(wide, other.id);
    const rows = (connectionId: string) => db.webhookCredential.findMany({ where: { tenantId: a.tenantId, slot: `flow:${connectionId}` } });
    expect(await rows(wide)).toHaveLength(2);
    process.env.OUTSIDE_APPROVAL_ASKS = on;
    expect((await person("DELETE", `/api/external-connections/${wide}`)).status).toBe(200);
    for (const row of await rows(wide)) expect(row).toMatchObject({ sealed: null, revokedBy: owner, revokedAt: expect.any(Date) });
    expect(await db.externalConnection.count({ where: { id: wide } })).toBe(0);
    expect((await rows(conn))[0]).toMatchObject({ sealed: expect.any(String), revokedAt: null });
    expect(await db.activityLog.count({ where: { tenantId: a.tenantId, resourceId: wide, action: "external.asks.revoke", actor: owner } })).toBe(2);
    expect(await db.activityLog.count({ where: { tenantId: a.tenantId, resourceId: wide, action: "external.disconnect", actor: owner } })).toBe(1);
  });

  it("a credential that is given while the connection goes away does not outlive it", async () => {
    for (let round = 0; round < 8; round++) {
      const going = await connection(a.tenantId, a.companyId, "Going");
      const [given, gone] = await Promise.all([person("POST", `/api/external-connections/${going}/asks`, { companyId: a.companyId }), person("DELETE", `/api/external-connections/${going}`)]);
      expect([201, 404, 409]).toContain(given.status);
      if (gone.status !== 200) { expect(gone.status, gone.text).toBe(409); expect((await person("DELETE", `/api/external-connections/${going}`)).status).toBe(200); }
      expect(await db.webhookCredential.count({ where: { slot: `flow:${going}`, revokedAt: null } })).toBe(0);
    }
  });

  it("one request is one ask, also when it comes many times at once; another text is refused", async () => {
    const request = randomUUID();
    const many = await Promise.all(Array.from({ length: 5 }, () => flow({ op: "ask", request, text: "Once?" })));
    expect(many.map((r) => r.status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(await db.run.count({ where: { tenantId: a.tenantId, idempotencyKey: { startsWith: `outside-ask:${conn}:` } } })).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect((await flow({ op: "ask", request, text: "Twice?" })).status).toBe(409);
    // The same words of another connection are another ask, and neither reads the other's.
    const key = await grant(wide);
    expect((await flow({ op: "answer", request }, { source: `flow:${wide}`, key })).status).toBe(404);
    expect((await flow({ op: "ask", request, text: "Twice?" }, { source: `flow:${wide}`, key })).status).toBe(201);
  });

  it("holds the limits of open asks and of one hour, also for many at once", async () => {
    const { MAX_OPEN, MAX_PER_HOUR } = await import("../outside-ask");
    for (let i = 0; i < MAX_OPEN - 2; i++) { counts.clear(); await asked(); }
    counts.clear();
    const rest = await Promise.all(Array.from({ length: 5 }, () => flow({ op: "ask", request: randomUUID(), text: "One more?" })));
    expect(rest.map((r) => r.status).sort()).toEqual([201, 201, 429, 429, 429]);
    const mine = { tenantId: a.tenantId, metadata: { path: ["outsideAsk", "connectionId"], equals: conn } };
    await db.approval.updateMany({ where: mine, data: { status: "REJECTED" } });
    const one = await db.approval.findFirstOrThrow({ where: mine });
    const { id: _i, nonce: _n, metadata, ...row } = one;
    await db.approval.createMany({ data: Array.from({ length: MAX_PER_HOUR - MAX_OPEN }, () => ({ ...row, metadata: metadata as object })) });
    expect((await flow({ op: "ask", request: randomUUID(), text: "One more?" })).status).toBe(429);
    await db.approval.updateMany({ where: mine, data: { createdAt: new Date(Date.now() - 61 * 60_000) } });
    expect((await flow({ op: "ask", request: randomUUID(), text: "One more?" })).status).toBe(201);
  }, 60_000);

  it("waits until a person decides when the program names no time (APPROVALS_WAIT)", async () => {
    process.env.APPROVALS_WAIT = "true";
    try {
      const { MAX_OPEN } = await import("../outside-ask");
      const { runApprovalExpiry } = await import("../../approval/expiry-cron");
      const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60_000);
      const yes = await asked(), no = await asked(), back = await asked();
      expect(yes.r.body).toEqual({ request: yes.request, status: "waiting", expiresAt: null, decidedAt: null });
      expect(yes.card).toMatchObject({ openEnded: true, expiresAt: null });
      // A time the program names is its own and ends the ask.
      const request = randomUUID();
      const timed = await flow({ op: "ask", request, text: "Until six?", expiresInSeconds: 600 });
      const own = await cardOf(request);
      expect(timed.body.expiresAt).toBe(own.expiresAt!.toISOString());
      expect(own.expiresAt!.getTime() - Date.now()).toBeLessThanOrEqual(600_000);
      await db.approval.updateMany({ where: { id: { in: [yes.card.id, no.card.id, back.card.id, own.id] } }, data: { createdAt: weekAgo } });
      await db.approval.update({ where: { id: own.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
      await runApprovalExpiry([a.tenantId, b.tenantId]);
      expect(await status(request)).toBe("expired");
      for (const r of [yes, no, back]) expect(await status(r.request)).toBe("waiting");
      expect((await flow({ op: "ask", request: yes.request, text: "Send invoice 1042?" })).body.status).toBe("waiting");

      expect(await decide(yes.card.id, "APPROVED")).toMatchObject({ status: 409, body: { code: "APPROVAL_OPEN_AGAIN" } });
      const opened = await person("POST", `/api/approvals/${yes.card.id}/open`, {});
      expect(opened.status, opened.text).toBe(200);
      const said = await decide(yes.card.id, "APPROVED", { window: opened.body.window });
      expect(said.status, said.text).toBe(200);
      expect((await flow({ op: "answer", request: yes.request })).body).toEqual({ request: yes.request, status: "approved", expiresAt: null, decidedAt: expect.any(String) });
      expect((await decide(no.card.id, "REJECTED")).status).toBe(200);
      expect(await status(no.request)).toBe("refused");
      expect((await flow({ op: "withdraw", request: back.request })).body.status).toBe("withdrawn");

      // The connection was edited: before the opening, and between the opening and the yes. Only a no is left, and it works.
      const edited = await asked(), late = await asked();
      expect(JSON.stringify((await person("GET", "/api/approvals")).body)).not.toContain("cb_");
      const seen = await person("POST", `/api/approvals/${late.card.id}/open`, {});
      expect(seen.body.window).toEqual(expect.any(String));
      const { connectionId } = (edited.card.metadata as any).outsideAsk;
      const { label } = await db.externalConnection.findUniqueOrThrow({ where: { id: connectionId } });
      await db.externalConnection.update({ where: { id: connectionId }, data: { label: "Other orders" } });
      expect((await person("POST", `/api/approvals/${edited.card.id}/open`, {})).body).toMatchObject({ window: null, blocked: "connection_changed" });
      expect(await decide(late.card.id, "APPROVED", { window: seen.body.window })).toMatchObject({ status: 409, body: { code: "APPROVAL_CHANGED" } });
      expect((await decide(edited.card.id, "APPROVED")).status).toBe(409);
      for (const { card, request } of [edited, late]) {
        expect((await decide(card.id, "REJECTED")).status).toBe(200);
        expect(await status(request)).toBe("refused");
      }
      await db.externalConnection.update({ where: { id: connectionId }, data: { label } });

      // What waits counts as open, however old it is.
      const { id: _i, nonce: _n, runId, metadata, ...row } = back.card;
      const { run: _r, ...plain } = row;
      await db.approval.createMany({ data: Array.from({ length: MAX_OPEN }, () => ({ ...plain, runId, status: "PENDING" as const, decidedAt: null, createdAt: weekAgo, metadata: metadata as object })) });
      expect((await flow({ op: "ask", request: randomUUID(), text: "One more?" })).status).toBe(429);
    } finally { delete process.env.APPROVALS_WAIT; }
  }, 60_000);

  it("limits the calls of one connection and of one address", async () => {
    const statuses = [];
    for (let i = 0; i < 61; i++) statuses.push((await flow({ op: "answer", request: "x" })).status);
    expect(statuses.filter((s) => s === 429)).toHaveLength(1);
    counts.clear();
    const { PER_ADDRESS } = await import("../outside-ask-routes");
    expect((await flow({ op: "answer", request: "x" }, { sign: "0" })).status).toBe(401);
    const address = [...counts.keys()].find((k) => k.includes(":ip:"))!;
    counts.set(address, PER_ADDRESS);
    expect((await flow({ op: "answer", request: "x" })).status).toBe(429);
  }, 60_000);

  it("takes only the three forms: nothing about a person, an address or a company in the body", async () => {
    const before = await asks();
    const ok = { op: "ask", request: "r", text: "t" };
    for (const bad of [{ ...ok, callbackUrl: "http://127.0.0.1/" }, { ...ok, userId: owner }, { ...ok, companyId: b.companyId }, { ...ok, op: "approve" }, { ...ok, text: "" }, { ...ok, text: " " },
      { ...ok, text: "a".repeat(1001) }, { ...ok, text: "\ud800" }, { ...ok, request: "" }, { ...ok, request: "a\nb" }, { ...ok, request: "a".repeat(201) },
      { ...ok, expiresInSeconds: 299 }, { ...ok, expiresInSeconds: 86_401 }, { ...ok, expiresInSeconds: 600.5 }, { op: "answer" }, [ok], null]) {
      expect((await flow(bad)).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await flow(null, { raw: "{" })).status).toBe(400);
    expect((await flow(null, { raw: JSON.stringify(ok).padEnd(20_000) })).status).toBe(413);
    expect((await flow({ op: "answer", request: "never asked" })).status).toBe(404);
    expect(await asks()).toBe(before);
  });

  it("a request key somebody else wrote is never read as an ask", async () => {
    const { request, card } = await asked();
    await db.approval.update({ where: { id: card.id }, data: { type: "SPEND" } });
    expect((await flow({ op: "answer", request })).status).toBe(404);
  });

  it("the run of an ask is never started, whatever became of the ask", async () => {
    const { request, card } = await asked();
    // Nor paused: a paused run takes no yes and has no way back.
    const pause = await person("POST", `/api/runs/${card.runId}/pause`);
    expect([pause.status, pause.text.includes("outside program")]).toEqual([409, true]);
    expect((await db.run.findUniqueOrThrow({ where: { id: card.runId } })).status).toBe("WAITING_APPROVAL");
    expect((await flow({ op: "withdraw", request })).body.status).toBe("withdrawn");
    expect((await db.run.findUniqueOrThrow({ where: { id: card.runId } })).status).toBe("CANCELLED");
    for (const status of ["PAUSED", "FAILED"] as const) {
      await db.run.update({ where: { id: card.runId }, data: { status, state: status } });
      for (const [way, body] of [["resume", {}], ["retry", {}], ["handoff", {}], ["continue", { provider: "OPENAI" }]] as const) {
        const r = await person("POST", `/api/runs/${card.runId}/${way}`, body);
        expect([r.status, r.text.includes("outside program")], `${status} ${way}: ${r.text}`).toEqual([409, true]);
      }
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a hard stop of the run is a no to the program", async () => {
    const { request, card } = await asked();
    const r = await person("POST", `/api/governance/hard-stop/${card.runId}`, {});
    expect(r.status, r.text).toBe(200);
    expect(await status(request)).toBe("refused");
  });

  it("a yes that was first stays a yes: the hard stop that waited for it changes nothing", async () => {
    const { request, card } = await asked(); let stop!: ReturnType<typeof person>;
    await db.$transaction(async tx => { // the yes, not committed yet when the stop looks at the run
      await tx.approval.updateMany({ where: { runId: card.runId }, data: { status: "APPROVED", decidedAt: new Date(), decidedBy: owner } });
      await tx.run.update({ where: { id: card.runId }, data: { status: "COMPLETED", state: "COMPLETED" } });
      stop = person("POST", `/api/governance/hard-stop/${card.runId}`, {});
      await vi.waitFor(async () => { // it waits for a lock of this transaction
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        expect(n).toBeGreaterThan(0);
      }, { timeout: 15_000 });
    }, { timeout: 20_000 });
    expect((await stop).status).toBe(400); // not in a stoppable state any more
    expect(await status(request)).toBe("approved");
    expect((await db.run.findUniqueOrThrow({ where: { id: card.runId } })).status).toBe("COMPLETED");
  });

  it("while a Stop holds the company nothing new is asked and nobody says yes", async () => {
    const { request, card } = await asked();
    process.env.GOVERNANCE_SCOPE_STOP = "true";
    try {
      const stop = await person("POST", "/api/governance/scope-stop", { scope: "company", id: a.companyId });
      expect(stop.status, stop.text).toBeLessThan(300);
      expect(await status(request)).toBe("refused");
      expect((await flow({ op: "ask", request: randomUUID(), text: "Now?" })).status).toBe(409);
      expect((await flow({ op: "ask", request, text: "Send invoice 1042?" })).body.status).toBe("refused"); // a known one is only read
      // One that slipped in beside the Stop.
      await db.run.update({ where: { id: card.runId }, data: { status: "WAITING_APPROVAL", state: null, completedAt: null } });
      await db.approval.update({ where: { id: card.id }, data: { status: "PENDING", decidedAt: null, decidedBy: null } });
      expect((await decide(card.id, "APPROVED")).status).toBe(409);
      expect(await status(request)).toBe("waiting");
    } finally {
      await person("POST", "/api/governance/scope-stop/release", { scope: "company", id: a.companyId });
      delete process.env.GOVERNANCE_SCOPE_STOP;
    }
  });

  it("only who may give the credential is shown its part", async () => {
    expect((await person("GET", "/api/external-connections")).body[0]).toHaveProperty("asks", true);
    expect((await person("GET", "/api/external-connections", undefined, `${a.tenantId} ${owner} MEMBER`)).body[0]).not.toHaveProperty("asks");
  });

  it("OFF: the addresses are not there, an open ask gets no yes, a no still works", async () => {
    const { request, card } = await asked();
    process.env.OUTSIDE_APPROVAL_ASKS = "false";
    const off = await flow({ op: "answer", request });
    expect([off.status, off.body]).toEqual([404, { error: "none" }]);
    expect((await person("GET", `/api/external-connections/${conn}/asks`)).status).toBe(404);
    expect((await person("POST", `/api/external-connections/${conn}/asks`, { companyId: a.companyId })).status).toBe(404);
    expect((await person("GET", "/api/external-connections")).body[0]).not.toHaveProperty("asks");
    expect((await decide(card.id, "APPROVED")).status).toBe(409);
    expect((await decide(card.id, "REJECTED")).status).toBe(200);
  });
});
