/**
 * BRA-P0-02c-6 — shared harness for the real-Postgres tests (`*.db.test.ts`).
 *
 * These tests run ONLY when TEST_DATABASE_URL points at a THROWAWAY database
 * that already has every migration applied (`prisma migrate deploy`, NOT
 * `db push`: the RLS policies live in the migrations). `pnpm test` does NOT run
 * these files (its script excludes `*.db.test.ts`, so a laptop needs no database);
 * `pnpm test:db` is required to run them. Without the variable a local `test:db`
 * skips each file; under CI=true / REQUIRE_DB_TESTS=1 it FAILS instead (see below).
 *
 * HOW TO RUN LOCALLY (throwaway database only, never a real environment):
 *
 *   createdb aicos_dbtest && psql -d aicos_dbtest -c 'CREATE EXTENSION IF NOT EXISTS vector;'
 *   DATABASE_URL=postgresql://$USER@localhost:5432/aicos_dbtest \
 *     pnpm --filter @ai-company-os/db exec prisma migrate deploy
 *   TEST_DATABASE_URL=postgresql://$USER@localhost:5432/aicos_dbtest \
 *     pnpm --filter @ai-company-os/api test:db
 *
 * The connecting role must be a superuser (the RLS test creates a NOSUPERUSER
 * probe role and `SET LOCAL ROLE`s into it). Rows are tenant-scoped with random
 * ids and removed in `afterAll`, best effort.
 */
import { beforeEach } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomBytes, randomUUID } from "node:crypto";

export const TEST_DB_URL = process.env.TEST_DATABASE_URL;

/**
 * BRA-174: connection string of the RESTRICTED runtime role (`aicos_app`: no
 * superuser, no BYPASSRLS, owns nothing). When set, production code under test
 * (it reads DATABASE_URL at import) runs as that role, while seeding and
 * assertions keep using TEST_DATABASE_URL (the schema owner). Unset: the
 * historical single-user behaviour.
 */
export const TEST_RUNTIME_DB_URL = process.env.TEST_RUNTIME_DATABASE_URL;
export const hasRuntimeRoleDb = Boolean(TEST_DB_URL && TEST_RUNTIME_DB_URL);

/** `describe` when a test database is configured, `describe.skip` otherwise. */
export const hasTestDb = Boolean(TEST_DB_URL);

/**
 * YENI-4: in CI a missing test database (or Redis) must FAIL, never skip. vitest exits 0 when every DB suite skips, so a deleted env var
 * would turn the whole real-Postgres group into a green no-op. `CI=true` is set by GitHub Actions; `REQUIRE_DB_TESTS=1` is the explicit
 * switch of the DB gate steps. A laptop (neither set) keeps skipping. This module is imported by every `*.db.test.ts`, so the throw fails each
 * of those files at collection time. `pnpm test` does NOT run the DB tests (its script excludes `*.db.test.ts`); `pnpm test:db` is required to run them.
 */
export const dbTestsRequired = process.env.CI === "true" || process.env.REQUIRE_DB_TESTS === "1";
if (dbTestsRequired && !TEST_DB_URL) {
  throw new Error("TEST_DATABASE_URL is unset while CI=true/REQUIRE_DB_TESTS=1: the real-Postgres tests must run in CI, not skip.");
}
if (dbTestsRequired && !process.env.TEST_REDIS_URL) {
  throw new Error("TEST_REDIS_URL is unset while CI=true/REQUIRE_DB_TESTS=1: the Redis-backed DB tests must run in CI, not skip.");
}

/** Real routers/`env.ts` read DATABASE_URL at import; only point it at the test DB when one is configured. */
export function bindEnvToTestDb(): void {
  if (!TEST_DB_URL) return;
  process.env.DATABASE_URL = TEST_RUNTIME_DB_URL ?? TEST_DB_URL;
  process.env.JWT_SECRET ??= "db-test-secret-at-least-32-chars-long-xxxx";
  process.env.ENCRYPTION_KEY ??= "0".repeat(32);
  process.env.NODE_ENV = "test";
}

/** A client with enough pooled connections for several concurrent interactive transactions. */
export function makeClient(): PrismaClient {
  const u = new URL(TEST_DB_URL!);
  u.searchParams.set("connection_limit", "12");
  u.searchParams.set("pool_timeout", "20");
  return new PrismaClient({ datasources: { db: { url: u.toString() } } });
}

/** One advisory lock for the schema of the shared database: see changeSchema and holdSchema. */
const SCHEMA_LOCK = 0x5c4e3a;

