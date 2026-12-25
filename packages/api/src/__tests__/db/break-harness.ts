/**
 * Breaks a worker at every write to the database, one after the other. Nothing in the product knows about it: the product's own client is
 * wrapped before `lib/db` is loaded (it takes `globalThis.basePrisma` when there is one).
 *
 * Every transaction that writes has two moments: `lost` (the worker is gone before the commit, so the write never happened) and `kept`
 * (the write is there, the worker is gone before it knows). From then on nothing the worker does reaches the database, the queue, the
 * model or a tool: every call of its is refused, so that it also lets go of what it held in memory, as a process that is no more.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { TEST_DB_URL, TEST_RUNTIME_DB_URL } from "./db-harness";

export class Worker {
  dead = false;
  /** Moments passed so far, each with what was written and the how-manieth of its kind it is: `kept: Run.update (2)`. */
  readonly passed: string[];
  /** The moment at which this worker broke. */
  broke: string | null = null;
  private readonly end: { promise: Promise<"dead">; resolve: () => void };
  /** Breaks at the n-th moment or at the one with this name (0: never). Workers of one run share `passed`: the one that reaches the moment breaks. */
  constructor(private readonly breakAt: number | string = 0, passed: string[] = []) {
    this.passed = passed;
    let resolve!: (v: "dead") => void;
    const promise = new Promise<"dead">((r) => { resolve = r; });
    this.end = { promise, resolve: () => resolve("dead") };
  }
  get died() { return this.end.promise; }
  /** True: the worker is gone from here on. */
  moment(what: string): boolean {
    if (this.dead) return true;
    const name = `${what} (${this.passed.filter((p) => p.replace(/ \(\d+\)$/, "") === what).length + 1})`;
    this.passed.push(name);
    if (name !== this.breakAt && this.passed.length !== this.breakAt) return false;
    this.dead = true;
    this.broke = name;
    this.end.resolve();
    return true;
  }
}

class Gone extends Error { constructor() { super("the worker is gone"); this.name = "Gone"; } }
type Tx = { writes: string[]; worker: Worker };
const workers = new AsyncLocalStorage<Worker>();
const transactions = new AsyncLocalStorage<Tx | undefined>();
const never = <T>(): Promise<T> => Promise.reject(new Gone());

export const asWorker = <T>(worker: Worker, fn: () => Promise<T>): Promise<T> => workers.run(worker, fn);
/** For everything outside the database that a worker does: nothing any more once it is gone. */
export async function alive(): Promise<void> { if (workers.getStore()?.dead) await never(); }

const WRITES = new Set(["create", "createMany", "createManyAndReturn", "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"]);
/** The text of a raw statement when it changes rows. Binding the tenant and taking a lock change none. */
function rawWrite(args: unknown): string | null {
  const a = args as { strings?: readonly string[]; sql?: string } | [string | readonly string[]];
  const text = (Array.isArray(a) ? [a[0]].flat().join("?") : a.strings?.join("?") ?? a.sql ?? "").trim();
  const verb = /(?:^|\)\s*|\bAS\s*(?:MATERIALIZED\s*)?\(\s*)(insert\s+into|update|delete\s+from)\s+"?(\w+)/i.exec(text);
  return verb ? `raw ${verb[1]!.toLowerCase()} ${verb[2]}` : null;
}

async function inTransaction<T>(run: (tx: Tx) => Promise<T>): Promise<T> {
  const worker = workers.getStore();
  if (!worker || transactions.getStore()) return run({ writes: [], worker: new Worker() });
  if (worker.dead) return never();
  const tx: Tx = { writes: [], worker };
  let result: T;
  try {
    result = await run(tx);
  } catch (err) {
    if (worker.dead) return never();
    throw err;
  }
  if (tx.writes.length ? worker.moment(`kept: ${tx.writes.join(", ")}`) : worker.dead) return never();
  return result;
}

/** Called inside the transaction when its work is done, directly before the commit. */
function beforeCommit(tx: Tx): void {
  if (tx.writes.length ? tx.worker.moment(`lost: ${tx.writes.join(", ")}`) : tx.worker.dead) throw new Gone();
}

type Anything = Record<string | symbol, unknown>;
function wrap(client: object): object {
  return new Proxy(client, {
    get(target, key) {
      const value = (target as Anything)[key];
      if (key === "$extends") return (ext: unknown) => wrap((value as (e: unknown) => object).call(target, ext));
      if (key !== "$transaction") return typeof value === "function" && String(key).startsWith("$") ? (value as () => unknown).bind(target) : value;
      const start = (value as (...a: unknown[]) => Promise<unknown>).bind(target);
      return (work: unknown, options?: unknown) => {
        if (typeof work !== "function") return inTransaction((tx) => transactions.run(tx, async () => start(work, options)));
        return inTransaction((tx) => start((db: unknown) => transactions.run(tx, async () => {
          const result = await (work as (db: unknown) => Promise<unknown>)(db);
          beforeCommit(tx);
          return result;
        }), options));
      };
    },
  });
}

