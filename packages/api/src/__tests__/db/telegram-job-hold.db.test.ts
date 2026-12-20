/**
 * AJS-10 (BRA-413) — Telegram job authority on real Postgres (TEST_DATABASE_URL, else skip).
 * The authority transaction runs as the runtime role (aicos_app when TEST_RUNTIME_DATABASE_URL
 * is set) under tenant RLS and holds the sole company OWNER membership and user FOR SHARE from
 * consuming the event and consent until jobs/start answered: a concurrent demotion waits for
 * creation. Synthetic Telegram event, consent and start only; no route, bot or provider call.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, expect, it, describe } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

d("Telegram job authority holds company ownership through creation (real Postgres)", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  let mod: typeof import("../../modules/telegram/jobs");
  let lib: typeof import("../../lib/db");
  let ctx: typeof import("../../lib/tenant-context");
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    mod = await import("../../modules/telegram/jobs");
    lib = await import("../../lib/db");
    ctx = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
    await lib?.prisma.$disconnect();
  });

  async function seed() {
    const tenantId = randomUUID();
    const userId = randomUUID();
    const companyId = randomUUID();
    tenants.push(tenantId);
    await db.tenant.create({ data: { id: tenantId, name: "T-tg", slug: `t-tg-${tenantId.slice(0, 8)}`, plan: "INDIVIDUAL" } });
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "OWNER" } });
    await db.company.create({ data: { id: companyId, tenantId, name: "C", slug: `c-${companyId.slice(0, 8)}`, status: "ACTIVE",
      members: { create: { tenantId, userId, role: "OWNER" } } } });
    return { tenantId, userId, companyId };
  }

  function record(s: { tenantId: string; userId: string; companyId: string }, updateId: string) {
    const message = "Haftalık raporu hazırla";
    const phone = { tenantId: s.tenantId, userId: s.userId, sessionId: "phone-session" };
    const account = { botId: "1", senderId: "2", chatId: "2", bindingId: "link" };
    const target = { ...account, operation: "CREATE_JOB", companyId: s.companyId, taskId: "task", updateId };
    const valid = { expiresAt: new Date(Date.now() + 30_000), revokedAt: null, phone };
    return {
      event: { ...target, message, issuedAt: new Date(Date.now() - 1000), chatType: "private", verified: true },
      owner: { ...account, ...valid, verifiedAt: new Date(1) },
      consent: { ...target, ...valid, confirmed: true, confirmedAt: new Date(Date.now() - 500),
        messageDigest: createHash("sha256").update(message).digest("hex"), planHash: "v1:" + "a".repeat(64) },
    };
  }

  const demote = (s: { tenantId: string; userId: string; companyId: string }) =>
    db.companyMember.updateMany({ where: { tenantId: s.tenantId, companyId: s.companyId, userId: s.userId }, data: { role: "MEMBER" } });

  it("a concurrent demotion waits until jobs/start answered and the transaction committed", async () => {
    const s = await seed();
    const order: string[] = [];
    let demotion: Promise<unknown> | undefined;
    const source = {
      transaction: lib.tenantTx as never,
      take: async (_tx: unknown, tenantId: string, updateId: string) => tenantId === s.tenantId ? record(s, updateId) : null,
      start: async () => {
        demotion = demote(s).then(() => { order.push("demoted"); }, (error: unknown) => { order.push(`failed ${String(error)}`); });
        await new Promise(r => setTimeout(r, 400));
        order.push("created");
        return 201;
      },
    };
    const ok = await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(source, "update-1"));
    await demotion;
    expect(ok).toBe(true);
    // Without the held lock the demotion finishes within milliseconds, before "created".
    expect(order).toEqual(["created", "demoted"]);
    const member = await db.companyMember.findFirst({ where: { tenantId: s.tenantId, companyId: s.companyId, userId: s.userId } });
    expect(member?.role).toBe("MEMBER");
  });

  it("refuses before dispatch when the actor is no longer the company owner", async () => {
    const s = await seed();
    await demote(s);
    let started = 0;
    const source = {
      transaction: lib.tenantTx as never,
      take: async (_tx: unknown, _tenantId: string, updateId: string) => record(s, updateId),
      start: async () => { started++; return 201; },
    };
    expect(await ctx.runWithTenant(s.tenantId, () => mod.createTelegramJob(source, "update-2"))).toBe(false);
    expect(started).toBe(0);
  });

  it("refuses a company of another tenant before dispatch", async () => {
    const s = await seed();
    const other = await seed();
    let started = 0;
    const source = {
      transaction: lib.tenantTx as never,
      // Wrong-tenant fixture: the actor and company belong to `s`, the transaction to `other`.
      take: async (_tx: unknown, _tenantId: string, updateId: string) => {
        const r = record(s, updateId);
        for (const part of [r.owner, r.consent]) part.phone = { ...part.phone, tenantId: other.tenantId };
        return r;
      },
      start: async () => { started++; return 201; },
    };
    expect(await ctx.runWithTenant(other.tenantId, () => mod.createTelegramJob(source, "update-3"))).toBe(false);
    expect(started).toBe(0);
  });
});