/**
 * DDL on a shared table (a trigger that makes one write fail) has to use this. While a DROP or CREATE TRIGGER waits for a
 * transaction which wrote or read the table, every later reader or writer waits behind it, in every other test file too. So it
 * waits a moment only, lets the others through and tries again.
 */
export async function changeSchema(db: PrismaClient, ...statements: string[]): Promise<void> {
  for (const end = Date.now() + 25_000; ;) {
    try {
      await db.$transaction([
        db.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${SCHEMA_LOCK})`),
        db.$executeRawUnsafe("SET LOCAL lock_timeout = '100ms'"),
        ...statements.map(sql => db.$executeRawUnsafe(sql)),
      ]);
      return;
    } catch (err) {
      if (!String(err).includes("55P03") || Date.now() > end) throw err; // 55P03: the lock was not free in time
      await new Promise(done => setTimeout(done, 100));
    }
  }
}

/**
 * For a test that keeps a transaction open while others must still write: until the returned function is called, no
 * changeSchema of any test file runs. Waits for one that is running now.
 */
export async function holdSchema(db: PrismaClient): Promise<() => Promise<void>> {
  let release!: () => void;
  let held!: () => void;
  const released = new Promise<void>(done => { release = done; });
  const locked = new Promise<void>(done => { held = done; });
  const holder = db.$transaction(async tx => {
    await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock_shared(${SCHEMA_LOCK})`);
    held();
    await released;
  }, { maxWait: 20_000, timeout: 30_000 });
  await Promise.race([locked, holder]);
  return async () => { release(); await holder; };
}

/**
 * The real BullMQ queue name ("pipeline-runs") is fixed and every test file that starts a worker on it gets its own process
 * (vitest runs files in parallel): two such files at once pick up EACH OTHER's jobs and both go red. A file that drives the
 * real queue holds this Redis lock from its first hook to its last (waits for the other file to finish). The holder renews the
 * lock while it works, however long the file takes; if its process dies the lock expires by itself after `ttlMs`. Returns the
 * release function. Other DB tests stay parallel.
 */
export async function acquireRealQueueLock(redisUrl: string, ttlMs = 120_000, waitMs = 240_000): Promise<() => Promise<void>> {
  const { default: IORedis } = await import("ioredis");
  const r = new IORedis(redisUrl, { maxRetriesPerRequest: 2 });
  const key = "test:real-queue-lock";
  const token = randomUUID();
  const t0 = Date.now();
  for (;;) {
    if ((await r.set(key, token, "PX", ttlMs, "NX")) === "OK") break;
    if (Date.now() - t0 > waitMs) {
      r.disconnect();
      throw new Error("timeout waiting for the real-queue test lock");
    }
    await new Promise((res) => setTimeout(res, 250));
  }
  const renew = setInterval(() => {
    void r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) end return 0", 1, key, token, ttlMs)
      .catch(() => undefined);
  }, ttlMs / 4);
  renew.unref();
  return async () => {
    clearInterval(renew);
    try {
      await r.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0", 1, key, token);
    } finally {
      r.disconnect();
    }
  };
}

/** Resolves once `n` callers have reached it (all callers then proceed together). */
export function barrier(n: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  return async () => {
    arrived += 1;
    if (arrived >= n) release();
    await gate;
  };
}

export interface Seed {
  tenantId: string;
  companyId: string;
  pipelineId: string;
}

export async function seedTenant(db: PrismaClient, label: string): Promise<Seed> {
  const tenantId = randomUUID();
  await db.tenant.create({
    data: { id: tenantId, name: `T-${label}`, slug: `t-${label}-${tenantId.slice(0, 8)}`, plan: "INDIVIDUAL" },
  });
  const company = await db.company.create({
    data: { id: randomUUID(), tenantId, name: `Co-${label}`, slug: `co-${label}-${tenantId.slice(0, 8)}`, status: "ACTIVE" },
  });
  const pipeline = await db.pipeline.create({
    data: { id: randomUUID(), companyId: company.id, name: `P-${label}`, trigger: "MANUAL", steps: [] as never },
  });
  return { tenantId, companyId: company.id, pipelineId: pipeline.id };
}

/**
 * Takes spend records out of a test's way so that it can go on as if they had never been written. The database refuses this to
 * everybody (20261228010000); only the superuser of a throw-away database can put its triggers aside, for this one transaction.
 */
export async function forgetSpend(db: PrismaClient, table: "activity_log" | "run_model_costs", column: "id" | "run_id" | "resource_id", value: string): Promise<void> {
  await db.$transaction([
    db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
    db.$executeRawUnsafe(`DELETE FROM ${table} WHERE ${column}::text = $1`, value),
  ]);
}