/** Call before anything of the product is loaded. */
export function installBreakableClient(): void {
  const u = new URL((TEST_RUNTIME_DB_URL ?? TEST_DB_URL)!);
  u.searchParams.set("connection_limit", "10");
  u.searchParams.set("pool_timeout", "20");
  const raw = new PrismaClient({ datasources: { db: { url: u.toString() } }, log: [] });
  const watched = raw.$extends({
    query: {
      async $allOperations({ model, operation, args, query }: { model?: string; operation: string; args: unknown; query: (a: unknown) => Promise<unknown> }) {
        const worker = workers.getStore();
        if (!worker) return query(args);
        const write = model ? (WRITES.has(operation) ? `${model}.${operation}` : null) : rawWrite(args);
        const tx = transactions.getStore();
        if (tx) {
          if (worker.dead) throw new Gone();
          const result = await query(args);
          if (write) tx.writes.push(write);
          return result;
        }
        if (worker.dead || (write && worker.moment(`lost: ${write}`))) return never();
        const result = await query(args).catch((err: unknown) => { if (worker.dead) return never(); throw err; });
        if (write ? worker.moment(`kept: ${write}`) : worker.dead) return never();
        return result;
      },
    },
  } as never);
  (globalThis as unknown as { basePrisma?: unknown }).basePrisma = wrap(watched as object);
}

export type QueuedJob = { id: string; data: Record<string, unknown>; attempts: number; attemptsMade: number; attemptsStarted: number; stalledCounter: number };

/** The queue as BullMQ keeps it, as far as the runner sees it: a job of a dead worker comes back, one that failed is tried again. */
export class TestQueue {
  waiting: QueuedJob[] = [];
  errors: string[] = [];
  readonly known = new Map<string, QueuedJob & { state: string }>();
  /** The same job once more, for a second worker beside the first. */
  double(): void {
    const job = this.waiting[0]!;
    const copy = { ...job, id: randomUUID(), data: { ...job.data }, state: "waiting" };
    this.known.set(copy.id, copy);
    this.waiting.push(copy);
  }
  add = async (_name: string, data: Record<string, unknown>, opts: { jobId?: string; attempts?: number } = {}) => {
    await alive();
    const id = opts.jobId ?? randomUUID();
    const there = this.known.get(id);
    if (there) return there;
    const job = { id, data: { ...data }, attempts: opts.attempts ?? 1, attemptsMade: 0, attemptsStarted: 0, stalledCounter: 0, state: "waiting" };
    this.known.set(id, job);
    this.waiting.push(job);
    return job;
  };
  getJob = async (id: string) => {
    await alive();
    const job = this.known.get(id);
    return job && { ...job, getState: async () => job.state, remove: async () => { this.known.delete(id); this.waiting = this.waiting.filter((j) => j.id !== id); } };
  };
  getJobs = async () => { await alive(); return [...this.known.values()].filter((j) => j.state === "waiting" || j.state === "active"); };

  /** One pickup of the next job. Returns whether its worker died. */
  async work(processor: (job: unknown, token?: string) => Promise<void>, worker: Worker): Promise<boolean> {
    const job = this.waiting.shift() as (QueuedJob & { state: string }) | undefined;
    if (!job) throw new Error("no job");
    job.state = "active";
    job.attemptsStarted += 1;
    let delayed = false;
    const handle = {
      id: job.id, data: job.data, opts: { attempts: job.attempts }, attemptsMade: job.attemptsMade, attemptsStarted: job.attemptsStarted, stalledCounter: job.stalledCounter,
      updateData: async (data: Record<string, unknown>) => { await alive(); job.data = data; }, moveToDelayed: async () => { await alive(); delayed = true; },
    };
    const again = () => { job.state = "waiting"; this.waiting.push(job); };
    const work = asWorker(worker, () => processor(handle, "lock")).then(() => "done" as const, (err: Error) => err);
    let end = await Promise.race([work, worker.died]);
    if (worker.dead) {
      await Promise.race([work, new Promise((r) => setTimeout(r, 3_000))]);
      end = "dead";
    }
    if (end === "dead") { job.stalledCounter += 1; again(); return true; }
    if (end === "done") { job.state = "completed"; return false; }
    if (delayed) { again(); return false; }
    this.errors.push(end.stack ?? end.message);
    job.attemptsMade += 1;
    if (job.attemptsMade < job.attempts) again(); else job.state = "failed";
    return false;
  }
}
