import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// Shared schema batch 4: the parts that need the real restricted pairing executor
// (aicos_pairing login, session_user checks) or two concurrent transactions.
// Pairing facts are seeded as the owner with triggers off; nothing else is faked.
// Everything provable under one role is in packages/db/tests/rls/50_schema_batch_4.test.sql.
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
const hex = () => (randomUUID() + randomUUID()).replace(/-/g, "");

describe.skipIf(!hasTestDb || !pairingUrl)("schema batch 4 as the pairing executor", () => {
  const db = makeClient();
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } }, transactionOptions: { maxWait: 15_000, timeout: 25_000 } });
  const tenants: string[] = [];
  type Seed = Awaited<ReturnType<typeof seed>>;

  const bound = <T,>(tenantId: string, action: (tx: Tx) => Promise<T>) => pairing.$transaction(async tx => {
    const [row] = await tx.$queryRaw<{ ok: boolean }[]>`
      SELECT session_user = 'aicos_pairing' AND set_config('app.tenant_id', ${tenantId}, true) = ${tenantId} AS ok`;
    if (!row?.ok) throw new Error("not the pairing executor");
    return action(tx);
  });

  async function seed() {
    const base = await seedTenant(db, "sb4");
    const { tenantId, companyId, pipelineId } = base;
    tenants.push(tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId, companyId, userId } });
    const runId = await seedRun(db, base, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId, workspaceId: companyId } });
    const owner = "ps-o-" + randomUUID(), phone = "ps-f-" + randomUUID();
    const key = "04" + hex() + hex(), delegation = hex(), challenge = hex();
    const device = "phone:" + randomUUID(), keyRef = "key:" + randomUUID();
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${owner}, ${tenantId}, ${userId}, 'owner', now() - interval '5 minutes', now() + interval '1 hour'),
        (${phone}, ${tenantId}, ${userId}, 'phone', now() - interval '5 minutes', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO pairing_intents (id, tenant_id, user_id, session_id, phone_session, device_id, key_id, public_key,
        challenge_hash, created_at, decision, claimed_at)
        VALUES (${delegation}, ${tenantId}, ${userId}, ${owner}, ${phone}, ${device}, ${keyRef}, ${key}, ${challenge},
        now() - interval '5 minutes', 'APPROVE', now() - interval '5 minutes')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id)
        VALUES (${key}, ${tenantId}, ${userId}, ${owner}, ${phone}, ${challenge}, ${device}, ${keyRef},
        now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', ${delegation})`,
    ]);
    return { ...base, userId, runId, owner, phone, key, device, keyRef, pipelineId };
  }

  /** One claimed, queued delivery on its own relay session. `review` gets the ids the phone will sign. */
  async function deliver(s: Seed, review?: (d: { relay: string; action: string; task: string }) => unknown) {
    const d = { id: "p16_" + randomUUID(), relay: randomUUID(), action: randomUUID(), task: randomUUID(),
      nonce: hex().slice(0, 32), hash: "v1:" + hex(), expires: new Date(Date.now() + 240_000) };
    const json = JSON.stringify(review ? review(d) : { toolName: "test" });
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO approvals (id, run_id, description, type, tenant_id, action_hash, nonce, expires_at, created_at)
        VALUES (${d.id}, ${s.runId}, 'fixture', 'SPEND', ${s.tenantId}, ${d.hash}, ${d.nonce}, ${d.expires}::timestamptz AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
      db.$executeRaw`INSERT INTO paired_approvals (approval_id, tenant_id, company_id, pipeline_id, run_id, recipient_user_id,
        owner_session_id, phone_session_id, public_key, surface, relay_session_id, local_action_id, local_task_id, action_hash,
        expires_at, claimed_at, review_json)
        VALUES (${d.id}, ${s.tenantId}, ${s.companyId}, ${s.pipelineId}, ${s.runId}, ${s.userId}, ${s.owner}, ${s.phone}, ${s.key},
        'cli', ${d.relay}, ${d.action}, ${d.task}, ${d.hash}, ${d.expires}, now() - interval '3 minutes', ${json})`,
      db.$executeRaw`INSERT INTO paired_outbox (approval_id, tenant_id, device_id, key_id) VALUES (${d.id}, ${s.tenantId}, ${s.device}, ${s.keyRef})`,
    ]);
    return { ...d, json };
  }
  type Delivery = Awaited<ReturnType<typeof deliver>>;

  const decide = async (s: Seed, d: Delivery, choice: "APPROVED" | "REJECTED", nonce = d.nonce) => {
    const [r] = await bound(s.tenantId, tx => tx.$queryRaw<{ ok: boolean }[]>`SELECT commit_signed_paired_decision(${d.id}, ${s.tenantId},
      ${s.userId}, ${s.owner}, ${s.phone}, ${s.key}, ${s.device}, ${s.keyRef}, ${d.action}, ${d.hash}, ${nonce},
      ${BigInt(d.expires.getTime())}, ${choice}) AS ok`);
    return r!.ok;
  };
  const endHost = async (s: Seed, d: Delivery, over: Partial<{ bind: string; tenant: string; user: string }> = {}) => {
    const [r] = await bound(over.bind ?? s.tenantId, tx => tx.$queryRaw<{ ok: boolean }[]>`
      SELECT end_paired_delivery(${d.id}, ${over.tenant ?? s.tenantId}, ${over.user ?? s.userId}) AS ok`);
    return r!.ok;
  };
  const stop = async (s: Seed, d: Delivery) => {
    const [r] = await bound(s.tenantId, tx => tx.$queryRaw<{ id: string | null }[]>`SELECT commit_signed_paired_stop(${s.tenantId}, ${s.userId},
      ${s.owner}, ${s.phone}, ${s.key}, ${s.device}, ${s.keyRef}, ${s.runId}, ${d.relay}, ${hex().slice(0, 32)},
      ${BigInt(Date.now() + 60_000)})::text AS id`);
    return r!.id !== null;
  };
  const row = (d: Delivery) => db.pairedApproval.findUniqueOrThrow({ where: { approvalId: d.id }, select: { revokedAt: true, hostEndedAt: true } });

  let s: Seed;
  beforeAll(async () => { s = await seed(); });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), pairing.$disconnect()]);
  });

  it("ONY-06: a committed phone decision carries channel and device, a refused one neither", async () => {
    for (const choice of ["APPROVED", "REJECTED"] as const) {
      const d = await deliver(s);
      const read = () => db.approval.findUniqueOrThrow({ where: { id: d.id },
        select: { status: true, decidedBy: true, decidedChannel: true, decidedClientId: true } });
      expect(await decide(s, d, choice, "x".repeat(32))).toBe(false);
      expect(await read()).toEqual({ status: "PENDING", decidedBy: null, decidedChannel: null, decidedClientId: null });
      expect(await decide(s, d, choice)).toBe(true);
      expect(await read()).toEqual({ status: choice, decidedBy: s.userId, decidedChannel: "phone", decidedClientId: s.device });
      expect(await decide(s, d, choice)).toBe(false);
      await expect(db.approval.update({ where: { id: d.id }, data: { decidedClientId: "other" } })).rejects.toThrow("Paired decision unavailable");
    }
  });

  it("AJS-08 b: after an observed host end a Stop is still recorded, a decision is not", async () => {
    const d = await deliver(s);
    expect(await endHost(s, d, { bind: randomUUID() })).toBe(false);
    expect(await endHost(s, d, { tenant: randomUUID() })).toBe(false);
    expect(await endHost(s, d, { user: randomUUID() })).toBe(false);
    expect(await row(d)).toEqual({ revokedAt: null, hostEndedAt: null });
    expect(await endHost(s, d)).toBe(true);
    const ended = await row(d);
    expect(ended.hostEndedAt).toBeInstanceOf(Date);
    expect(ended.hostEndedAt).toEqual(ended.revokedAt);
    expect(await endHost(s, d)).toBe(false);
    expect(await row(d)).toEqual(ended);
    expect(await decide(s, d, "APPROVED")).toBe(false);
    expect(await stop(s, d)).toBe(true);
    expect(await stop(s, d)).toBe(false);
    // The owner role is not the pairing executor: the definer does nothing for it.
    const other = await deliver(s);
    expect(await db.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${s.tenantId}, true)`;
      return tx.$queryRaw`SELECT end_paired_delivery(${other.id}, ${s.tenantId}, ${s.userId}) AS ok`;
    })).toEqual([{ ok: false }]);
  });

  it("AJS-08 b: every other revocation stays permanent for Stop, before or after the host end", async () => {
    const revoked = await deliver(s);
    expect(await bound(s.tenantId, tx => tx.pairedApproval.updateMany({ where: { tenantId: s.tenantId, approvalId: revoked.id },
      data: { revokedAt: new Date() } }))).toEqual({ count: 1 });
    expect(await stop(s, revoked)).toBe(false);
    expect(await endHost(s, revoked)).toBe(false);
    expect((await row(revoked)).hostEndedAt).toBeNull();

    // Role lost and restored after the host end: the mark is gone, the first retirement time stays.
    const later = await deliver(s);
    expect(await endHost(s, later)).toBe(true);
    const ended = await row(later);
    await db.user.update({ where: { id: s.userId }, data: { role: "MEMBER" } });
    await db.user.update({ where: { id: s.userId }, data: { role: "OWNER" } });
    expect(await row(later)).toEqual({ revokedAt: ended.revokedAt, hostEndedAt: null });
    expect(await stop(s, later)).toBe(false);
    expect((await row(revoked)).revokedAt).not.toBeNull();

    // The same for the other authority rows the trigger watches.
    const member = { tenantId: s.tenantId, companyId: s.companyId, userId: s.userId };
    const causes: Record<string, () => Promise<unknown>> = {
      membership: async () => {
        const old = await db.companyMember.findFirstOrThrow({ where: member });
        await db.companyMember.deleteMany({ where: member });
        await db.companyMember.create({ data: old });
      },
      "run owner": async () => {
        await db.run.update({ where: { id: s.runId }, data: { ownerUserId: null } });
        await db.run.update({ where: { id: s.runId }, data: { ownerUserId: s.userId } });
      },
      "pipeline company": async () => {
        const { id } = await db.company.create({ data: { tenantId: s.tenantId, name: "other", slug: `other-${randomUUID()}` } });
        await db.pipeline.update({ where: { id: s.pipelineId }, data: { companyId: id } });
        await db.pipeline.update({ where: { id: s.pipelineId }, data: { companyId: s.companyId } });
      },
    };
    for (const [cause, change] of Object.entries(causes)) {
      const d = await deliver(s);
      expect(await endHost(s, d), cause).toBe(true);
      await change();
      expect((await row(d)).hostEndedAt, cause).toBeNull();
      expect(await stop(s, d), cause).toBe(false);
    }

    // 120 seconds at most.
    for (const [age, recorded] of [[100, true], [121, false]] as const) {
      const old = await deliver(s);
      await db.$transaction([
        db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
        db.$executeRaw`UPDATE paired_approvals SET revoked_at = v.t, host_ended_at = v.t
          FROM (SELECT date_trunc('milliseconds', clock_timestamp()) - ${age}::int * interval '1 second' AS t) v WHERE approval_id = ${old.id}`,
      ]);
      expect(await stop(s, old), `${age} s`).toBe(recorded);
    }
  });

  it("AJS-08 b: the executor cannot set or restore the mark itself", async () => {
    const d = await deliver(s);
    const set = (data: Record<string, Date | null>) =>
      bound(s.tenantId, tx => tx.pairedApproval.updateMany({ where: { tenantId: s.tenantId, approvalId: d.id }, data }));
    await expect(set({ revokedAt: new Date(), hostEndedAt: new Date() })).rejects.toThrow(/permission denied|42501/);
    expect(await endHost(s, d)).toBe(true);
    await expect(set({ revokedAt: null })).rejects.toThrow("Invalid delivery mutation");
    await expect(set({ revokedAt: new Date() })).rejects.toThrow("Invalid delivery mutation");
    // As the owner: a retired row takes no other change, and never becomes live again.
    await expect(db.pairedApproval.update({ where: { approvalId: d.id }, data: { revokedAt: null, hostEndedAt: null } })).rejects.toThrow("Invalid delivery mutation");
    await expect(db.pairedApproval.update({ where: { approvalId: d.id }, data: { surface: "desktop", hostEndedAt: null } })).rejects.toThrow("Invalid delivery mutation");
  });

  // ---- OTO-02 ----
  const pin = { connectionId: "conn-1", targetId: "wf-1", binding: "b".repeat(64), runStepId: "step-1", revision: "a".repeat(64) };
  async function control(action: "PAUSE" | "RESUME" | "STOP" = "PAUSE") {
    const runId = await seedRun(db, s, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: s.userId, workspaceId: s.companyId, trigger: "manual" } });
    const { id } = await db.approval.create({ data: { id: randomUUID(), runId, tenantId: s.tenantId, type: "EXTERNAL_CONTROL", description: "control",
      expiresAt: new Date(Date.now() + 200_000), metadata: { action, connectionId: pin.connectionId, targetId: pin.targetId,
        binding: pin.binding, n8n: { userId: s.userId, runStepId: pin.runStepId, revision: pin.revision } } } });
    return { id, runId, action };
  }
  const signedReview = (c: Awaited<ReturnType<typeof control>>, over: Record<string, unknown> = {}, top: Record<string, unknown> = {}) =>
    (d: { relay: string; action: string; task: string }) => ({ tenantId: s.tenantId, runId: s.runId, type: "SPEND", toolName: "external_control.n8n.v1",
      amountUsd: null, input: { approvalId: c.id, runId: c.runId, action: c.action, ...pin, localTaskId: d.task, relaySessionId: d.relay,
        localActionId: d.action, ...over }, ...top });
  const apply = async (d: Delivery, over: Partial<{ bind: string; actor: string; review: string }> = {}) => {
    const [r] = await bound(over.bind ?? s.tenantId, tx => tx.$queryRaw<{ v: string | null }[]>`
      SELECT apply_external_control_decision(${s.tenantId}, ${over.actor ?? s.userId}, ${d.id}, ${over.review ?? d.json}) AS v`);
    return r!.v;
  };
  const stateOf = (id: string) => db.approval.findUniqueOrThrow({ where: { id }, select: { status: true, decidedBy: true, consumedAt: true } });
  const open = { status: "PENDING", decidedBy: null, consumedAt: null };

  it("OTO-02: a signed verdict decides the pause request once, also when raced", async () => {
    for (const verdict of ["APPROVED", "REJECTED"] as const) {
      const c = await control(verdict === "APPROVED" ? "PAUSE" : "RESUME");
      const d = await deliver(s, signedReview(c));
      expect(await apply(d)).toBeNull(); // not signed yet
      expect(await decide(s, d, verdict)).toBe(true);
      expect(await apply(d, { bind: randomUUID() })).toBeNull();
      expect(await apply(d, { actor: randomUUID() })).toBeNull();
      expect(await apply(d, { review: "not json" })).toBeNull();
      expect(await apply(d, { review: d.json + " " })).toBeNull();
      expect(await stateOf(c.id)).toEqual(open);
      expect((await Promise.all([apply(d), apply(d)])).sort()).toEqual([verdict, null].sort());
      expect(await stateOf(c.id)).toEqual({ status: verdict, decidedBy: s.userId, consumedAt: null }); // decided, not spent
      expect((await stateOf(d.id)).consumedAt === null).toBe(verdict === "REJECTED");
      expect(await apply(d)).toBeNull();
    }
  });

  it("OTO-02: a verdict during a Stop waits for it instead of deadlocking", async () => {
    const c = await control();
    const d = await deliver(s, signedReview(c));
    expect(await decide(s, d, "APPROVED")).toBe(true);
    // /stop: the approval first, then its run. The verdict starts in between.
    let verdict!: Promise<string | null>;
    await db.$transaction(async tx => {
      await tx.approval.update({ where: { id: c.id }, data: { status: "REJECTED", decidedAt: new Date() } });
      verdict = apply(d);
      await expect.poll(async () => (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE usename = 'aicos_pairing' AND wait_event_type = 'Lock' AND query LIKE '%apply_external_control_decision%'`)[0]!.n,
      { timeout: 15_000 }).toBe(1);
      await tx.run.update({ where: { id: c.runId }, data: { status: "CANCELLED", completedAt: new Date() } });
    }, { timeout: 25_000 });
    expect(await verdict).toBeNull();
    expect(await stateOf(c.id)).toEqual({ status: "REJECTED", decidedBy: null, consumedAt: null });
  });

  it("OTO-02: any signed field that differs from the stored request changes nothing", async () => {
    const wrong: Array<[string, Record<string, unknown>, Record<string, unknown>?]> = [
      ["action", { action: "RESUME" }], ["connection", { connectionId: "conn-2" }], ["target", { targetId: "wf-2" }],
      ["binding", { binding: "c".repeat(64) }], ["step", { runStepId: "step-2" }], ["revision", { revision: "d".repeat(64) }],
      ["run", { runId: s.runId }], ["relay", { relaySessionId: randomUUID() }], ["local action", { localActionId: randomUUID() }],
      ["local task", { localTaskId: randomUUID() }], ["missing pin", { revision: null }],
      ["tool", {}, { toolName: "external_control.n8n.v2" }], ["amount", {}, { amountUsd: 1 }], ["tenant", {}, { tenantId: randomUUID() }],
    ];
    for (const [name, input, top] of wrong) {
      const c = await control();
      const d = await deliver(s, signedReview(c, input, top));
      expect(await decide(s, d, "APPROVED"), name).toBe(true);
      expect(await apply(d), name).toBeNull();
      expect(await stateOf(c.id), name).toEqual(open);
      expect((await stateOf(d.id)).consumedAt, name).toBeNull();
    }
    const c = await control("STOP"); // not carried by the phone
    const d = await deliver(s, signedReview(c));
    expect(await decide(s, d, "APPROVED")).toBe(true);
    expect(await apply(d)).toBeNull();
    expect(await stateOf(c.id)).toEqual(open);
  });

  it("OTO-02: a verdict from a retired delivery or for an ended or closed request is refused", async () => {
    const cases: Array<[string, (c: Awaited<ReturnType<typeof control>>, d: Delivery) => Promise<unknown>]> = [
      ["host ended", (_c, d) => endHost(s, d)],
      ["request expired", c => db.approval.update({ where: { id: c.id }, data: { expiresAt: new Date(Date.now() - 1000) } })],
      ["request decided elsewhere", c => db.approval.update({ where: { id: c.id }, data: { status: "REJECTED", decidedAt: new Date(), decidedBy: s.userId } })],
      ["run finished", c => db.run.update({ where: { id: c.runId }, data: { completedAt: new Date() } })],
    ];
    for (const [name, change] of cases) {
      const c = await control();
      const d = await deliver(s, signedReview(c));
      expect(await decide(s, d, "APPROVED"), name).toBe(true);
      await change(c, d);
      const before = await stateOf(c.id);
      expect(await apply(d), name).toBeNull();
      expect(await stateOf(c.id), name).toEqual(before);
    }
  });

  // ---- AJS-10 c ----
  it("AJS-10: the executor runs the durable Telegram gate reads and nothing more", async () => {
    const { telegramGateStore } = await import("../../modules/telegram/gate-store");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const bot = "7411", chat = String(Date.now()), updateId = String(Date.now());
    const link = await db.telegramLink.create({ data: { tenantId: s.tenantId, botId: bot, chatId: chat, senderId: chat, userId: s.userId,
      phoneSessionId: s.phone, verifiedAt: new Date(), expiresAt: new Date(Date.now() + 200_000) } });
    await db.telegramUpdate.create({ data: { tenantId: s.tenantId, botId: bot, updateId, linkId: link.id, chatType: "private", issuedAt: new Date(),
      message: "/approve", operation: "APPROVED", companyId: s.companyId, approvalId: "p16_" + randomUUID() } });
    const gate = telegramGateStore({ botId: bot, transaction: (action => bound(s.tenantId, action as never)) as never });
    const [taken, current, replay] = await runWithTenant(s.tenantId, () => gate.transaction(async tx =>
      [await gate.take(tx, updateId), await gate.current(tx, link.id), await gate.take(tx, updateId)] as const));
    expect(taken).toMatchObject({ event: { updateId, bindingId: link.id, operation: "APPROVED" } });
    expect(current).toMatchObject({ bindingId: link.id });
    expect(replay).toBeNull();
    const refused = (sql: string) => expect(bound(s.tenantId, tx => tx.$executeRawUnsafe(sql)), sql).rejects.toThrow(/permission denied|42501/);
    await refused("SELECT 1 FROM telegram_job_consents");
    await refused("UPDATE telegram_links SET expires_at = now()");
    await refused("UPDATE telegram_updates SET message = 'x'");
    await refused("DELETE FROM telegram_updates");
    await refused("INSERT INTO telegram_links (tenant_id) VALUES ('x')");
    // The webhook's system-scope branch is not open to this role.
    expect(await pairing.$transaction(async tx => {
      await tx.$executeRaw`SELECT set_config('app.system_scope', 'on', true)`;
      return tx.telegramLink.count(); // tenant-check: cross-tenant probe on purpose
    })).toBe(0);
  });
});

