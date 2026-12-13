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
      AND (owner_worker_id IS NULL OR owner_worker_id = ${ownerId} OR heartbeat_at IS NULL
           OR heartbeat_at < (now() AT TIME ZONE 'UTC') - (${ms} * interval '1 millisecond'))`);
  return count === 1;
}

/** Owner heartbeat write. False = the ownership is gone (taken over, released, or the run left PENDING/RUNNING). */
export async function beatRunOwnership(runId: string, tenantId: string, ownerId: string): Promise<boolean> {
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET heartbeat_at = (now() AT TIME ZONE 'UTC')
    WHERE id = ${runId} AND owner_worker_id = ${ownerId} AND status::text IN ('PENDING', 'RUNNING')
      AND EXISTS (SELECT 1 FROM pipelines p JOIN companies c ON c.id = p.company_id WHERE p.id = runs.pipeline_id AND c.tenant_id = ${tenantId})`);
  return count === 1;
}

/** `owner = NULL WHERE owner = me`: a no-op once someone else owns the run. */
export async function releaseRunOwnership(runId: string, tenantId: string, ownerId: string): Promise<boolean> {
  const count = await exec(tenantId, (tx) => tx.$executeRaw`
    UPDATE runs SET owner_worker_id = NULL
    WHERE id = ${runId} AND owner_worker_id = ${ownerId}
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
    this.timer = setInterval(() => void this.beat(), ownerBeatIntervalMs(staleMs));
    this.timer.unref();
    return true;
  }

  /**
   * One heartbeat write (also the fresh ownership check at a step boundary). True = still the owner. False = ownership gone
   * (0 rows: taken over, released, run left PENDING/RUNNING) or never claimed. A transient database error is not a loss.
   */
  async beat(): Promise<boolean> {
    if (!this.runId || !this.tenantId) return false;
    if (this._lost) return false;
    if (this.beating) return true; // the timer's write is in flight; its result lands in `lost`
    this.beating = true;
    try {
      if (!(await beatRunOwnership(this.runId, this.tenantId, this.ownerId))) {
        this._lost = true;
        this.stopTimer();
        logger.warn({ runId: this.runId }, "Run ownership lost — the runner stops before its next step");
        return false;
      }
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
