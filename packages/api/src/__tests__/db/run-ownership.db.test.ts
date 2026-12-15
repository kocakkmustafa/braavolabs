/**
 * YENI-49 / BRA-211b: run ownership on a REAL Postgres. The claim is ONE atomic UPDATE on the database clock; these tests pin
 * what the unit fakes cannot: the SQL itself, the staleness test against `now()`, and exactly one winner when several workers
 * try to take over a dead worker's run at the same moment (row lock + predicate re-check). Skips unless TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const STALE = 60_000;

d("run ownership (real Postgres)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let own: typeof import("../../modules/run/run-ownership");

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "owner");
    own = await import("../../modules/run/run-ownership");
  }, 120_000);
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  /** A RUNNING run owned by `owner` whose last heartbeat was `agoMs` ago (database clock; null = never). */
  async function runOwnedBy(owner: string | null, agoMs: number | null, status: "RUNNING" | "PENDING" | "PAUSED" = "RUNNING") {
    const id = await seedRun(db, seed, status);
    // Same wall-clock Prisma writes: the columns are timestamp(3) WITHOUT time zone, stored as UTC.
    await db.$executeRaw`UPDATE runs SET owner_worker_id = ${owner}, heartbeat_at = CASE WHEN ${agoMs}::bigint IS NULL THEN NULL ELSE (now() AT TIME ZONE 'UTC') - (${agoMs}::bigint * interval '1 millisecond') END,
      updated_at = (now() AT TIME ZONE 'UTC') - (${agoMs ?? 0}::bigint * interval '1 millisecond') WHERE id = ${id}`;
    return id;
  }
  const heartbeatAgeMs = async (id: string) =>
    Number((await db.$queryRaw<Array<{ ms: number | null }>>`SELECT (EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - heartbeat_at)) * 1000)::float8 AS ms FROM runs WHERE id = ${id}`)[0]!.ms);
  const owner = async (id: string) =>
    (await db.$queryRaw<Array<{ owner_worker_id: string | null }>>`SELECT owner_worker_id FROM runs WHERE id = ${id}`)[0]!.owner_worker_id;

  it("unowned run is claimed; a fresh heartbeat of another worker is refused with no write", async () => {
    const free = await runOwnedBy(null, null);
    expect(await own.claimRunOwnership(free, seed.tenantId, "A", STALE)).toBe(true);
    expect(await owner(free)).toBe("A");

    const live = await runOwnedBy("LIVE", 1_000);
    expect(await own.claimRunOwnership(live, seed.tenantId, "A", STALE)).toBe(false);
    expect(await owner(live)).toBe("LIVE");
  });

  it("owner = me re-claims; PAUSED / another tenant's id never claim", async () => {
    const mine = await runOwnedBy("A", 1_000);
    expect(await own.claimRunOwnership(mine, seed.tenantId, "A", STALE)).toBe(true);
    const paused = await runOwnedBy(null, null, "PAUSED");
    expect(await own.claimRunOwnership(paused, seed.tenantId, "A", STALE)).toBe(false);
    const other = await runOwnedBy(null, null);
    expect(await own.claimRunOwnership(other, "00000000-0000-0000-0000-000000000000", "A", STALE)).toBe(false);
    expect(await owner(other)).toBeNull();
  });

  it("(b) a dead worker's run (stale heartbeat) is taken over EXACTLY ONCE when several workers try at the same time", async () => {
    for (const heartbeatAgoMs of [STALE + 5_000, null]) {
      const id = await runOwnedBy("DEAD", heartbeatAgoMs);
      const contenders = ["A", "B", "C", "D"];
      const results = await Promise.all(contenders.map((c) => own.claimRunOwnership(id, seed.tenantId, c, STALE)));
      expect(results.filter(Boolean), `heartbeat ${heartbeatAgoMs}`).toHaveLength(1);
      expect(await owner(id)).toBe(contenders[results.indexOf(true)]);
    }
  });

  it("just inside the threshold is NOT stale (database clock), just past it is", async () => {
    const inside = await runOwnedBy("SLOW", STALE - 20_000);
    expect(await own.claimRunOwnership(inside, seed.tenantId, "A", STALE)).toBe(false);
    const past = await runOwnedBy("SLOW", STALE + 20_000);
    expect(await own.claimRunOwnership(past, seed.tenantId, "A", STALE)).toBe(true);
  });

  it("heartbeat keeps a long step alive: beating refreshes heartbeat_at, so a rival is refused; a non-owner's beat/release change nothing", async () => {
    const id = await runOwnedBy("A", STALE - 1_000); // about to go stale
    expect(await own.beatRunOwnership(id, seed.tenantId, "A")).toBe(true);
    expect(await own.claimRunOwnership(id, seed.tenantId, "B", STALE)).toBe(false);
    expect(await own.beatRunOwnership(id, seed.tenantId, "B")).toBe(false);
    expect(await own.releaseRunOwnership(id, seed.tenantId, "B")).toBe(false);
    expect(await owner(id)).toBe("A");
    expect(await own.releaseRunOwnership(id, seed.tenantId, "A")).toBe(true);
    expect(await owner(id)).toBeNull();
  });

  it("a taken-over owner's next beat reports the loss", async () => {
    const id = await runOwnedBy("OLD", STALE + 5_000);
    expect(await own.claimRunOwnership(id, seed.tenantId, "NEW", STALE)).toBe(true);
    expect(await own.beatRunOwnership(id, seed.tenantId, "OLD")).toBe(false);
  });

  it("r2 sweeper claim: needs a stale heartbeat AND a stale row (owner NULL included), never writes heartbeat_at, a second sweeper after the first is refused", async () => {
    const orphan = await runOwnedBy(null, STALE + 30_000);
    const ageBefore = await heartbeatAgeMs(orphan);
    expect(await own.claimRunOwnership(orphan, seed.tenantId, "S1", STALE, { sweeper: true })).toBe(true);
    expect(await owner(orphan)).toBe("S1");
    expect(await heartbeatAgeMs(orphan)).toBeGreaterThanOrEqual(ageBefore); // not refreshed
    expect(await own.releaseRunOwnership(orphan, seed.tenantId, "S1")).toBe(true);
    expect(await heartbeatAgeMs(orphan)).toBeGreaterThan(STALE); // still looks dead after the release
    // the first sweeper handled the row (updated_at bumped): a second sweeper with an old candidate list is refused
    expect(await own.claimRunOwnership(orphan, seed.tenantId, "S2", STALE, { sweeper: true })).toBe(false);
    expect(await owner(orphan)).toBeNull();

    const freeButFresh = await runOwnedBy(null, 1_000); // owner NULL but a fresh heartbeat
    expect(await own.claimRunOwnership(freeButFresh, seed.tenantId, "S1", STALE, { sweeper: true })).toBe(false);
    const live = await runOwnedBy("LIVE", 1_000);
    expect(await own.claimRunOwnership(live, seed.tenantId, "S1", STALE, { sweeper: true })).toBe(false);
    expect(await owner(live)).toBe("LIVE");
  });

  it("r2 tenant guard: beat and release of another tenant's id change nothing", async () => {
    const id = await runOwnedBy("A", 1_000);
    const other = "00000000-0000-0000-0000-000000000000";
    expect(await own.beatRunOwnership(id, other, "A")).toBe(false);
    expect(await own.releaseRunOwnership(id, other, "A")).toBe(false);
    expect(await owner(id)).toBe("A");
  });

  it("r3 beat re-acquires an UNOWNED run (owner cleared by a transition) but never takes one that ANOTHER worker owns", async () => {
    const cleared = await runOwnedBy(null, 1_000);
    expect(await own.beatRunOwnership(cleared, seed.tenantId, "A")).toBe(true);
    expect(await owner(cleared)).toBe("A");
    // the job queued by the transition now meets a fresh owner and gets nothing
    expect(await own.claimRunOwnership(cleared, seed.tenantId, "JOB", STALE)).toBe(false);
    // the other order: the queued job claims first, the original worker's beat reports the loss
    const other = await runOwnedBy(null, 1_000);
    expect(await own.claimRunOwnership(other, seed.tenantId, "JOB", STALE)).toBe(true);
    expect(await own.beatRunOwnership(other, seed.tenantId, "A")).toBe(false);
    expect(await owner(other)).toBe("JOB");
    // both at once: exactly one owner
    const race = await runOwnedBy(null, 1_000);
    const [b, c] = await Promise.all([own.beatRunOwnership(race, seed.tenantId, "A"), own.claimRunOwnership(race, seed.tenantId, "JOB", STALE)]);
    expect([b, c].filter(Boolean)).toHaveLength(1);
  });

  it("r3 sweeper claim: a stale heartbeat alone is not enough while the row itself is fresh", async () => {
    const id = await runOwnedBy("DEAD", STALE + 30_000);
    await db.$executeRaw`UPDATE runs SET updated_at = (now() AT TIME ZONE 'UTC') WHERE id = ${id}`;
    expect(await own.claimRunOwnership(id, seed.tenantId, "S1", STALE, { sweeper: true })).toBe(false);
    expect(await owner(id)).toBe("DEAD");
  });

  it("r4 yield window: a third job and the sweeper cannot take a yielded run; the live executor's beat can; a stale yielded run is taken over", async () => {
    const id = await runOwnedBy(null, 1_000);
    const spectator = new own.RunOwnership("SPECT");
    expect(await spectator.claim(id, seed.tenantId, STALE)).toBe(true);
    await spectator.yieldOwnership();
    expect(await owner(id)).toBe("yield:SPECT");
    // the window: heartbeat fresh -> no second executor
    expect(await own.claimRunOwnership(id, seed.tenantId, "THIRD", STALE)).toBe(false);
    expect(await own.claimRunOwnership(id, seed.tenantId, "SWEEP", STALE, { sweeper: true })).toBe(false);
    expect(await owner(id)).toBe("yield:SPECT");
    // the live executor re-takes it at its boundary; the spectator's reclaim then stands down
    expect(await own.beatRunOwnership(id, seed.tenantId, "LIVE")).toBe(true);
    expect(await owner(id)).toBe("LIVE");
    expect(await spectator.reclaim()).toBe(false);
    // nobody took it: the yielder itself reclaims
    const free = await runOwnedBy(null, 1_000);
    const w2 = new own.RunOwnership("W2");
    await w2.claim(free, seed.tenantId, STALE);
    await w2.yieldOwnership();
    expect(await w2.beat()).toBe(true); // beat of a yielded job = reclaim
    expect(await owner(free)).toBe("W2");
    await w2.finish();
    // a dead executor: the yield mark goes stale like any owner
    const stale = await runOwnedBy("yield:DEADW", STALE + 30_000);
    expect(await own.claimRunOwnership(stale, seed.tenantId, "THIRD", STALE)).toBe(true);
  });

  it("r4 claim-to-yield window: the decision job claims, the original worker's beat reports the loss, the job yields and (finished step) reclaims: the run is never left unowned", async () => {
    const id = await runOwnedBy(null, 1_000); // the transition cleared the owner
    const decisionJob = new own.RunOwnership("JOB");
    expect(await decisionJob.claim(id, seed.tenantId, STALE)).toBe(true);
    expect(await own.beatRunOwnership(id, seed.tenantId, "ORIG")).toBe(false); // the window: the original worker stands down
    await decisionJob.yieldOwnership();
    expect(await decisionJob.reclaim()).toBe(true); // step completed meanwhile: the waiting job holds the run and carries it on
    expect(await owner(id)).toBe("JOB");
    await decisionJob.finish();
  });

  it("r3 beat tenant guard: another tenant's id neither re-acquires an unowned run nor touches its heartbeat", async () => {
    const id = await runOwnedBy(null, STALE + 30_000);
    expect(await own.beatRunOwnership(id, "00000000-0000-0000-0000-000000000000", "A")).toBe(false);
    expect(await owner(id)).toBeNull();
    expect(await heartbeatAgeMs(id)).toBeGreaterThan(STALE);
  });

  it("r2 time zone: with a Europe/Istanbul session (3 h off UTC) a FRESH heartbeat is still fresh and a stale one still stale", async () => {
    // A throwaway login role whose sessions run in Europe/Istanbul; the module under test is loaded against it.
    const probe = `tzprobe_${Math.random().toString(36).slice(2, 10)}`;
    await db.$executeRawUnsafe(`CREATE ROLE ${probe} LOGIN SUPERUSER PASSWORD 'tzprobe'`);
    const prevUrl = process.env.DATABASE_URL;
    const g = globalThis as unknown as { basePrisma?: PrismaClient };
    const savedBase = g.basePrisma;
    try {
      await db.$executeRawUnsafe(`ALTER ROLE ${probe} SET timezone TO 'Europe/Istanbul'`);
      const u = new URL(process.env.TEST_DATABASE_URL!);
      u.username = probe;
      u.password = "tzprobe";
      process.env.DATABASE_URL = u.toString();
      // `lib/db.ts` caches its client on globalThis (`basePrisma`), which resetModules does not clear: drop it for the import so
      // the module gets a SEPARATE client (new connections, Istanbul sessions), and put the shared one back afterwards.
      vi.resetModules();
      delete g.basePrisma;
      const tzOwn = await import("../../modules/run/run-ownership");
      const tzDb = await import("../../lib/db");
      try {
        const zone = await tzDb.prisma.$queryRaw<Array<{ tz: string }>>`SELECT current_setting('TimeZone') AS tz`;
        expect(zone[0]!.tz).toBe("Europe/Istanbul");
        const fresh = await runOwnedBy("LIVE", 5_000);
        expect(await tzOwn.claimRunOwnership(fresh, seed.tenantId, "A", STALE), "fresh heartbeat must refuse the claim").toBe(false);
        expect(await tzOwn.beatRunOwnership(fresh, seed.tenantId, "LIVE")).toBe(true);
        expect(await heartbeatAgeMs(fresh), "beat writes UTC wall-clock").toBeLessThan(5_000);
        const dead = await runOwnedBy("DEAD", STALE + 30_000);
        expect(await tzOwn.claimRunOwnership(dead, seed.tenantId, "A", STALE)).toBe(true);
        expect(await heartbeatAgeMs(dead)).toBeLessThan(5_000);
        const orphan = await runOwnedBy(null, STALE + 30_000);
        expect(await tzOwn.claimRunOwnership(orphan, seed.tenantId, "S", STALE, { sweeper: true })).toBe(true);
        const young = await runOwnedBy(null, 5_000);
        expect(await tzOwn.claimRunOwnership(young, seed.tenantId, "S", STALE, { sweeper: true })).toBe(false);
      } finally {
        // Only the separate client is closed; the shared one (g.basePrisma, restored below) stays open for the other tests.
        await tzDb.prisma.$disconnect();
      }
    } finally {
      g.basePrisma = savedBase;
      process.env.DATABASE_URL = prevUrl;
      await db.$executeRawUnsafe(`DROP OWNED BY ${probe}`).catch(() => undefined);
      await db.$executeRawUnsafe(`DROP ROLE IF EXISTS ${probe}`).catch(() => undefined);
    }
  });
});
