/**
 * In-process login hash cost bench (YENI-16). Mimics the password comparison
 * in auth.service.ts login (bcryptjs compare) and compares against cost 10
 * and a libuv-threadpool KDF (node:crypto scrypt, measurement only).
 *
 *   node scripts/bench-login-hash.mjs [--levels 1,5,20,50] [--reps 3]
 *
 * Worker pool mode (YENI-16b): run under tsx so the TS helper can be imported,
 *   pnpm exec tsx scripts/bench-login-hash.mjs --only bcryptjs-12,bcryptjs-12-pool
 * `--only` restricts the cases; `bcryptjs-12-pool` uses auth/password-hash.ts.
 *
 * Optional BENCH_REQUIRE_FROM: path of a package.json used to resolve bcryptjs.
 * No dependency is added by this script.
 */
import { createRequire } from "node:module";
import { performance, monitorEventLoopDelay } from "node:perf_hooks";
import crypto from "node:crypto";
import os from "node:os";

const require = createRequire(process.env.BENCH_REQUIRE_FROM ?? import.meta.url);
const bcrypt = require("bcryptjs");

const arg = (n, d) => {
  const i = process.argv.indexOf(`--${n}`);
  return i > -1 ? process.argv[i + 1] : d;
};
const levels = arg("levels", "1,5,20,50").split(",").map(Number);
const reps = Number(arg("reps", "3"));
const pw = crypto.randomBytes(16).toString("hex");

const pct = (a, p) => a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))];

async function run(name, fn, conc) {
  const lat = [];
  const h = monitorEventLoopDelay({ resolution: 10 });
  h.enable();
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const total = conc * reps;
  let started = 0;
  const worker = async () => {
    while (started < total) {
      started++;
      const s = performance.now();
      await fn();
      lat.push(performance.now() - s);
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  const wall = performance.now() - t0;
  h.disable();
  const cpu = process.cpuUsage(cpu0);
  lat.sort((a, b) => a - b);
  return {
    name, conc, n: total,
    p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99),
    rps: (total / wall) * 1000,
    elMaxMs: h.max / 1e6, elP99Ms: h.percentile(99) / 1e6,
    cpuMs: (cpu.user + cpu.system) / 1000, wallMs: wall,
  };
}

const h12 = bcrypt.hashSync(pw, 12);
const h10 = bcrypt.hashSync(pw, 10);
const salt = crypto.randomBytes(16);
const scryptAsync = () =>
  new Promise((res, rej) =>
    crypto.scrypt(pw, salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))),
  );

const cases = [
  ["bcryptjs-12", () => bcrypt.compare(pw, h12)],
  ["bcryptjs-10", () => bcrypt.compare(pw, h10)],
  ["scrypt-threadpool", scryptAsync],
];
const only = arg("only", "").split(",").filter(Boolean);
let pool;
if (only.includes("bcryptjs-12-pool")) {
  pool = await import("../src/modules/auth/password-hash.ts");
  cases.push(["bcryptjs-12-pool", () => pool.comparePassword(pw, h12)]);
}

console.log(`cores=${os.cpus().length} load=${os.loadavg().map((x) => x.toFixed(1)).join("/")} node=${process.version}`);
console.log("name,conc,n,p50ms,p95ms,p99ms,per_sec,el_p99ms,el_maxms,cpu_ms,wall_ms,load1");
for (const [name, fn] of cases) {
  if (only.length && !only.includes(name)) continue;
  for (const c of levels) {
    const r = await run(name, fn, c);
    console.log([r.name, r.conc, r.n, r.p50, r.p95, r.p99, r.rps, r.elP99Ms, r.elMaxMs, r.cpuMs, r.wallMs]
      .map((x) => (typeof x === "number" ? x.toFixed(1) : x)).concat(os.loadavg()[0].toFixed(1)).join(","));
  }
}

if (pool) await pool.shutdownPasswordPool();