const deciders = new Map<string, Promise<string>>();
/** The person a stored yes names (`decidedBy`): an administrator who is a member of the workspace. A yes without one is not used. One per workspace. */
export function decider(db: PrismaClient, { tenantId, companyId }: Pick<Seed, "tenantId" | "companyId">): Promise<string> {
  let id = deciders.get(companyId);
  if (!id) {
    const userId = randomUUID();
    id = db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: `${userId}@example.invalid`,
      companyMemberships: { create: { tenantId, companyId } } } }).then(() => userId);
    deciders.set(companyId, id);
  }
  return id;
}

/** A live key of this person's phone or computer, as the columns a yes signed with it has. */
export async function signedWith(db: PrismaClient, { tenantId, userId }: { tenantId: string; userId: string }, channel: "phone" | "desktop" | "cli") {
  const publicKey = "04" + randomBytes(64).toString("hex"), keyId = randomUUID(), client = randomUUID(), at = new Date(Date.now() - 60_000);
  if (channel === "phone") {
    await db.deviceCredential.create({ data: { publicKey, tenantId, userId, sessionId: randomUUID(), phoneSession: randomUUID(),
      challengeHash: randomBytes(32).toString("hex"), deviceId: client, keyId, authorizedAt: at, enrolledAt: at, validUntil: new Date(at.getTime() + 60_000) } });
  } else await db.executorCredential.create({ data: { computerId: client, tenantId, userId, keyId, publicKey, enrolledAt: at } });
  return { decidedChannel: channel, decidedClientId: client };
}

export async function seedRun(
  db: PrismaClient,
  seed: Seed,
  status: "RUNNING" | "WAITING_APPROVAL" | "PAUSED" | "FAILED" | "COMPLETED" | "PENDING",
  state: "RUNNING" | "NEEDS_APPROVAL" | "PAUSED" | "FAILED" | "COMPLETED" | null = null,
): Promise<string> {
  const run = await db.run.create({
    data: {
      id: randomUUID(),
      pipelineId: seed.pipelineId,
      status,
      ...(state ? { state } : {}),
      tenantId: seed.tenantId,
      workspaceId: seed.companyId,
    },
  });
  return run.id;
}

export async function dropTenants(db: PrismaClient, tenantIds: string[]): Promise<void> {
  for (const id of tenantIds) {
    // Cascades: tenant → company → pipeline → run → approval / receipts.
    await db.tenant.delete({ where: { id } }).catch(() => undefined);
  }
}

/** EK4-04: a paid Team plan with this many seats, in the two places the stores write it. Bind the environment first. */
export async function buyTeam(db: PrismaClient, tenantId: string, seats: number): Promise<void> {
  const at = new Date(Date.now() - 60_000);
  const streamId = `sub_${randomUUID()}`;
  await db.entitlementEvent.create({ data: { tenantId, source: "stripe", streamId, sourceEventId: `evt_${randomUUID()}`, sourceTimestamp: at,
    type: "purchase", planTier: "TEAM", expiresAt: new Date(Date.now() + 20 * 86_400_000) } });
  const { recordCapacity } = await import("../../modules/team-seats/store");
  const { runWithTenant } = await import("../../lib/tenant-context");
  await runWithTenant(tenantId, () => recordCapacity({ tenantId, source: "stripe", streamId, quantity: seats, at, eventId: randomUUID() }));
}

/** Takes seats away and gives them, as the manager of the workspace does. Fails unless the seats are then as asked. */
export async function moveSeats(manager: { tenantId: string; userId: string }, ...changes: ["assign" | "revoke", string][]): Promise<void> {
  const { changeSeats, readSeats } = await import("../../modules/team-seats/store");
  const { runWithTenant } = await import("../../lib/tenant-context");
  const { result } = await runWithTenant(manager.tenantId, async () => changeSeats(manager, (await readSeats(manager.tenantId)).revision,
    changes.map(([action, userId]) => ({ action, userId }))));
  if (result !== "applied" && result !== "unchanged") throw new Error(`Seats not changed: ${result}`);
}

/**
 * No test of the calling `describe` starts in the last seconds of a UTC month: it waits until the month has turned. A test
 * that begins before the turn and goes on after it books its money in one month and reads the limits in the next. The wait
 * moves every clock alike (the process, Prisma and the database). Call it first inside `describe`, before other hooks.
 */
export function waitOutMonthEnd(): void {
  beforeEach(async () => {
    const now = new Date();
    const left = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - now.getTime();
    if (left < MONTH_END_MS) await new Promise((done) => setTimeout(done, left + 100));
  });
}
/** Longer than any test of these files takes, shorter than the hook time limit. */
const MONTH_END_MS = 15_000;
