/**
 * YENI-49 / BRA-211b: run ownership (worker id + heartbeat on the run row).
 *
 * A job that executes a run first claims it with ONE atomic UPDATE on `runs`:
 * it lands only while the run is PENDING/RUNNING and nobody owns it, it already owns it, or the owner's heartbeat is
 * stale (or missing). The database clock is used for both the write and the staleness test (no clock skew between
 * workers). A second job for a run whose owner has a FRESH heartbeat gets count = 0 and exits without a single write;
 * a run whose owner died is taken over once the heartbeat is stale.
 *
 * The owner keeps `heartbeat_at` fresh with a periodic write (`WHERE owner = me`, independent of JOB_STATE_DUAL_WRITE),
 * so a single long step (an LLM call longer than the threshold) is never taken for a dead worker. If that write finds
 * the ownership gone, `lost` turns true and the runner stops before its next step.
 *
 * The owner id is per claim (process id + random token), not per process: two jobs of one process must not own the
 * same run together. Transitions into RUNNING from another status clear the owner (see `transitionRun`), so a
 * resume / approval-resume / retry / continue that enqueues a new job leaves the run claimable.
 */
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";
import { runWithTenant } from "../../lib/tenant-context";
import { jobStaleAfterMs } from "./job-bucket-query";

/** Stale threshold (ms): RUN_OWNER_STALE_MS, else the same single source as the inbox (`jobStaleAfterMs()`). */
export function ownerStaleMs(): number {
  const raw = Number(process.env.RUN_OWNER_STALE_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : jobStaleAfterMs();
}

/** Heartbeat period: a tenth of the threshold (at least 1 s). */
export function ownerBeatIntervalMs(staleMs: number = ownerStaleMs()): number {
  return Math.max(1_000, Math.floor(staleMs / 10));
}

// host + pid + random; no path or person name.
const PROCESS_TAG = `${hostname().replace(/[^a-zA-Z0-9-]/g, "").slice(0, 24) || "host"}-${process.pid}`;

export function newOwnerId(): string {
  return `${PROCESS_TAG}-${randomBytes(6).toString("hex")}`;
}

type Exec = (tenantId: string, fn: (tx: { $executeRaw: (s: TemplateStringsArray, ...v: unknown[]) => PromiseLike<number> }) => PromiseLike<number>) => Promise<number>;
// Tenant-bound raw write (raw SQL bypasses the auto-wrapped client; tenantTx binds app.tenant_id on the same connection).
const exec: Exec = (tenantId, fn) => runWithTenant(tenantId, () => tenantTx(async (tx) => fn(tx as never)));

/** One atomic claim/takeover. True only when THIS call now owns the run. Never writes anything when it returns false. */
// Time zone: `heartbeat_at` / `updated_at` are `timestamp(3)` WITHOUT time zone and Prisma writes them as UTC. A bare `now()`
// would be cast in the SESSION zone (a 3 h shift on a Europe/Istanbul session), so every raw write and comparison uses
// `(now() AT TIME ZONE 'UTC')`, the same wall-clock the Prisma writes carry.
export async function claimRunOwnership(
  runId: string,
  tenantId: string,
  ownerId: string,
  staleMs: number = ownerStaleMs(),
  opts: { sweeper?: boolean } = {},
): Promise<boolean> {
  const ms = Math.floor(staleMs);
  if (opts.sweeper) {
    // Sweeper claim: a stale heartbeat AND a stale row are required whoever owns the run (NULL included), so a second
    // sweeper holding an old candidate list cannot take a run the first one just handled (it bumps updated_at). It does NOT
    // write heartbeat_at: the orphan must not look alive.
    const swept = await exec(tenantId, (tx) => tx.$executeRaw`
      UPDATE runs SET owner_worker_id = ${ownerId}, updated_at = (now() AT TIME ZONE 'UTC')
      WHERE id = ${runId}
        AND status::text = 'RUNNING'
        AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})
        AND (heartbeat_at IS NULL OR heartbeat_at < (now() AT TIME ZONE 'UTC') - (${ms} * interval '1 millisecond'))
        AND updated_at < (now() AT TIME ZONE 'UTC') - (${ms} * interval '1 millisecond')`);
    return swept === 1;
  }
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET owner_worker_id = ${ownerId}, heartbeat_at = (now() AT TIME ZONE 'UTC')
    WHERE id = ${runId}
      AND status::text IN ('PENDING', 'RUNNING')
      AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})
      AND (owner_worker_id IS NULL OR owner_worker_id = ${ownerId} OR owner_worker_id = ${yieldMarker(ownerId)} OR heartbeat_at IS NULL
           OR heartbeat_at < (now() AT TIME ZONE 'UTC') - (${ms} * interval '1 millisecond'))`);
  return count === 1;
}

/**
 * Owner heartbeat write. False = the ownership is gone (ANOTHER worker owns it, or the run left PENDING/RUNNING).
 * An UNOWNED run (owner NULL) is re-acquired by the live worker: a transition into RUNNING (approval decision, resume)
 * clears the owner while the original worker is still alive and mid-run; that worker keeps the run, and the job that
 * was enqueued by the transition finds a fresh owner on its claim and exits without a write. Only one of the two ever
 * owns the row (single atomic UPDATE), so there is no double execution.
 */
export async function beatRunOwnership(runId: string, tenantId: string, ownerId: string): Promise<boolean> {
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET heartbeat_at = (now() AT TIME ZONE 'UTC'), owner_worker_id = ${ownerId}
    WHERE id = ${runId} AND (owner_worker_id = ${ownerId} OR owner_worker_id IS NULL OR owner_worker_id LIKE 'yield:%') AND status::text IN ('PENDING', 'RUNNING')
      AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})`);
  return count === 1;
}

