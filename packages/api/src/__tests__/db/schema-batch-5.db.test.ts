import { createHash, randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
const pairingUrl = process.env.TEST_PAIRING_DATABASE_URL;

// Shared schema batch 5: what needs the real restricted pairing executor or two concurrent
// transactions. Pairing facts are seeded as the owner with triggers off; nothing else is faked.
// Everything provable under one role is in packages/db/tests/rls/52_schema_batch_5.test.sql.
type Tx = Parameters<Parameters<PrismaClient["$transaction"]>[0]>[0];
const hex = () => (randomUUID() + randomUUID()).replace(/-/g, "");
const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

const bind = async (tx: Tx, tenantId: string) => {
  await tx.$executeRaw`SELECT set_config('app.tenant_id', ${tenantId}, true)`;
};

describe.skipIf(!hasTestDb || !pairingUrl)("KOD-07 artifact review as the pairing executor", () => {
  const db = makeClient();
  const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } }, transactionOptions: { maxWait: 15_000, timeout: 25_000 } });
  const tenants: string[] = [];
  type Seed = Awaited<ReturnType<typeof seed>>;
  const bound = <T,>(tenantId: string, action: (tx: Tx) => Promise<T>) => pairing.$transaction(async tx => {
    await bind(tx, tenantId);
    return action(tx);
  });

  async function seed() {
    const base = await seedTenant(db, "sb5");
    const { tenantId } = base;
    tenants.push(tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    const runId = await seedRun(db, base, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: runId }, data: { tenantId, ownerUserId: userId } });
    const owner = "ps-o-" + randomUUID(), phone = "ps-f-" + randomUUID();
    const key = "04" + hex() + hex(), device = "phone:" + randomUUID(), keyRef = "key:" + randomUUID();
    await db.$transaction([
      db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.$executeRaw`INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
        (${owner}, ${tenantId}, ${userId}, 'owner', now() - interval '5 minutes', now() + interval '1 hour'),
        (${phone}, ${tenantId}, ${userId}, 'phone', now() - interval '5 minutes', now() + interval '1 hour')`,
      db.$executeRaw`INSERT INTO device_credentials (public_key, tenant_id, user_id, session_id, phone_session, challenge_hash,
        device_id, key_id, authorized_at, valid_until, enrolled_at, delegation_id)
        VALUES (${key}, ${tenantId}, ${userId}, ${owner}, ${phone}, ${hex()}, ${device}, ${keyRef},
        now() - interval '5 minutes', now() - interval '4 minutes', now() - interval '5 minutes', ${hex()})`,
    ]);
    return { ...base, userId, runId, owner, phone, key, device, keyRef };
  }

  const authority = (tx: Tx, s: Seed, over: Partial<Record<"tenant" | "user" | "owner" | "phone" | "device" | "keyRef" | "run", string>> = {}) =>
    tx.$queryRaw<{ public_key: string; stamp: Date; until: Date }[]>`SELECT * FROM lock_artifact_review(${over.run ?? s.runId}, ${over.tenant ?? s.tenantId},
      ${over.user ?? s.userId}, ${over.owner ?? s.owner}, ${over.phone ?? s.phone}, ${over.device ?? s.device}, ${over.keyRef ?? s.keyRef})`;
  const draft = (s: Seed, text: string, revision: string = randomUUID()) => ({ tenantId: s.tenantId, userId: s.userId, runId: s.runId, sessionId: s.owner,
    draftSessionId: "cli-session", kind: "PLAN", revision, digest: sha(text), clearedText: text });
  const live = (tx: Tx, s: Seed) => tx.$queryRaw<{ revision: string; cleared_text: string; draft_session_id: string }[]>`
    SELECT kind, draft_session_id, revision::text, digest, cleared_text FROM artifact_drafts
    WHERE run_id = ${s.runId} AND tenant_id = ${s.tenantId} AND user_id = ${s.userId} AND session_id = ${s.owner} AND aborted_at IS NULL FOR SHARE`;
  const abort = (tx: Tx, s: Seed, revision: string) => tx.$executeRaw`UPDATE artifact_drafts SET aborted_at = clock_timestamp(), cleared_text = NULL
    WHERE revision = ${revision}::uuid AND run_id = ${s.runId} AND tenant_id = ${s.tenantId} AND user_id = ${s.userId} AND session_id = ${s.owner} AND aborted_at IS NULL`;

  let s: Seed;
  let other: Seed;
  beforeAll(async () => { s = await seed(); other = await seed(); });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), pairing.$disconnect()]);
  });

  it("locks the authority for exactly the bound person, sessions, device and run", async () => {
    await bound(s.tenantId, async tx => {
      const [row] = await authority(tx, s);
      expect(row).toMatchObject({ public_key: s.key });
      expect(row!.until.getTime()).toBeGreaterThan(row!.stamp.getTime());
      for (const over of [{ user: other.userId }, { owner: s.phone }, { phone: s.owner }, { phone: other.phone }, { device: other.device },
        { keyRef: other.keyRef }, { run: other.runId }, { tenant: other.tenantId }]) expect(await authority(tx, s, over)).toEqual([]);
    });
    expect(await bound(other.tenantId, tx => authority(tx, s))).toEqual([]);
    // The owner role is not the pairing executor.
    expect(await db.$transaction(async tx => { await bind(tx, s.tenantId); return authority(tx, s); })).toEqual([]);
  });

  it("publishes, previews, decides and reads the outcome with only its grants", async () => {
    const text = "Complete plan for the phone. ğ";
    const id = randomUUID();
    const ref = hex().slice(0, 32);
    await bound(s.tenantId, async tx => {
      expect(await authority(tx, s)).toHaveLength(1);
      await tx.artifactDraft.create({ data: draft(s, text) });
      const [d] = await live(tx, s);
      expect(d).toMatchObject({ cleared_text: text, draft_session_id: "cli-session" });
      await tx.reviewSubject.createMany({ data: [{ ref, tenantId: s.tenantId, userId: null, domain: "approval", subject: id }], skipDuplicates: true });
      expect((await tx.reviewSubject.findUniqueOrThrow({ where: { tenantId_domain_subject: { tenantId: s.tenantId, domain: "approval", subject: id } } })).ref).toBe(ref);
      await tx.artifactReview.create({ data: { id, runId: s.runId, tenantId: s.tenantId, userId: s.userId, refs: {}, revision: d!.revision,
        actionHash: "v1:" + hex(), nonce: hex(), expiresAt: new Date(Date.now() + 60_000) } });
    });
    await bound(s.tenantId, tx => tx.artifactReview.update({ where: { id, tenantId: s.tenantId }, data: { reviewedAt: new Date() } }));
    const audited = (tenantId = s.tenantId, actor = s.userId) => bound(tenantId, async tx =>
      (await tx.$queryRaw<{ ok: boolean }[]>`SELECT artifact_decision_audited(${s.tenantId}, ${actor}, ${ref}) AS ok`)[0]!.ok);
    expect(await audited()).toBe(false);
    await bound(s.tenantId, async tx => {
      await tx.artifactReview.update({ where: { id, tenantId: s.tenantId, closedAt: null }, data: { decision: "APPROVED", receiptRef: hex(), closedAt: new Date() } });
      await tx.activityLog.create({ data: { tenantId: s.tenantId, actor: s.userId, resource: "artifact_review", resourceId: ref, action: "artifact.decided" }, select: { id: true } });
    });
    expect(await audited()).toBe(true);
    expect(await audited(other.tenantId)).toBe(false);
    expect(await audited(s.tenantId, other.userId)).toBe(false);
    expect(await bound(s.tenantId, async tx => abort(tx, s, (await live(tx, s))[0]!.revision))).toBe(1);
    expect(await bound(s.tenantId, tx => live(tx, s))).toEqual([]);
  });

  it("starts a review open and on the person's own run only", async () => {
    const review = (over: object = {}) => ({ id: randomUUID(), runId: s.runId, tenantId: s.tenantId, userId: s.userId, refs: {}, revision: randomUUID(),
      actionHash: "v1:" + hex(), nonce: hex(), expiresAt: new Date(Date.now() + 60_000), ...over });
    const create = (over: object) => bound(s.tenantId, tx => tx.artifactReview.create({ data: review(over) }));
    await expect(create({ reviewedAt: new Date(), closedAt: new Date(), decision: "APPROVED", receiptRef: hex() })).rejects.toThrow(/denied/);
    await expect(create({ reviewedAt: new Date() })).rejects.toThrow(/denied/);
    await expect(create({ runId: other.runId, userId: other.userId })).rejects.toThrow(/invalid artifact review/);
    await expect(create({ runId: "unknown" })).rejects.toThrow(/invalid artifact review/);
  });

  it("gives another tenant, the runtime role and wider statements nothing", async () => {
    const revision = randomUUID();
    await bound(s.tenantId, tx => tx.artifactDraft.create({ data: draft(s, "one", revision) }));
    expect(await bound(other.tenantId, tx => tx.artifactDraft.count())).toBe(0);
    expect(await bound(other.tenantId, tx => tx.artifactReview.count())).toBe(0);
    await expect(bound(other.tenantId, tx => tx.artifactDraft.create({ data: draft(s, "two") }))).rejects.toThrow();
    await expect(bound(s.tenantId, tx => tx.artifactDraft.deleteMany({ where: { tenantId: s.tenantId } }))).rejects.toThrow(/denied/);
    await expect(bound(s.tenantId, tx => tx.artifactDraft.updateMany({ where: { tenantId: s.tenantId }, data: { kind: "SPEC" } }))).rejects.toThrow(/denied/);
    await expect(bound(s.tenantId, tx => tx.reviewSubject.updateMany({ where: { tenantId: s.tenantId }, data: { subject: "x" } }))).rejects.toThrow(/denied/);
    const runtime = process.env.TEST_RUNTIME_DATABASE_URL;
    if (runtime) {
      const app = new PrismaClient({ datasources: { db: { url: runtime } } });
      try {
        await app.$transaction(async tx => {
          await bind(tx, s.tenantId);
          expect(await tx.artifactDraft.count()).toBe(0);
          expect(await tx.artifactReview.count()).toBe(0);
          expect(await tx.reviewSubject.count()).toBe(0);
        });
        await expect(app.$transaction(async tx => { await bind(tx, s.tenantId); return authority(tx, s); })).rejects.toThrow(/denied/);
      } finally { await app.$disconnect(); }
    }
    await bound(s.tenantId, tx => abort(tx, s, revision));
  });

  it("lets one of two publishers win and holds a replacement until the decision commits", async () => {
    const results = await Promise.allSettled(["a", "b"].map(t => bound(s.tenantId, tx => tx.artifactDraft.create({ data: draft(s, t) }))));
    expect(results.map(r => r.status).sort()).toEqual(["fulfilled", "rejected"]);
    const [d] = await bound(s.tenantId, tx => live(tx, s));
    const order: string[] = [];
    let held!: () => void;
    const locked = new Promise<void>(resolve => { held = resolve; });
    const decision = bound(s.tenantId, async tx => {
      expect(await live(tx, s)).toHaveLength(1);
      held();
      await tx.$executeRaw`SELECT pg_sleep(0.4)`;
      order.push("decision");
    });
    await locked;
    const replace = bound(s.tenantId, async tx => { expect(await abort(tx, s, d!.revision)).toBe(1); order.push("replace"); });
    await Promise.all([decision, replace]);
    expect(order).toEqual(["decision", "replace"]);
  });
});

