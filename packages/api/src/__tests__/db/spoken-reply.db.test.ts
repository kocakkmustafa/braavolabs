/**
 * EK4-05: an answer given on a question's notification (WATCH_REPLY) goes through POST /approvals/:id/decide with `reply: true`.
 * On a real Postgres, also under the restricted runtime role: it answers exactly the question it names, once, and can
 * approve nothing else. Skips unless TEST_DATABASE_URL is set.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const enqueueRun = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun, registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void>;

(hasTestDb ? describe : describe.skip)("an answer on the notification", () => {
  let db: PrismaClient;
  let seed: Seed, other: Seed;
  const userId = randomUUID(), otherUser = randomUUID();
  let handler: Handler;

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "reply");
    other = await seedTenant(db, "reply-o");
    for (const [s, id] of [[seed, userId], [other, otherUser]] as const) {
      await db.user.create({ data: { id, tenantId: s.tenantId, email: `${id}@example.invalid`, role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId: id, role: "MEMBER" } });
    }
    const { approvalRouter } = await import("../../modules/approval/router");
    const stack = (approvalRouter as Router as unknown as { stack: { route?: { path: string; stack: { handle: Handler }[] } }[] }).stack;
    handler = stack.find(l => l.route?.path === "/:id/decide")!.route!.stack.at(-1)!.handle;
  });
  beforeEach(() => { vi.stubEnv("WATCH_REPLY", "true"); enqueueRun.mockReset().mockResolvedValue(undefined); });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => { await dropTenants(db, [seed.tenantId, other.tenantId]); await db.$disconnect(); });

  const ask = async (type: "INPUT" | "SPEND" = "INPUT", metadata: object = { toolName: "ask_user", question: "Synthetic?" }) => {
    const runId = await seedRun(db, seed, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    return db.approval.create({ data: { runId, tenantId: seed.tenantId, type, status: "PENDING", description: "Synthetic?", metadata } });
  };
  const decide = async (id: string, body: object, s = seed, uid = userId) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    let status = 200;
    const res = { status(c: number) { status = c; return res; }, json() { return res; } };
    await runWithTenant(s.tenantId, () => handler({ params: { id }, body, query: {}, auth: { tenantId: s.tenantId, userId: uid, role: "ADMIN" } }, res,
      e => { status = (e as { statusCode?: number })?.statusCode ?? ((e as { name?: string })?.name === "ZodError" ? 400 : 500); }));
    return status;
  };
  const answer = { decision: "APPROVED", note: "Use the blue one", reply: true };
  const status = async (id: string) => (await db.approval.findUniqueOrThrow({ where: { id } })).status;

  it("answers the question it names, once", async () => {
    const question = await ask(), neighbour = await ask();
    expect(await decide(question.id, answer)).toBe(200);
    const row = await db.approval.findUniqueOrThrow({ where: { id: question.id } });
    expect(row).toMatchObject({ status: "APPROVED", decidedBy: userId });
    expect(JSON.stringify(row.metadata)).toContain("Use the blue one");
    expect(await status(neighbour.id)).toBe("PENDING");
    expect(await decide(question.id, { ...answer, note: "Another one" })).toBe(409);
    expect(JSON.stringify((await db.approval.findUniqueOrThrow({ where: { id: question.id } })).metadata)).not.toContain("Another one");
    expect(enqueueRun).toHaveBeenCalledOnce();
  });

  it("two answers at the same moment: one counts", async () => {
    const question = await ask();
    expect((await Promise.all([decide(question.id, answer), decide(question.id, answer)])).sort()).toEqual([200, 409]);
    expect(enqueueRun).toHaveBeenCalledOnce();
  });

  it("approves nothing: a spend, a site permission, a refusal, an empty answer, a second meaning", async () => {
    const spend = await ask("SPEND"), site = await ask("INPUT", { scopedPermissionQuestion: {} }), question = await ask();
    for (const id of [spend.id, site.id]) expect(await decide(id, answer)).toBe(400);
    for (const change of [{ decision: "REJECTED" }, { note: "  " }, { note: undefined }, { reason: "x" }, { client: {} }, { reply: false }]) {
      expect(await decide(question.id, { ...answer, ...change })).toBe(400);
    }
    for (const id of [spend.id, site.id, question.id]) expect(await status(id)).toBe("PENDING");
    expect(enqueueRun).not.toHaveBeenCalled();
  });

  it("is refused for another customer and with the switch off, where the plain answer still works", async () => {
    const question = await ask();
    expect(await decide(question.id, answer, other, otherUser)).toBe(404);
    for (const off of ["false", "1", ""]) {
      vi.stubEnv("WATCH_REPLY", off);
      expect(await decide(question.id, answer)).toBe(400);
    }
    expect(await status(question.id)).toBe("PENDING");
    expect(await decide(question.id, { decision: "APPROVED", note: "Plain" })).toBe(200);
  });

  it("gives the whole question and its id only to people who may answer it, with the switch on and when it fits", async () => {
    const { questionReply } = await import("../../modules/approval/spoken-reply");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const member = randomUUID(), outsider = randomUUID();
    await db.user.create({ data: { id: member, tenantId: seed.tenantId, email: `${member}@example.invalid`, role: "MEMBER" } });
    await db.user.create({ data: { id: outsider, tenantId: seed.tenantId, email: `${outsider}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: member, role: "MEMBER" } });
    const { runId } = await ask();
    const text = "x".repeat(400);
    const full = (question: string, tenantId = seed.tenantId) => runWithTenant(tenantId, () => questionReply(tenantId, runId, question, "q1"));
    expect(await full(text)).toEqual({ userIds: [userId], body: text, link: { question: "q1" } });
    expect((await full(text, other.tenantId))?.userIds).toEqual([]);
    for (const question of [text + "x", "  "]) expect(await full(question)).toBeUndefined();
    vi.stubEnv("WATCH_REPLY", "false");
    expect(await full(text)).toBeUndefined();
  });
});
