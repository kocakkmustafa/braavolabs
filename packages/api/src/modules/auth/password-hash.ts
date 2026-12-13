/**
 * Password hashing/comparison off the main thread (YENI-16b).
 *
 * bcryptjs is pure JS: a cost-12 compare burns about half a second of CPU and,
 * run on the main thread, stalls every other request in the process. This
 * module runs the same bcryptjs primitive inside a small fixed pool of
 * worker_threads. Hash format ($2a/$2b) and cost are unchanged, so existing
 * hashes keep verifying and no migration is needed.
 *
 * The worker is an inline (eval) script that loads bcryptjs from the path
 * resolved here, so it works identically under vitest/tsx and from dist/.
 */
import { Worker } from "node:worker_threads";
import os from "node:os";

export const DEFAULT_COST = 12;

type Job = {
  id: number;
  op: "hash" | "compare";
  a: string;
  b: string | number;
  resolve: (v: string | boolean) => void;
  reject: (e: Error) => void;
};

const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const bcrypt = require(workerData.bcryptPath);
parentPort.on("message", (m) => {
  try {
    const value = m.op === "hash" ? bcrypt.hashSync(m.a, m.b) : bcrypt.compareSync(m.a, m.b);
    parentPort.postMessage({ id: m.id, value });
  } catch (e) {
    parentPort.postMessage({ id: m.id, error: (e && e.message) || String(e) });
  }
});
`;

export function poolSize(): number {
  const raw = Number(process.env.PASSWORD_HASH_POOL_SIZE);
  if (Number.isInteger(raw) && raw >= 1) return Math.min(raw, 32);
  const cores = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  return Math.min(4, Math.max(1, cores - 1));
}

type Slot = { worker: Worker; current: Job | null };

let slots: Slot[] | null = null;
const queue: Job[] = [];
let nextId = 1;
let bcryptPath: string | null = null;

function resolveBcrypt(): string {
  if (!bcryptPath) bcryptPath = require.resolve("bcryptjs");
  return bcryptPath;
}

function spawn(slot: Slot | null): Slot {
  const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { bcryptPath: resolveBcrypt() } });
  worker.unref(); // an idle pool must never keep the process (or a test run) alive
  const s: Slot = slot ?? { worker, current: null };
  s.worker = worker;
  s.current = null;
  worker.on("message", (m: { id: number; value?: string | boolean; error?: string }) => {
    const job = s.current;
    if (!job || job.id !== m.id) return;
    s.current = null;
    if (m.error !== undefined) job.reject(new Error(`password hash worker error: ${m.error}`));
    else job.resolve(m.value as string | boolean);
    pump();
  });
  const fail = (err: Error) => {
    const job = s.current;
    s.current = null;
    if (slots && slots.includes(s)) spawn(s); // reopen a dead worker
    if (job) job.reject(err);
    pump();
  };
  worker.on("error", (e) => fail(e instanceof Error ? e : new Error(String(e))));
  worker.on("exit", (code) => {
    if (s.worker !== worker) return; // already replaced
    if (slots && slots.includes(s)) fail(new Error(`password hash worker exited with code ${code}`));
  });
  return s;
}

function ensurePool(): Slot[] {
  if (!slots) {
    slots = [];
    const n = poolSize();
    for (let i = 0; i < n; i++) slots.push(spawn(null));
  }
  return slots;
}

function pump(): void {
  if (!slots) return;
  for (const s of slots) {
    if (queue.length === 0) break; // fall through to the unref sweep below
    if (s.current) continue;
    const job = queue.shift()!;
    s.current = job;
    s.worker.ref(); // keep the process alive only while work is in flight
    try {
      s.worker.postMessage({ id: job.id, op: job.op, a: job.a, b: job.b });
    } catch (e) {
      s.current = null;
      job.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  for (const s of slots) if (!s.current) s.worker.unref();
}

function submit(op: Job["op"], a: string, b: string | number): Promise<string | boolean> {
  return new Promise((resolve, reject) => {
    ensurePool();
    queue.push({ id: nextId++, op, a, b, resolve, reject });
    pump();
  });
}

export async function hashPassword(password: string, cost: number = DEFAULT_COST): Promise<string> {
  return (await submit("hash", password, cost)) as string;
}

/** Resolves true only on a confirmed match; a worker failure rejects, never yields true. */
export async function comparePassword(password: string, hash: string): Promise<boolean> {
  const out = await submit("compare", password, hash);
  return out === true;
}

/** Test-only hooks; not used on the production path. */
export const __testing = {
  /** Terminate worker `i` abruptly (simulates a crash). Pool must reopen it. */
  killWorker(i: number): Promise<number> {
    if (!slots || !slots[i]) throw new Error("no such worker");
    return slots[i].worker.terminate();
  },
};

/** Terminate the pool (tests, graceful shutdown). Pending jobs are rejected. */
export async function shutdownPasswordPool(): Promise<void> {
  const current = slots;
  slots = null;
  const err = new Error("password hash pool shut down");
  for (const j of queue.splice(0)) j.reject(err);
  if (!current) return;
  await Promise.all(
    current.map(async (s) => {
      const j = s.current;
      s.current = null;
      if (j) j.reject(err);
      await s.worker.terminate();
    }),
  );
}
