/**
 * YENI-49 / BRA-211b: run ownership on a REAL Postgres. The claim is ONE atomic UPDATE on the database clock; these tests pin
 * what the unit fakes cannot: the SQL itself, the staleness test against `now()`, and exactly one winner when several workers
 * try to take over a dead worker's run at the same moment (row lock + predicate re-check). Skips unless TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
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
    await db.$executeRaw`UPDATE runs SET owner_worker_id = ${owner}, heartbeat_at = CASE WHEN ${agoMs}::bigint IS NULL THEN NULL ELSE now() - (${agoMs}::bigint * interval '1 millisecond') END WHERE id = ${id}`;
    return id;
  }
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
});