describe.skipIf(!hasTestDb)("run payer, target and counters under concurrency", () => {
  const db = makeClient();
  // The API's own role where the job has one; the owner otherwise.
  const app = new PrismaClient({ datasources: { db: { url: process.env.TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL } } });
  const tenants: string[] = [];
  const bound = <T,>(tenantId: string, action: (tx: Tx) => Promise<T>) => app.$transaction(async tx => {
    await bind(tx, tenantId);
    return action(tx);
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), app.$disconnect()]);
  });

  async function seed() {
    const base = await seedTenant(db, "sb5c");
    tenants.push(base.tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: base.tenantId, role: "OWNER", email: `${userId}@example.invalid`, emailVerifiedAt: new Date() } });
    return { ...base, userId };
  }
  const computer = async (tenantId: string, userId: string) => {
    const computerId = randomUUID();
    await db.executorCredential.create({ data: { computerId, tenantId, userId, keyId: randomUUID(), publicKey: "04" + hex() + hex(), name: "Mac", app: "desktop" } });
    return computerId;
  };

  it("fixes one payer when two sends race for it", async () => {
    const { tenantId, pipelineId, userId } = await seed();
    const run = await bound(tenantId, tx => tx.run.create({ data: { tenantId, pipelineId, trigger: "manual", ownerUserId: userId, ownerConsentUserId: userId, ownerConsentPlanHash: sha("plan") } }));
    const send = (provider: "GROQ" | "OPENAI") => bound(tenantId, async tx => {
      const { count } = await tx.run.updateMany({ where: { id: run.id, tenantId, memberPayerUserId: null }, data: { memberPayerUserId: userId, memberPayerProvider: provider } });
      await new Promise(resolve => setTimeout(resolve, 100));
      return count;
    });
    const won = await Promise.all([send("GROQ"), send("OPENAI")]);
    expect([...won].sort()).toEqual([0, 1]);
    const row = await db.run.findUniqueOrThrow({ where: { id: run.id } });
    expect(row).toMatchObject({ memberPayerUserId: userId, memberPayerProvider: won[0] ? "GROQ" : "OPENAI" });
    await expect(bound(tenantId, tx => tx.run.update({ where: { id: run.id, tenantId }, data: { memberPayerProvider: won[0] ? "OPENAI" : "GROQ" } }))).rejects.toThrow(/immutable run payer/);
  });

  it("adds up hosted use counted at the same time", async () => {
    const { tenantId } = await seed();
    const key = { tenantId, metric: "cpu_micros", day: new Date("2026-12-22T00:00:00Z") };
    const count = () => bound(tenantId, tx => tx.$executeRaw`INSERT INTO hosted_usage (tenant_id, metric, day, value) VALUES (${tenantId}, 'cpu_micros', ${key.day}::date, 5)
      ON CONFLICT (tenant_id, metric, day) DO UPDATE SET value = hosted_usage.value + excluded.value, measured_at = clock_timestamp()`);
    await Promise.all(Array.from({ length: 8 }, count));
    expect((await db.hostedUsage.findUniqueOrThrow({ where: { tenantId_metric_day: key } })).value).toBe(40n);
  });

  it("lets only the computer asked for take the run, through the real reservation", async () => {
    vi.stubEnv("WORK_SESSIONS", "true");
    vi.stubEnv("RUN_EXECUTION_HOST", "true");
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    const { changeWorkSession, joinWorkSession } = await import("../../lib/work-session");
    const { reserveIn } = await import("../../modules/run/execution-assignment");
    const { tenantId, companyId, pipelineId, userId } = await seed();
    const actor = { tenantId, userId };
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    const wanted = await computer(tenantId, userId), other = await computer(tenantId, userId);
    const { sessionId } = await db.$transaction(tx => changeWorkSession(tx, actor, companyId));
    const start = async (targetComputerId?: string) => {
      const run = await db.$transaction(async tx => {
        await joinWorkSession(tx, actor, companyId, sessionId);
        return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId, trigger: "manual", status: "PENDING", targetComputerId } });
      });
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
      const attempt = new Date();
      const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "fixture", reasoning: "test", status: "RUNNING", startedAt: attempt } });
      return async (computerId: string) => {
        const { revision } = await db.workSession.findFirstOrThrow({ where: { tenantId, id: sessionId } });
        return bound(tenantId, tx => reserveIn(tx, { ...actor, runId: run.id, stepId: step.id, attempt, sessionId, revision: Number(revision) },
          { ...actor, computerId, connectionId: randomUUID() }));
      };
    };
    const targeted = await start(wanted);
    expect(await targeted(other)).toBeNull();
    expect(await targeted(wanted)).toEqual(expect.any(String));
    const free = await start();
    expect(await free(other)).toEqual(expect.any(String));
  });

  it("binds a scheduled run to its own schedule's session, so that the owner's computer can take it", async () => {
    const { joinWorkSession } = await import("../../lib/work-session");
    const { reserveIn } = await import("../../modules/run/execution-assignment");
    for (const flag of ["WORK_SESSIONS", "RUN_EXECUTION_HOST", "RUN_RECEIPT_USAGE", "COMPUTER_ASSIGNMENTS"]) vi.stubEnv(flag, "true");
    const { tenantId, companyId, pipelineId, userId } = await seed();
    const actor = { tenantId, userId };
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { trigger: "SCHEDULED" } });
    const computerId = await computer(tenantId, userId);
    const session = await bound(tenantId, tx => tx.workSession.create({ data: { tenantId, companyId, ownerId: userId, schedulePipelineId: pipelineId } }));
    const create = (trigger: string) => bound(tenantId, async tx => {
      await tx.$executeRaw`SELECT set_config('app.work_session', ${session.id}, true)`;
      return tx.run.create({ data: { tenantId, workspaceId: companyId, ownerUserId: userId, pipelineId, trigger, status: "PENDING" } });
    });
    const run = await create("scheduled");
    await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    const attempt = new Date();
    const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "fixture", reasoning: "test", status: "RUNNING", startedAt: attempt } });
    const { revision } = await db.workSession.findFirstOrThrow({ where: { tenantId, id: session.id } });
    expect(await bound(tenantId, tx => reserveIn(tx, { ...actor, runId: run.id, stepId: step.id, attempt, sessionId: session.id, revision: Number(revision) },
      { ...actor, computerId, connectionId: randomUUID() }))).toEqual(expect.any(String));
    // A person's manual start cannot slip into the schedule's session, nor open a second one.
    await expect(create("manual")).rejects.toThrow(/Invalid work session/);
    await expect(bound(tenantId, tx => joinWorkSession(tx, actor, companyId, session.id))).rejects.toMatchObject({ statusCode: 404 });
    await expect(bound(tenantId, tx => tx.workSession.create({ data: { tenantId, companyId, ownerId: userId, schedulePipelineId: pipelineId } }))).rejects.toThrow(/Unique constraint/);
  });

  it.skipIf(!pairingUrl)("gives the pairing executor nothing of the new tables or run columns", async () => {
    const pairing = new PrismaClient({ datasources: { db: { url: pairingUrl } } });
    try {
      const [row] = await pairing.$queryRaw<{ tables: string[] | null; columns: string[] | null }[]>`
        SELECT (SELECT array_agg(t) FROM unnest(ARRAY['caller_model_grants','hosted_usage','run_cost_consents','run_model_costs','webhook_sender_grants']) t
            WHERE has_table_privilege('public.' || t, 'SELECT') OR has_table_privilege('public.' || t, 'INSERT')
              OR has_table_privilege('public.' || t, 'UPDATE') OR has_table_privilege('public.' || t, 'DELETE')) AS tables,
          (SELECT array_agg(c) FROM unnest(ARRAY['owner_consent_user_id','owner_consent_plan_hash','member_payer_user_id','member_payer_provider','target_computer_id']) c
            WHERE has_column_privilege('public.runs', c, 'UPDATE')) AS columns`;
      expect(row).toEqual({ tables: null, columns: null });
    } finally {
      await pairing.$disconnect();
    }
  });
});