/**
 * A yielded run is marked, not freed: `yield:<owner id>`. Only a live executor of the run re-takes it (its beat: owner NULL or any
 * yield mark) or the yielder itself (its reclaim). A third job's claim and the sweeper do NOT take it while the heartbeat (written at
 * the yielder's claim, not renewed while it waits) is fresh; a dead executor is taken over once it is stale. So the yield window
 * never opens a second executor (plain NULL would let any duplicate job claim the run).
 */
function yieldMarker(ownerId: string): string {
  return `yield:${ownerId}`;
}

/** `owner = yield:me WHERE owner = me`. A no-op once someone else owns the run. */
export async function yieldRunOwnership(runId: string, tenantId: string, ownerId: string): Promise<boolean> {
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET owner_worker_id = ${yieldMarker(ownerId)}
    WHERE id = ${runId} AND owner_worker_id = ${ownerId}
      AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})`);
  return count === 1;
}

/** `owner = NULL WHERE owner = me` (or my yield mark): a no-op once someone else owns the run. */
export async function releaseRunOwnership(runId: string, tenantId: string, ownerId: string): Promise<boolean> {
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET owner_worker_id = NULL
    WHERE id = ${runId} AND owner_worker_id IN (${ownerId}, ${yieldMarker(ownerId)})
      AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})`);
  return count === 1;
}

/** One job's ownership of one run: claim, periodic heartbeat, release. */
export class RunOwnership {
  readonly ownerId: string;
  private runId: string | null = null;
  private tenantId: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private beating = false;
  private _lost = false;
  private yielded = false;
  private staleMs: number = ownerStaleMs();
  private finished = false;

  constructor(ownerId: string = newOwnerId()) {
    this.ownerId = ownerId;
  }

  /** True once a heartbeat found the ownership gone: the runner must stop before its next step, without side effects. */
  get lost(): boolean {
    return this._lost;
  }

  async claim(runId: string, tenantId: string, staleMs: number = ownerStaleMs()): Promise<boolean> {
    const ok = await claimRunOwnership(runId, tenantId, this.ownerId, staleMs);
    if (!ok) return false;
    this.runId = runId;
    this.tenantId = tenantId;
    this.staleMs = staleMs;
    this.startTimer();
    return true;
  }

  private startTimer(): void {
    this.stopTimer();
    this.timer = setInterval(() => void this.beat(), ownerBeatIntervalMs(this.staleMs));
    this.timer.unref();
  }

  /**
   * A job that only WAITS for another worker's park (an approval decision that arrived before the step parked) executes
   * nothing: give the run's ownership up and stop beating, so the live worker that really runs the step keeps it or re-takes it
   * at its next step boundary instead of being pushed out by a spectator. Idempotent. Never throws.
   */
  async yieldOwnership(): Promise<void> {
    return this.serial(async () => {
      if (this.yielded || !this.runId || !this.tenantId || this._lost) return;
      this.yielded = true;
      this.stopTimer();
      try {
        await yieldRunOwnership(this.runId, this.tenantId, this.ownerId);
      } catch (err) {
        logger.warn({ runId: this.runId, err }, "Run ownership yield failed — a stale heartbeat frees the run");
      }
    });
  }