// ---- ONY-06 counter under concurrency (owner connection; triggers are definers) ----
describe.skipIf(!hasTestDb)("schema batch 4: per-user revoke counter, concurrent", () => {
  const db = makeClient();
  const tenants: string[] = [];
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  it("a revoke ends its own user's permissions, also one granted while it was uncommitted", async () => {
    const { tenantId } = await seedTenant(db, "sb4c");
    tenants.push(tenantId);
    const [a, b] = [randomUUID(), randomUUID()];
    await db.user.createMany({ data: [a, b].map(id => ({ id, tenantId, email: `${id}@example.invalid` })) });
    const grant = (userId: string) => db.scopedPermission.create({ data: { decisionId: randomUUID(), tenantId, userId, scopeHash: hex(),
      duration: "always", surface: "cli", expiresAt: new Date(Date.now() + 600_000) } });
    const works = async (p: { decisionId: string; userId: string }) => {
      const rows = await db.$transaction(async tx => {
        await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
        return tx.$queryRaw<{ ok: boolean }[]>`SELECT revoked_at IS NULL AND revoke_epoch = permission_revoke_epoch(user_id) AS ok
          FROM scoped_permissions WHERE tenant_id = ${tenantId} AND user_id = ${p.userId} AND decision_id = ${p.decisionId}`;
      });
      return rows[0]!.ok;
    };
    const [a1, a2, b1] = [await grant(a), await grant(a), await grant(b)];
    expect([await works(a1), await works(a2), await works(b1)]).toEqual([true, true, true]);

    let granted = false;
    let during!: Promise<Awaited<ReturnType<typeof grant>>>;
    await db.$transaction(async tx => {
      await tx.scopedPermission.updateMany({ where: { tenantId, userId: a, decisionId: a1.decisionId, revokedAt: null }, data: { revokedAt: new Date() } });
      during = grant(a).then(row => { granted = true; return row; });
      await grant(b); // another user is never blocked
      await new Promise(resolve => setTimeout(resolve, 300));
      expect(granted).toBe(false); // waits for the revoke
    });
    const a3 = await during;
    expect(a3.revokeEpoch).toBe(2n);
    expect([await works(a1), await works(a2), await works(a3), await works(b1)]).toEqual([false, false, true, true]);

    // Two permissions of one user revoked at once: two steps, no deadlock.
    const [a4, a5] = [await grant(a), await grant(a)];
    await Promise.all([a4, a5].map(p => db.scopedPermission.updateMany({ where: { tenantId, userId: a, decisionId: p.decisionId }, data: { revokedAt: new Date() } })));
    expect(await db.permissionRevokeEpoch.findMany({ where: { tenantId }, orderBy: { epoch: "desc" }, select: { userId: true, epoch: true } }))
      .toEqual([{ userId: a, epoch: 4n }, { userId: b, epoch: 1n }]);
    expect([await works(a3), await works(b1)]).toEqual([false, true]);
  });
});
