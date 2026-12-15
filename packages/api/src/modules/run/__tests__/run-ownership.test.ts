/**
 * YENI-49 / BRA-211b: run ownership (worker id + heartbeat on the run row).
 *
 * No DB: a one-row fake interprets the three raw UPDATEs (claim / beat / release) with the same predicate the SQL states,
 * on the (fake) clock. It proves the decision branches and the timer logic; the SQL itself and its atomicity under two
 * concurrent claimers are proven against real Postgres in `__tests__/db/run-ownership.db.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  row: { id: "r1", status: "RUNNING", owner: null as string | null, beat: null as number | null, updated: 0 },
  writes: [] as string[],
  failBeat: false,
}));

vi.mock("../../../lib/db", () => ({
  tenantTx: async (fn: (tx: unknown) => unknown) =>
    fn({
      $executeRaw: async (s: TemplateStringsArray, ...v: unknown[]) => {
        const text = s.join("?");
        const r = db.row;
        const live = r.status === "PENDING" || r.status === "RUNNING";
        if (text.includes("SET owner_worker_id = ?, heartbeat_at")) {
          const [owner, runId, , owner2, marker, staleMs] = v as [string, string, string, string, string, number];
          const stale = r.beat === null || r.beat < Date.now() - staleMs;
          if (runId !== r.id || !live || !(r.owner === null || r.owner === owner2 || r.owner === marker || stale)) return 0;
          r.owner = owner;
          r.beat = Date.now();
          db.writes.push("claim");
          return 1;
        }
        if (text.includes("SET owner_worker_id = ?, updated_at")) {
          // sweeper claim: stale heartbeat AND stale row required, owner irrelevant, heartbeat untouched
          const [owner, runId, , ms] = v as [string, string, string, number];
          const stale = r.beat === null || r.beat < Date.now() - ms;
          if (runId !== r.id || r.status !== "RUNNING" || !stale || !(r.updated < Date.now() - ms)) return 0;
          r.owner = owner;
          r.updated = Date.now();
          db.writes.push("sweepclaim");
          return 1;
        }
        if (text.includes("SET heartbeat_at = (now()")) {
          if (db.failBeat) throw new Error("db down");
          // beat: SET heartbeat_at, owner = me WHERE id AND (owner = me OR owner IS NULL) AND PENDING/RUNNING
          const [owner, runId] = v as [string, string, string];
          if (runId !== r.id || !(r.owner === owner || r.owner === null || (r.owner ?? "").startsWith("yield:")) || !live) return 0;
          r.owner = owner;
          r.beat = Date.now();
          db.writes.push("beat");
          return 1;
        }
        if (/SET owner_worker_id = \?\s+WHERE/.test(text)) {
          // yield: owner = 'yield:<me>' WHERE owner = me
          const [marker, runId, owner] = v as [string, string, string];
          if (runId !== r.id || r.owner !== owner) return 0;
          r.owner = marker;
          db.writes.push("yield");
          return 1;
        }
        if (text.includes("SET owner_worker_id = NULL")) {
          const [runId, owner, marker] = v as [string, string, string];
          if (runId !== r.id || (r.owner !== owner && r.owner !== marker)) return 0;
          r.owner = null;
          db.writes.push("release");
          return 1;
        }
        throw new Error(`unexpected SQL: ${text}`);
      },
    }),
}));
vi.mock("../../../lib/tenant-context", () => ({ runWithTenant: (_t: string, fn: () => unknown) => fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../job-bucket-query", () => ({ jobStaleAfterMs: () => 900_000 }));

import {
  RunOwnership,
  beatRunOwnership,
  claimRunOwnership,
  newOwnerId,
  ownerBeatIntervalMs,
  ownerStaleMs,
  releaseRunOwnership,
} from "../run-ownership";

const STALE = 60_000;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000_000);
  db.row = { id: "r1", status: "RUNNING", owner: null, beat: null, updated: 0 };
  db.writes.length = 0;
  db.failBeat = false;
});
afterEach(() => {
  vi.useRealTimers();
  delete process.env.RUN_OWNER_STALE_MS;
});

describe("claimRunOwnership (one atomic CAS)", () => {
  it("unowned RUNNING run: claimed", async () => {
    expect(await claimRunOwnership("r1", "t1", "A", STALE)).toBe(true);
    expect(db.row.owner).toBe("A");
  });

  it("owner = me: re-claim lands (idempotent)", async () => {
    db.row.owner = "A";
    db.row.beat = Date.now();
    expect(await claimRunOwnership("r1", "t1", "A", STALE)).toBe(true);
  });

  it("another owner with a FRESH heartbeat: refused, nothing written", async () => {
    db.row.owner = "B";
    db.row.beat = Date.now() - STALE + 1_000;
    expect(await claimRunOwnership("r1", "t1", "A", STALE)).toBe(false);
    expect(db.row.owner).toBe("B");
    expect(db.writes).toEqual([]);
  });

  it("another owner with a STALE heartbeat: taken over", async () => {
    db.row.owner = "B";
    db.row.beat = Date.now() - STALE - 1;
    expect(await claimRunOwnership("r1", "t1", "A", STALE)).toBe(true);
    expect(db.row.owner).toBe("A");
  });

  it("another owner and NO heartbeat at all: taken over", async () => {
    db.row.owner = "B";
    db.row.beat = null;
    expect(await claimRunOwnership("r1", "t1", "A", STALE)).toBe(true);
  });

  it("run not PENDING/RUNNING (paused, cancelled, completed): refused, nothing written", async () => {
    for (const status of ["PAUSED", "CANCELLED", "COMPLETED", "FAILED", "WAITING_APPROVAL"]) {
      db.row.status = status;
      expect(await claimRunOwnership("r1", "t1", "A", STALE), status).toBe(false);
    }
    expect(db.writes).toEqual([]);
  });

  it("two claimers at once on a free run: exactly one wins", async () => {
    const [a, b] = await Promise.all([claimRunOwnership("r1", "t1", "A", STALE), claimRunOwnership("r1", "t1", "B", STALE)]);
    expect([a, b].filter(Boolean)).toHaveLength(1);
  });
});

describe("threshold and ids", () => {
  it("threshold: RUN_OWNER_STALE_MS, else the inbox's single source", () => {
    expect(ownerStaleMs()).toBe(900_000);
    process.env.RUN_OWNER_STALE_MS = "120000";
    expect(ownerStaleMs()).toBe(120_000);
    process.env.RUN_OWNER_STALE_MS = "garbage";
    expect(ownerStaleMs()).toBe(900_000);
  });

  it("beat interval is a tenth of the threshold, never below 1 s", () => {
    expect(ownerBeatIntervalMs(600_000)).toBe(60_000);
    expect(ownerBeatIntervalMs(5_000)).toBe(1_000);
  });

  it("owner ids are unique per call and carry no path or spaces", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newOwnerId()));
    expect(ids.size).toBe(50);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9-]+$/);
  });
});

describe("RunOwnership: periodic heartbeat", () => {
  it("beats every threshold/10 while the run is held (independent of any flag)", async () => {
    const own = new RunOwnership("A");
    expect(await own.claim("r1", "t1", STALE)).toBe(true);
    await vi.advanceTimersByTimeAsync(STALE); // 10 ticks of 6 s
    expect(db.writes.filter((w) => w === "beat")).toHaveLength(10);
    await own.finish();
  });

  it("one long step (3x the threshold, no step writes) is NOT stale: a second claimer is refused throughout", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    for (let i = 0; i < 3 * 10; i++) {
      await vi.advanceTimersByTimeAsync(ownerBeatIntervalMs(STALE));
      expect(await claimRunOwnership("r1", "t1", "B", STALE), `tick ${i}`).toBe(false);
    }
    expect(own.lost).toBe(false);
    expect(db.row.owner).toBe("A");
    await own.finish();
  });

  it("a dead worker (heartbeat stops) is takeover-able only after the threshold", async () => {
    db.row.owner = "DEAD";
    db.row.beat = Date.now();
    await vi.advanceTimersByTimeAsync(STALE - 1_000);
    expect(await claimRunOwnership("r1", "t1", "B", STALE)).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await claimRunOwnership("r1", "t1", "B", STALE)).toBe(true);
  });

  it("ownership taken over by someone else: the next tick sets lost and stops beating", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    db.row.owner = "B"; // takeover
    await vi.advanceTimersByTimeAsync(ownerBeatIntervalMs(STALE));
    expect(own.lost).toBe(true);
    const beatsAfterLoss = db.writes.filter((w) => w === "beat").length;
    await vi.advanceTimersByTimeAsync(STALE);
    expect(db.writes.filter((w) => w === "beat")).toHaveLength(beatsAfterLoss);
    expect(db.row.owner).toBe("B");
  });

  it("r3 owner cleared by a transition while the worker lives: the beat re-acquires it, the worker is NOT lost", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    db.row.owner = null; // transitionRun into RUNNING cleared it (approval decision / resume)
    expect(await own.beat()).toBe(true);
    expect(own.lost).toBe(false);
    expect(db.row.owner).toBe("A");
    // and the job queued by that transition now meets a fresh owner
    expect(await claimRunOwnership("r1", "t1", "JOB", STALE)).toBe(false);
  });

  it("r3 a waiting job yields the run (no beats, not lost); the live worker re-takes it; the spectator's reclaim then stands down", async () => {
    const waiter = new RunOwnership("W");
    await waiter.claim("r1", "t1", STALE);
    await waiter.yieldOwnership();
    expect(db.row.owner).toBe("yield:W");
    const beats = db.writes.filter((w) => w === "beat").length;
    await vi.advanceTimersByTimeAsync(STALE);
    expect(db.writes.filter((w) => w === "beat")).toHaveLength(beats); // no timer while yielded
    // r4: a yielded job's beat is never "still mine" without the database: it re-takes the unowned run (that is a reclaim) ...
    const probe = new RunOwnership("P");
    db.row.owner = null; // (a separate run state for the probe)
    await probe.claim("r1", "t1", STALE);
    await probe.yieldOwnership();
    db.row.owner = "OTHER"; // ... or learns another worker holds it
    db.row.beat = Date.now();
    expect(await probe.beat()).toBe(false);
    expect(probe.lost).toBe(true);
    db.row.owner = "yield:W"; // the waiter's mark again
    // a THIRD job's claim does not take a yielded run while the heartbeat is fresh (no second executor in the window)
    expect(await claimRunOwnership("r1", "t1", "THIRD", STALE)).toBe(false);
    expect(db.row.owner).toBe("yield:W");
    const worker = new RunOwnership("A");
    (worker as unknown as { runId: string; tenantId: string }).runId = "r1";
    (worker as unknown as { runId: string; tenantId: string }).tenantId = "t1";
    expect(await worker.beat()).toBe(true); // the original worker's step-boundary beat re-takes the unowned run
    expect(db.row.owner).toBe("A");
    expect(await waiter.reclaim()).toBe(false); // fresh owner A: the spectator stands down
    expect(waiter.lost).toBe(true);
  });

  it("r3 a yielding job that nobody took over reclaims the run and beats again", async () => {
    const waiter = new RunOwnership("W");
    await waiter.claim("r1", "t1", STALE);
    await waiter.yieldOwnership();
    expect(await waiter.reclaim()).toBe(true);
    expect(db.row.owner).toBe("W");
    const beats = db.writes.filter((w) => w === "beat").length;
    await vi.advanceTimersByTimeAsync(ownerBeatIntervalMs(STALE));
    expect(db.writes.filter((w) => w === "beat").length).toBeGreaterThan(beats);
  });

  it("r4 beat after a yield on an UNOWNED run re-takes it (owner NULL -> me) and restarts the timer", async () => {
    const o = new RunOwnership("W");
    await o.claim("r1", "t1", STALE);
    await o.yieldOwnership();
    expect(db.row.owner).toBe("yield:W");
    expect(await o.beat()).toBe(true);
    expect(db.row.owner).toBe("W");
  });

  describe("r4 track: yield only while EVERY in-flight delivery waits (no sibling executes without the run)", () => {
    const gate = () => { let r!: () => void; const p = new Promise<void>((res) => { r = res; }); return { p, r }; };

    it("a waiting sibling next to a running one does NOT yield; the run stays owned the whole time", async () => {
      const o = new RunOwnership("W");
      await o.claim("r1", "t1", STALE);
      const running = gate();
      // both deliveries are registered before any of them waits (the runner maps the whole group synchronously)
      const b = o.track(async () => { await running.p; });
      const a = o.track(async (hooks) => { await hooks.onWaitStart(); return hooks.onWaitEnd(); });
      await vi.advanceTimersByTimeAsync(10);
      expect(db.row.owner).toBe("W"); // B executes: nothing was given up
      running.r();
      await Promise.all([a, b]);
      expect(db.row.owner).toBe("W");
    });

    it("the last EXECUTING sibling finishing while another waits yields; the waiter's end reclaims", async () => {
      const o = new RunOwnership("W");
      await o.claim("r1", "t1", STALE);
      const running = gate();
      const waitEnds = gate();
      let reclaimed: boolean | null = null;
      const b = o.track(async () => { await running.p; });
      const a = o.track(async (hooks) => { await hooks.onWaitStart(); await waitEnds.p; reclaimed = await hooks.onWaitEnd(); });
      await vi.advanceTimersByTimeAsync(10);
      expect(db.row.owner).toBe("W");
      running.r();
      await b;
      expect(db.row.owner).toBe("yield:W"); // only the waiter is left: nothing of this job executes
      waitEnds.r();
      await a;
      expect(reclaimed).toBe(true);
      expect(db.row.owner).toBe("W");
    });

    it("a lone waiting delivery yields at once; another worker re-taking the run makes the reclaim fail (stand down)", async () => {
      const o = new RunOwnership("W");
      await o.claim("r1", "t1", STALE);
      let ended: boolean | null = null;
      await o.track(async (hooks) => {
        await hooks.onWaitStart();
        expect(db.row.owner).toBe("yield:W");
        db.row.owner = "A"; db.row.beat = Date.now();
        ended = await hooks.onWaitEnd();
      });
      expect(ended).toBe(false);
      expect(o.lost).toBe(true);
    });

    it("a delivery that ends while still waiting is uncounted: the remaining sibling's wait is a yield", async () => {
      const o = new RunOwnership("W");
      await o.claim("r1", "t1", STALE);
      const waitEnds = gate();
      const a = o.track(async (hooks) => { await hooks.onWaitStart(); await waitEnds.p; });
      const b = o.track(async (hooks) => { await hooks.onWaitStart(); await hooks.onWaitStart(); await waitEnds.p; });
      await vi.advanceTimersByTimeAsync(10);
      expect(db.row.owner).toBe("yield:W"); // both wait
      waitEnds.r();
      await Promise.all([a, b]);
    });
  });

  it("run left PENDING/RUNNING (cancelled): the beat finds the ownership gone (lost)", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    db.row.status = "CANCELLED";
    await own.beat();
    expect(own.lost).toBe(true);
  });

  it("a transient database error is not a lost ownership; the next tick retries", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    db.failBeat = true;
    await own.beat();
    expect(own.lost).toBe(false);
    db.failBeat = false;
    await own.beat();
    expect(own.lost).toBe(false);
    expect(db.writes).toContain("beat");
    await own.finish();
  });

  it("a refused claim starts no timer and writes nothing", async () => {
    db.row.owner = "B";
    db.row.beat = Date.now();
    const own = new RunOwnership("A");
    expect(await own.claim("r1", "t1", STALE)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(STALE);
    expect(db.writes).toEqual([]);
  });
});

describe("release", () => {
  it("finish: stops the timer and clears the owner (owner = NULL where owner = me)", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    await own.finish();
    expect(db.row.owner).toBeNull();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("finish after a takeover does NOT clear the new owner", async () => {
    const own = new RunOwnership("A");
    await own.claim("r1", "t1", STALE);
    db.row.owner = "B";
    await own.finish();
    expect(db.row.owner).toBe("B");
  });

  it("finish without a claim, and a second finish: no write, no throw", async () => {
    const own = new RunOwnership("A");
    await own.finish();
    await own.claim("r1", "t1", STALE);
    await own.finish();
    await own.finish();
    expect(db.writes.filter((w) => w === "release")).toHaveLength(1);
  });

  it("direct helpers: beat / release by a non-owner affect nothing", async () => {
    db.row.owner = "B";
    expect(await beatRunOwnership("r1", "t1", "A")).toBe(false);
    expect(await releaseRunOwnership("r1", "t1", "A")).toBe(false);
    expect(db.row.owner).toBe("B");
  });
});

describe("YENI-49 r2: RunOwnership.beat() is the fresh ownership check; sweeper claim", () => {
  it("beat() writes and returns true while owner; false once taken over (0 rows); false when never claimed", async () => {
    const o = new RunOwnership("A");
    expect(await o.beat()).toBe(false);
    expect(await o.claim("r1", "t1", STALE)).toBe(true);
    db.writes.length = 0;
    expect(await o.beat()).toBe(true);
    expect(db.writes).toEqual(["beat"]);
    db.row.owner = "B";
    expect(await o.beat()).toBe(false);
    expect(o.lost).toBe(true);
    await o.finish();
  });

  it("beat() with a transient database error is not a loss", async () => {
    const o = new RunOwnership("A");
    await o.claim("r1", "t1", STALE);
    db.failBeat = true;
    expect(await o.beat()).toBe(true);
    expect(o.lost).toBe(false);
    await o.finish();
  });

  it("sweeper claim: needs a stale heartbeat and a stale row even with owner NULL; never touches the heartbeat", async () => {
    db.row = { id: "r1", status: "RUNNING", owner: null, beat: Date.now() - 5 * STALE, updated: Date.now() - 5 * STALE };
    const beatBefore = db.row.beat;
    expect(await claimRunOwnership("r1", "t1", "S1", STALE, { sweeper: true })).toBe(true);
    expect(db.row.beat).toBe(beatBefore);
    await releaseRunOwnership("r1", "t1", "S1");
    expect(await claimRunOwnership("r1", "t1", "S2", STALE, { sweeper: true })).toBe(false);
  });
});