  /** After a yield: take the ownership back before running/resuming the step. False = another worker holds it (stand down). */
  async reclaim(): Promise<boolean> {
    return this.serial(async () => {
      if (!this.yielded) return !this._lost;
      if (!this.runId || !this.tenantId) return false;
      let ok = false;
      try {
        ok = await claimRunOwnership(this.runId, this.tenantId, this.ownerId, this.staleMs);
      } catch (err) {
        logger.warn({ runId: this.runId, err }, "Run ownership re-claim failed — standing down");
      }
      if (!ok) {
        this._lost = true;
        return false;
      }
      this.yielded = false;
      this.startTimer();
      return true;
    });
  }

  // yield / reclaim never interleave (a reclaim arriving during a yield's release would be undone by it).
  private chain: Promise<unknown> = Promise.resolve();
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // Deliveries (executeStep calls) of this job in flight, and how many of them wait for another worker's park. The run is
  // yielded only while EVERY in-flight delivery waits: a sibling of a parallel group that executes keeps the ownership.
  private active = 0;
  private waiting = 0;

  /**
   * Wrap one executeStep call. Gives the delivery its wait hooks (`onWaitStart` / `onWaitEnd`) and keeps the counts, so the
   * ownership is given up only when nothing of this job executes (a waiting sibling next to a running one never yields it), and
   * is taken back (`onWaitEnd` = reclaim) before any waiting delivery goes on. A delivery that ends while still waiting
   * (stand down) is uncounted; the last executing sibling finishing while others wait yields.
   */
  async track<T>(fn: (hooks: { onWaitStart: () => Promise<void>; onWaitEnd: () => Promise<boolean> }) => Promise<T>): Promise<T> {
    this.active += 1;
    let waiting = false;
    const hooks = {
      onWaitStart: async () => {
        if (waiting) return;
        waiting = true;
        this.waiting += 1;
        if (this.waiting >= this.active) await this.yieldOwnership();
      },
      onWaitEnd: async () => {
        if (!waiting) return !this._lost;
        waiting = false;
        this.waiting -= 1;
        return this.reclaim();
      },
    };
    try {
      return await fn(hooks);
    } finally {
      this.active -= 1;
      if (waiting) {
        waiting = false;
        this.waiting -= 1;
      }
      if (this.active > 0 && this.waiting >= this.active) await this.yieldOwnership();
    }
  }

  /**
   * One heartbeat write (also the fresh ownership check at a step boundary). True = still the owner. False = ownership gone
   * (0 rows: taken over, released, run left PENDING/RUNNING) or never claimed. A transient database error is not a loss.
   */
  async beat(): Promise<boolean> {
    if (!this.runId || !this.tenantId) return false;
    if (this._lost) return false;
    // Yielded: never "still mine". Take the run back (owner NULL or stale -> me) or learn that another worker holds it (lost).
    // A boundary check that reached here means this job is about to execute: it must own the run before it does.
    if (this.yielded) return this.reclaim();
    if (this.beating) return true; // the timer's write is in flight; its result lands in `lost`
    this.beating = true;
    const [runId, tenantId] = [this.runId, this.tenantId];
    try {
      if (!(await beatRunOwnership(runId, tenantId, this.ownerId))) {
        this._lost = true;
        this.stopTimer();
        logger.warn({ runId }, "Run ownership lost — the runner stops before its next step");
        return false;
      }
      // finish()/yield ran while this write was in flight: it may have re-taken a run that was just released. Give it up again.
      if (this.finished) await releaseRunOwnership(runId, tenantId, this.ownerId).catch(() => undefined);
      else if (this.yielded) await yieldRunOwnership(runId, tenantId, this.ownerId).catch(() => undefined);
      return true;
    } catch (err) {
      // A transient database error is not a lost ownership; the next tick retries (the threshold leaves ~10 ticks of room).
      logger.warn({ runId: this.runId, err }, "Run ownership heartbeat failed — will retry");
      return true;
    } finally {
      this.beating = false;
    }
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Stop the heartbeat and give the run up (owner = NULL where owner = me). Never throws. */
  async finish(): Promise<void> {
    this.stopTimer();
    this.finished = true;
    if (!this.runId || !this.tenantId) return;
    const [runId, tenantId] = [this.runId, this.tenantId];
    this.runId = null;
    try {
      await releaseRunOwnership(runId, tenantId, this.ownerId);
    } catch (err) {
      logger.warn({ runId, err }, "Run ownership release failed — a stale heartbeat frees the run");
    }
  }
}
