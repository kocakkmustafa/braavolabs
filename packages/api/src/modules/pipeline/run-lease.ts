import { randomUUID } from "node:crypto";
import { logger } from "../../lib/logger";
import { redis as sharedRedis } from "../../lib/redis";

/**
 * BRA-211 — per-run execution lease.
 *
 * Two jobs for the same run (a duplicate PENDING job, a `/resume` job landing while the first is
 * still executing) must not execute the run twice. The lease is a Redis key bound to the run id,
 * holding a random owner token, with a TTL that the owner keeps extending while it executes
 * (heartbeat every TTL/3). Release and renewal are compare-and-act Lua scripts: a holder can only
 * delete or extend a key that still carries its own token.
 *
 * Redis only (no Postgres session advisory lock: the Prisma pool does not pin a connection).
 * Redis unreachable => no lease, no execution: fail closed. With the shared client (`maxRetriesPerRequest: null`)
 * the SET waits for the connection instead of throwing, so the job waits (and its own lock may stall it) until
 * Redis is back; a client configured to error out makes `acquireRunLease` throw and BullMQ retries the job.
 * A crashed owner stops renewing; once the TTL lapses a redelivered job can take over.
 */

export const RUN_LEASE_TTL_MS = 60_000;

/** Compare-and-delete: only the holder releases. */
export const RELEASE_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end';
/** Compare-and-pexpire: only the holder extends. */
export const RENEW_SCRIPT =
  'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("pexpire", KEYS[1], ARGV[2]) else return 0 end';

/** The slice of the ioredis client the lease needs (so tests can inject a fake). */
export interface LeaseRedis {
  set(key: string, value: string, px: "PX", ttlMs: number, nx: "NX"): Promise<unknown>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
}

export interface RunLease {
  readonly token: string;
  /** True once the lease was taken from us, or could not be renewed for a full TTL. */
  readonly lost: boolean;
  /** Stops the heartbeat and deletes the key only if we still own it. Never throws. */
  release(): Promise<void>;
}

/** Thrown when the lease was lost mid-run: retryable (the retry takes the lease, or waits if another owner holds it). */
export class LeaseLostError extends Error {
  constructor(runId: string) {
    super(`run lease lost for ${runId}`);
    this.name = "LeaseLostError";
  }
}

export const runLeaseKey = (runId: string): string => `run:lease:${runId}`;

let refusedCount = 0;
let lostCount = 0;
/** Jobs that did not execute because another job holds the lease (in-process counter). */
export const getLeaseRefusedCount = (): number => refusedCount;
/** Leases lost mid-execution (in-process counter). */
export const getLeaseLostCount = (): number => lostCount;
export function noteLeaseRefused(): void {
  refusedCount++;
}

export interface AcquireOptions {
  client?: LeaseRedis;
  ttlMs?: number;
  token?: string;
}

/** Returns the lease, or `null` when another owner holds it. Throws when Redis is unreachable. */
export async function acquireRunLease(runId: string, opts: AcquireOptions = {}): Promise<RunLease | null> {
  const client = opts.client ?? (sharedRedis as unknown as LeaseRedis);
  const ttlMs = opts.ttlMs ?? RUN_LEASE_TTL_MS;
  const token = opts.token ?? randomUUID();
  const key = runLeaseKey(runId);

  const got = await client.set(key, token, "PX", ttlMs, "NX");
  if (got !== "OK") return null;

  let lostFlag = false;
  // Monotonic clock: a wall-clock jump must not fake (or hide) a lost lease.
  const now = (): number => performance.now();
  let lastOkAt = now();
  let stopped = false;
  let inFlight = false;

  const markLost = (why: string): void => {
    if (lostFlag) return;
    lostFlag = true;
    lostCount++;
    logger.warn({ runId, why }, "Run lease lost — execution will stop at the next step boundary");
  };

  const timer = setInterval(() => {
    if (stopped || lostFlag || inFlight) return;
    inFlight = true;
    client
      .eval(RENEW_SCRIPT, 1, key, token, ttlMs)
      .then((res) => {
        if (res === 1) lastOkAt = now();
        else markLost("token mismatch or key expired");
      })
      .catch((err: unknown) => {
        // Transient Redis error: keep trying until a full TTL has passed without a successful renewal.
        logger.warn({ runId, err: err instanceof Error ? err.message : String(err) }, "Run lease renewal failed");
        if (now() - lastOkAt >= ttlMs) markLost("renewal failing for a full TTL");
      })
      .finally(() => {
        inFlight = false;
      });
  }, Math.max(1, Math.floor(ttlMs / 3)));
  timer.unref?.();

  return {
    token,
    get lost() {
      return lostFlag || now() - lastOkAt >= ttlMs;
    },
    async release() {
      stopped = true;
      clearInterval(timer);
      try {
        await client.eval(RELEASE_SCRIPT, 1, key, token);
      } catch (err) {
        logger.warn({ runId, err: err instanceof Error ? err.message : String(err) }, "Run lease release failed (TTL will expire it)");
      }
    },
  };
}
