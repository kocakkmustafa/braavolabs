/**
 * EK4-04 (TEAM_SEATS): who approves a takeover starts work, so they need a Team seat, as with /runs/:id/continue. It is asked
 * before the decision is saved: the card stays open for somebody with a seat. Real routes, real PostgreSQL; the queue is a spy.
 * Run it as the schema owner and again with TEST_RUNTIME_DATABASE_URL (aicos_app).
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, buyTeam, dropTenants, hasTestDb, makeClient, moveSeats, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const add = vi.hoisted(() => vi.fn(async () => ({ id: "job" })));
vi.mock("../../lib/queue", () => ({
  runQueue: { add, getJob: vi.fn(async () => null) }, createWorker: vi.fn(), closeWorkers: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
vi.mock("../../lib/redis", () => ({ redis: { set: async () => "OK" } }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined), notifyUser: vi.fn(async () => undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => undefined) }));

const noSeat = { status: 403, body: { code: "SEAT_REQUIRED", error: "You need a seat in this team to start work. Ask a workspace admin for one." } };

describe.skipIf(!hasTestDb)("a seat for approving a takeover (Postgres)", () => {
  let db: PrismaClient, seed: Seed, server: Server, base: string;
  /** Three administrators; `none` has no seat. */
  let boss: string, second: string, none: string;
  const tenants: string[] = [];
  const ended = new Date(Date.now() - 3_600_000);

  const post = async (userId: string, path: string, body: unknown) => {
    const r = await fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const yes = (userId: string, id: string, more: object = {}) => post(userId, `/approvals/${id}/decide`, { decision: "APPROVED", ...more });
  const seat = (action: "assign" | "revoke", userId: string) => moveSeats({ tenantId: seed.tenantId, userId: boss }, [action, userId]);

  /** A failed run and the open offer to go on with another model. */
  async function offer(data: object = {}) {
    const run = await db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId,
      status: "FAILED", state: "FAILED", completedAt: ended } });
    const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId: run.id, stepIndex: 0, checkpoint: { messages: [], turn: 0 },
      reason: "PROVIDER_FAILOVER", status: "OPEN", fromProvider: "ANTHROPIC", fromModel: "m" } });
    const card = await db.approval.create({ data: { tenantId: seed.tenantId, runId: run.id, type: "HANDOFF", status: "PENDING",
      description: "Go on elsewhere", metadata: { handoffId: ledger.id, suggestedProvider: "OPENAI", suggestedModel: "m2" }, ...data } });
    const now = async () => ({
      card: await db.approval.findUniqueOrThrow({ where: { id: card.id } }),
      run: await db.run.findUniqueOrThrow({ where: { id: run.id }, select: { status: true, state: true, completedAt: true } }),
      ledger: await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } }),
      log: await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: { in: [card.id, run.id] } } }),
    });
    return { id: card.id, runId: run.id, now };
  }
  const started = { card: { status: "APPROVED" }, run: { status: "RUNNING" }, ledger: { status: "CLAIMED", toProvider: "OPENAI" } };

  beforeAll(async () => {
    db = makeClient();
    const { approvalRouter } = await import("../../modules/approval/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express().use(express.json()).use("/approvals", approvalRouter).use("/runs", runRouter).use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }, 120_000);
  beforeEach(async () => {
    add.mockReset().mockResolvedValue({ id: "job" });
    vi.stubEnv("TEAM_SEATS", "true");
    vi.stubEnv("JOB_STATE_DUAL_WRITE", "true");
    seed = await seedTenant(db, "takeover");
    tenants.push(seed.tenantId);
    [boss, second, none] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [i, id] of [boss, second, none].entries()) {
      await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role: "ADMIN", emailVerifiedAt: new Date(),
        createdAt: new Date(Date.now() - 60_000 + i * 1000) } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
    }
    await buyTeam(db, seed.tenantId, 2);
  });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    server?.close();
    await dropTenants(db, tenants);
    await db?.$disconnect();
  });

  it.each(["true", "false"])("without a seat nothing is saved and the card stays; who has one takes over (state machine %s)", async (dual) => {
    vi.stubEnv("JOB_STATE_DUAL_WRITE", dual);
    const o = await offer();
    const before = await o.now();
    expect(await yes(none, o.id, { note: "go on" })).toMatchObject(noSeat);
    expect(await o.now()).toEqual(before);
    expect(add).not.toHaveBeenCalled();
    expect(await yes(second, o.id)).toMatchObject({ status: 200, body: { success: true, decision: "APPROVED" } });
    expect(await o.now()).toMatchObject({ ...started, card: { status: "APPROVED", decidedBy: second } });
    if (dual === "true") expect((await o.now()).run.completedAt).toBeNull(); // the end of the failed try goes
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("a no to the takeover, and a yes to any other card, need no seat", async () => {
    const o = await offer();
    expect((await post(none, `/approvals/${o.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
    expect(await o.now()).toMatchObject({ card: { status: "REJECTED", decidedBy: none }, run: { status: "FAILED" }, ledger: { status: "CANCELLED" } });
    for (const type of ["SPEND", "INPUT"] as const) {
      const run = await db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" } });
      const card = await db.approval.create({ data: { tenantId: seed.tenantId, runId: run.id, type, status: "PENDING", description: "Send the note" } });
      expect((await yes(none, card.id, { note: "yes" })).status, type).toBe(200);
    }
  });

  it("a waiting card (APPROVALS_WAIT): the seat is asked at the yes, also when it was taken away after the opening", async () => {
    vi.stubEnv("APPROVALS_WAIT", "true");
    const o = await offer({ openEnded: true });
    const opened = (await post(second, `/approvals/${o.id}/open`, {})).body;
    expect(opened).toMatchObject({ window: expect.any(String), changed: false });
    await seat("revoke", second);
    await seat("assign", none);
    const before = await o.now();
    expect(await yes(second, o.id, { window: opened.window })).toMatchObject(noSeat);
    expect(await yes(second, o.id)).toMatchObject(noSeat); // an older client, without the window
    expect(await o.now()).toEqual(before);
    // The window is for one person: it does not carry the yes of the one who has the seat now.
    expect(await yes(none, o.id, { window: opened.window })).toMatchObject({ status: 409, body: { code: "APPROVAL_CHANGED" } });
    const mine = (await post(none, `/approvals/${o.id}/open`, {})).body;
    expect((await yes(none, o.id, { window: mine.window })).status).toBe(200);
    expect(await o.now()).toMatchObject(started);
  });

  it("the seat is taken away while the decision waits for the card: it is asked under the lock", async () => {
    const o = await offer();
    const before = await o.now();
    let answer!: ReturnType<typeof yes>;
    await db.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<[{ pid: number }]>`SELECT pg_backend_pid() AS pid FROM approvals WHERE id = ${o.id} FOR UPDATE`;
      answer = yes(second, o.id);
      await vi.waitFor(async () => {
        const [{ waiting }] = await db.$queryRaw<[{ waiting: boolean }]>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE ${pid}::int = ANY(pg_blocking_pids(pid))) AS waiting`; // this request, held by this very lock
        expect(waiting).toBe(true);
      }, { timeout: 10_000, interval: 25 });
      await seat("revoke", second);
    }, { timeout: 20_000 });
    expect(await answer).toMatchObject(noSeat);
    expect(await o.now()).toEqual(before);
  });

  it("two people at the same moment: the one with a seat takes over, whoever comes first; of two with a seat one does", async () => {
    for (let i = 0; i < 4; i++) {
      const o = await offer();
      const pair = i % 2 ? [none, second] : [second, none];
      const answers = await Promise.all(pair.map(async (who) => ({ who, ...await yes(who, o.id) })));
      expect(answers.find((a) => a.who === second)).toMatchObject({ status: 200 });
      // After the other one's yes the card is decided; before it the seat is missing.
      expect([403, 409]).toContain(answers.find((a) => a.who === none)!.status);
      expect(await o.now()).toMatchObject({ ...started, card: { decidedBy: second } });
    }
    add.mockClear();
    const o = await offer();
    expect((await Promise.all([yes(boss, o.id), yes(second, o.id)])).map((a) => a.status).sort()).toEqual([200, 409]);
    expect(add).toHaveBeenCalledTimes(1);
  });

  it("the signed yes of a computer that was refused stays good for this card and this person only", async () => {
    for (const name of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT"]) vi.stubEnv(name, "true");
    const { computerIdFor, statement } = await import("../../modules/run/executor-contract");
    const { enrollExecutor } = await import("../../modules/run/executor-dispatch");
    const { decisionClientStatement } = await import("../../modules/approval/decision-client");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const actor = { tenantId: seed.tenantId, userId: none };
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", pair.publicKey)).toString("hex");
    const sign = async (text: string) => Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey,
      new TextEncoder().encode(text))).toString("base64url");
    const me = { computerId: computerIdFor(actor, publicKey), keyId: "desk" };
    const enroll = { ...me, publicKey, issuedAtMs: Date.now() };
    const signature = await sign(statement.enroll(actor, enroll));
    expect(await runWithTenant(seed.tenantId, () => enrollExecutor(actor, { ...enroll, signature }))).toBeTruthy();

    const o = await offer();
    const other = await offer();
    const proof = { channel: "cli" as const, ...me, issuedAtMs: Date.now() };
    const client = { ...proof, signature: await sign(decisionClientStatement(actor, { id: o.id, actionHash: null }, "APPROVED", proof)) };
    const before = [await o.now(), await other.now()];
    expect(await yes(none, o.id, { client })).toMatchObject(noSeat);
    const unverified = { status: 409, body: { error: "Decision client not verified" } };
    expect(await yes(none, other.id, { client })).toMatchObject(unverified);
    expect(await yes(second, o.id, { client })).toMatchObject(unverified);
    expect(await post(none, `/approvals/${o.id}/decide`, { decision: "REJECTED", client })).toMatchObject(unverified);
    expect([await o.now(), await other.now()]).toEqual(before);
    await seat("revoke", second);
    await seat("assign", none);
    expect((await yes(none, o.id, { client })).status).toBe(200);
    expect(await o.now()).toMatchObject({ ...started, card: { decidedBy: none, decidedChannel: "cli", decidedClientId: me.computerId } });
    expect((await yes(none, o.id, { client })).status).toBe(409); // decided: it is spent
  });

  it("no job could be made: the start is undone with the end it had, and going on again asks for the seat", async () => {
    const o = await offer();
    add.mockRejectedValue(new Error("queue down"));
    expect(await yes(second, o.id)).toMatchObject({ status: 200, body: { claimFailed: true } });
    expect(await o.now()).toMatchObject({ card: { status: "APPROVED" }, run: { status: "FAILED", state: "FAILED", completedAt: ended }, ledger: { status: "OPEN" } });
    add.mockResolvedValue({ id: "job" });
    expect(await post(none, `/runs/${o.runId}/continue`, { provider: "OPENAI", model: "m2" })).toMatchObject(noSeat);
    expect(await o.now()).toMatchObject({ run: { status: "FAILED" }, ledger: { status: "OPEN" } });
  });

  it("another customer is not asked for a seat: the card does not exist for them", async () => {
    const o = await offer();
    const mine = seed;
    seed = await seedTenant(db, "stranger");
    tenants.push(seed.tenantId);
    const stranger = randomUUID();
    await db.user.create({ data: { id: stranger, tenantId: seed.tenantId, email: `${stranger}@example.invalid`, role: "ADMIN" } });
    expect((await yes(stranger, o.id)).status).toBe(404);
    seed = mine;
    expect((await o.now()).card.status).toBe("PENDING");
  });

  it("switched off: nobody is asked for a seat", async () => {
    vi.stubEnv("TEAM_SEATS", "");
    const o = await offer();
    expect((await yes(none, o.id)).status).toBe(200);
    expect(await o.now()).toMatchObject(started);
  });
});
