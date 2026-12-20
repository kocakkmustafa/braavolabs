// BRA-007 (ii): smoke tests of scripts/restore-drill-remote.sh against a REAL PostgreSQL.
// restore-drill.test.mjs fakes psql and so cannot show what a real server does with the script's
// signal handling, its restore deadline, its watchdog drop (DROP DATABASE ... WITH (FORCE) must really end a
// restoring session) or a failing CREATE/ALTER. Here a throw-away cluster (initdb on a free port, trust auth,
// 127.0.0.1 only, inside a test-created temp directory) plays the production PostgreSQL: a live database
// `aicos_prod` is filled, a REAL pg_dump of it is the "newest dump", and the script runs unchanged in `full`
// mode. Only the host plumbing stays faked (sudo, docker, flock, date, free, df, journalctl: there is no Docker
// here); every `docker exec <backup> psql ...` is passed to the real psql of that cluster.
//
// What is real: PostgreSQL, pg_dump/gunzip/psql, bash signal handling, GNU timeout, the DROP ... FORCE.
// What is NOT (limits, stated so nobody reads more into a green run): the container boundary (in production
// the restore runs INSIDE the backup container; killing a `docker exec` client does not stop the in-container
// process, this test cannot show that), the 1200 s timeout value itself (a 3 s one is injected through the
// docker shim to prove the mechanism), memory/disk readings (faked numbers), and the ALTER failure (injected
// in the psql wrapper after a REAL CREATE, because no real role/setting makes this ALTER fail).
// Skipped, with the reason printed, when no PostgreSQL server binaries / GNU timeout are available or when run
// as root (initdb refuses). No production data, no network, no secrets (trust auth, throw-away cluster).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/restore-drill-remote.sh");

const which = (name) => spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8" }).stdout.trim();
function findPgBin() {
  const need = ["initdb", "pg_ctl", "psql", "pg_dump"];
  const dirs = [];
  const onPath = which("initdb");
  if (onPath) dirs.push(dirname(onPath));
  for (const base of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base).sort().reverse()) {
      if (/^postgresql(@?\d+)?$/.test(d) || /^\d+$/.test(d)) dirs.push(join(base, d, "bin"));
    }
  }
  return dirs.find((d) => need.every((n) => existsSync(join(d, n)))) ?? null;
}
const PGBIN = findPgBin();
const TIMEOUT_BIN = which("timeout");
const skipReason =
  process.getuid?.() === 0 ? "running as root (initdb refuses)"
  : !PGBIN ? "no PostgreSQL server binaries (initdb, pg_ctl, psql, pg_dump) found"
  : !TIMEOUT_BIN ? "no GNU timeout on PATH"
  : "";
const SKIP = skipReason ? { skip: skipReason } : {};
if (skipReason) console.log("# restore-drill real-PG smoke tests skipped: " + skipReason);
// CI sets REQUIRE_REAL_PG=1: there a skip is a failure (a green run must mean the real-Postgres tests ran).
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres restore-drill tests cannot run: " + skipReason);
  });
}

let tmp, pgdata, port, liveDumpSql;
const pg = (bin) => join(PGBIN, bin);
const baseArgs = () => ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"];
function sql(query, db = "postgres", user = "postgres") {
  const a = baseArgs(); a[a.indexOf("postgres")] = user;
  const r = spawnSync(pg("psql"), [...a, "-d", db, "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query + " " + r.stderr);
  return r.stdout.trim();
}
const dbExists = () => sql("SELECT count(*) FROM pg_database WHERE datname = 'aicos_restore_probe'");
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-restore-realpg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);

  sql("CREATE DATABASE aicos_prod");
  sql(`
    CREATE TABLE tenants (id text PRIMARY KEY, name text);
    CREATE TABLE users (id text PRIMARY KEY, tenant_id text REFERENCES tenants(id), email text);
    CREATE TABLE runs (id text PRIMARY KEY, tenant_id text);
    CREATE TABLE approvals (id text PRIMARY KEY, run_id text);
    CREATE TABLE _prisma_migrations (migration_name text, finished_at timestamptz);
    CREATE INDEX users_tenant_idx ON users (tenant_id);
    ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY runs_all ON runs USING (true);
    INSERT INTO tenants SELECT 't' || g, 'tenant ' || g FROM generate_series(1, 5) g;
    INSERT INTO users SELECT 'u' || g, 't' || (1 + g % 5), 'user' || g || '@example.test' FROM generate_series(1, 40) g;
    INSERT INTO runs SELECT 'r' || g, 't' || (1 + g % 5) FROM generate_series(1, 25) g;
    INSERT INTO approvals SELECT 'a' || g, 'r' || g FROM generate_series(1, 10) g;
    INSERT INTO _prisma_migrations VALUES ('20261121100000_email_suppression', now());
    CREATE ROLE drill_limited LOGIN NOCREATEDB NOSUPERUSER;
    GRANT SELECT ON ALL TABLES IN SCHEMA public TO drill_limited;
  `, "aicos_prod");
  const d = spawnSync(pg("pg_dump"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "--no-owner", "--no-acl", "-d", "aicos_prod"], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(d.status, 0, "pg_dump failed: " + d.stderr);
  liveDumpSql = d.stdout;
  assert.match(liveDumpSql, /PostgreSQL database dump complete/);
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

// A real dump, optionally with a pg_sleep injected before the trailer so the restore takes a while.
function dumpGz(dir, sleepSeconds = 0) {
  const text = sleepSeconds ? liveDumpSql.replace("-- PostgreSQL database dump complete", `SELECT pg_sleep(${sleepSeconds});\n-- PostgreSQL database dump complete`) : liveDumpSql;
  assert.ok(!sleepSeconds || text.includes("pg_sleep"), "sleep marker not injected");
  const f = join(dir, "dump.sql.gz");
  writeFileSync(f, gzipSync(text));
  return f;
}

function harness(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-restore-drill-realpg-"));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const state = join(dir, "state"); mkdirSync(state);
  const exe = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o700); };
  const fixture = dumpGz(dir, opts.sleep ?? 0);
  const now = Math.floor(Date.now() / 1000);

  exe("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
  exe("flock", "exit 0");
  exe("date", ['case "$*" in', '  "-u +%H") echo 02;;', '  "-u +%s") exec /bin/date -u +%s;;', '  *) exit 1;;', 'esac'].join("\n"));
  exe("free", 'm=900; [ -f "$STATE/restoring" ] && m="${FX_MEM_DURING:-900}"\necho "              total        used        free      shared  buff/cache   available"\necho "Mem:           1900         800         100           5         900         $m"');
  exe("df", 'd=5000; [ -f "$STATE/restoring" ] && [ -n "${FX_DISK_DURING:-}" ] && d="$FX_DISK_DURING"\necho "Filesystem 1048576-blocks Used Available Capacity Mounted on"\necho "/dev/x 20000 1000 $d 10% /var/lib/docker"');
  exe("journalctl", 'echo "kernel: unrelated line"');
  // psql wrapper: the real psql of the throw-away cluster. A call without -c is the restore stream: it marks
  // "restoring" for the faked free/df readings. FX_PGUSER picks the role; FX_ALTER_FAIL injects the ALTER failure.
  exe("psql", [
    'args=("$@"); hasc=0; for a in "${args[@]}"; do [ "$a" = -c ] && hasc=1; done',
    'if [ "${FX_ALTER_FAIL:-0}" = 1 ]; then for a in "${args[@]}"; do case "$a" in "ALTER DATABASE"*) exit 1;; esac; done; fi',
    'if [ "$hasc" = 0 ]; then touch "$STATE/restoring"; trap \'rm -f "$STATE/restoring"\' EXIT; fi',
    '"$REAL_PSQL" -h 127.0.0.1 -p "$FX_PGPORT" -U "${FX_PGUSER:-postgres}" "$@" 2>>"$STATE/psql.err"',
    'rc=$?; exit $rc',
  ].join("\n"));
  exe("docker", [
    'echo "docker $*" >> "$RECORD"',
    'case "$1" in',
    '  inspect) echo true; exit 0;;',
    '  info) echo "/var/lib/docker"; exit 0;;',
    '  stats) echo "20.5%"; exit 0;;',
    '  exec) shift;;',
    '  *) exit 2;;',
    'esac',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -e) shift; case "$1" in DUMP=*) export DUMP="$FIXTURE";; *=*) export "$1";; *) ;; esac; shift;;',
    '    -i) shift;;',
    '    aicos-backup) shift; break;;',
    '    *) shift;;',
    '  esac',
    'done',
    'case "$*" in',
    '  "sh -c ls -1 /backups/"*) echo /backups/aicos_prod_20261202-030000.sql.gz; exit 0;;',
    // rehearse: the fresh dump (the fixture stands in for it), its hash prefix and the off-site step
    '  "timeout 300 sh -c set -e; set -o pipefail;"*pg_dump*) echo /backups/aicos_prod_20261221-010000.sql.gz; exit 0;;',
    '  "sh -c sha256sum "*) echo 0123456789abcdef; exit 0;;',
    '  "sh -c if [ -n "*BACKUP_S3_BUCKET*) echo not-configured; exit 0;;',
    '  "stat -c %s "*) echo $((50 * 1048576)); exit 0;;',
    '  "stat -c %Y "*) echo $((FX_NOW - 5 * 3600)); exit 0;;',
    '  "sh -c pgrep -x pg_dump"*) echo "rc=1"; exit 0;;',
    '  "sh -c for t in timeout"*) echo "rc=0"; exit 0;;',
    '  *"gzip -t"*) gzip -t "$FIXTURE"; exit $?;;',
    '  *"dump complete"*) gunzip -c "$FIXTURE" | tail -n 5 | grep -q "PostgreSQL database dump complete"; exit $?;;',
    // timeout N sh -c '<pipeline>': the REAL GNU timeout (N kept, or replaced by FX_TIMEOUT_S to shorten the deadline).
    '  timeout*) shift; n="$1"; shift; exec "$REAL_TIMEOUT" "${FX_TIMEOUT_S:-$n}" "$@";;',
    '  psql*) exec "$@";;',
    'esac',
    'exit 3',
  ].join("\n"));

  const env = {
    PATH: bin + ":" + dirname(which("gunzip")) + ":/usr/bin:/bin",
    HOME: dir, STATE: state, RECORD: join(dir, "record"), FIXTURE: fixture,
    REAL_PSQL: pg("psql"), REAL_TIMEOUT: TIMEOUT_BIN, FX_PGPORT: String(port), FX_NOW: String(now),
    ...opts.env,
  };
  const args = [SCRIPT, opts.mode ?? "full"];
  return {
    dir, env, state,
    psqlErr: () => (existsSync(join(state, "psql.err")) ? readFileSync(join(state, "psql.err"), "utf8").slice(-1200) : ""),
    runSync() {
      const t0 = Date.now();
      const r = spawnSync("/bin/bash", args, { encoding: "utf8", env, timeout: 90000 });
      return { status: r.status, signal: r.signal, stdout: r.stdout, stderr: r.stderr, ms: Date.now() - t0, record: existsSync(env.RECORD) ? readFileSync(env.RECORD, "utf8") : "" };
    },
    runAsync() {
      const t0 = Date.now();
      const child = spawn("/bin/bash", args, { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "";
      child.stdout.on("data", (d) => (stdout += d)); child.stderr.on("data", (d) => (stderr += d));
      const done = new Promise((res) => child.on("close", (status, signal) => res({ status, signal, stdout, stderr, ms: Date.now() - t0 })));
      return { child, done };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 20000, step = 100) { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (cond()) return true; await sleep(step); } return false; }
const lines = (r) => r.stdout.split("\n").filter(Boolean);
const restoreSessions = () => Number(sql("SELECT count(*) FROM pg_stat_activity WHERE datname = 'aicos_restore_probe'"));

test("real PG: full PASS: real dump restored into the throw-away database, counts compared with the live one, database dropped and proven gone", SKIP, () => {
  const h = harness();
  try {
    const r = h.runSync();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = lines(r);
    for (const l of ["result: PASS", "restore ok: yes", "watchdog tripped: no", "temp db dropped: yes", "table count equal: yes", "rls table count equal: yes", "newest migration equal: yes", "selected tables restored<=live: yes",
      // fixture rows: tenants 5, users 40, runs 25, approvals 10 (REAL restore, REAL counts -> buckets)
      "tenants rows restored: 5-19", "tenants rows live: 5-19", "users rows restored: 20-99", "users rows live: 20-99",
      "runs rows restored: 20-99", "runs rows live: 20-99", "approvals rows restored: 5-19", "approvals rows live: 5-19"]) {
      assert.ok(out.includes(l), "missing line: " + l + "\n" + r.stdout);
    }
    assert.equal(dbExists(), "0", "the throw-away database must be gone");
    assert.match(r.record, /timeout 1200 sh -c/, "the production deadline (1200 s) is what the script asks for");
    assert.equal(sql("SELECT count(*) FROM tenants", "aicos_prod"), "5", "the live database is untouched");
  } finally { h.cleanup(); }
});

test("real PG: a stale watchdog flag left by a crashed earlier run does not turn a healthy run into a FAIL", SKIP, () => {
  const h = harness();
  try {
    writeFileSync(join(h.dir, ".aicos-restore-drill.tripped"), ""); // HOME is the harness dir
    const r = h.runSync();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const out = lines(r);
    for (const l of ["result: PASS", "restore ok: yes", "watchdog tripped: no"]) assert.ok(out.includes(l), "missing line: " + l + "\n" + r.stdout);
    assert.ok(!existsSync(join(h.dir, ".aicos-restore-drill.tripped")), "the flag is removed after the run");
  } finally { h.cleanup(); }
});

test("real PG: SIGTERM during the restore: the trap runs (after the in-flight restore step ends), exit 66, the throw-away database is dropped and proven gone", SKIP, async () => {
  const h = harness({ sleep: 6 });
  try {
    const { child, done } = h.runAsync();
    assert.ok(await waitFor(() => existsSync(join(h.state, "restoring")) && dbExists() === "1"), "restore never started");
    const termAt = Date.now();
    child.kill("SIGTERM");
    const r = await done;
    // Two observations recorded by this test: (1) bash runs the TERM trap only after the foreground command (the
    // restore pipeline, here a 6 s pg_sleep) has returned; (2) the trap then runs while that command's `>/dev/null`
    // is still in force, so the evidence lines must go to fd 3 (a copy of the original stdout) or they are lost
    // (this test found that: the database was dropped, but "temp db dropped" / "result" were never printed).
    assert.equal(r.status, 66, `status=${r.status} signal=${r.signal}\n` + r.stdout + r.stderr + "\npsql: " + h.psqlErr());
    const out = lines(r);
    assert.ok(out.includes("temp db dropped: yes"), r.stdout);
    assert.ok(out.includes("result: FAIL"), r.stdout);
    assert.equal(dbExists(), "0");
    assert.equal(restoreSessions(), 0, "no restoring session may outlive the run");
    console.log(`# SIGTERM observation: the script ended ${Date.now() - termAt} ms after the signal (the trap waited for the foreground restore step)`);
  } finally { h.cleanup(); }
});

test("real PG: the restore deadline (real GNU timeout, shortened to 3 s) kills a stuck restore: FAIL, exit 20, database dropped", SKIP, () => {
  const h = harness({ sleep: 30, env: { FX_TIMEOUT_S: "3" } });
  try {
    const r = h.runSync();
    assert.equal(r.status, 20, r.stdout + r.stderr);
    const out = lines(r);
    for (const l of ["restore ok: no", "watchdog tripped: no", "temp db dropped: yes", "result: FAIL"]) assert.ok(out.includes(l), "missing " + l + "\n" + r.stdout);
    assert.ok(r.ms < 25000, "the deadline must end the 30 s sleep early, took " + r.ms + " ms");
    assert.equal(dbExists(), "0");
    assert.equal(restoreSessions(), 0, "the killed restore's backend must be gone");
  } finally { h.cleanup(); }
});

test("real PG: watchdog disk trigger: free disk collapsing during the restore makes DROP ... WITH (FORCE) end the REAL restoring session: FAIL, tripped, dropped", SKIP, () => {
  const h = harness({ sleep: 30, env: { FX_DISK_DURING: "100", DRILL_WATCHDOG_INTERVAL_S: "1" } });
  try {
    const r = h.runSync();
    assert.equal(r.status, 20, r.stdout + r.stderr);
    const out = lines(r);
    for (const l of ["watchdog tripped: yes", "restore ok: no", "temp db dropped: yes", "result: FAIL"]) assert.ok(out.includes(l), "missing " + l + "\n" + r.stdout + "\npsql: " + h.psqlErr());
    assert.ok(r.ms < 20000, "FORCE must end the 30 s restore session within a few seconds, took " + r.ms + " ms");
    assert.equal(dbExists(), "0");
    assert.equal(restoreSessions(), 0);
  } finally { h.cleanup(); }
});

test("real PG: a REAL failing CREATE (role without CREATEDB): FAIL exit 20, nothing was created, nothing dropped, no 'temp db dropped' claim", SKIP, () => {
  const h = harness({ env: { FX_PGUSER: "drill_limited" } });
  try {
    sql("CREATE DATABASE aicos_bystander");
    const r = h.runSync();
    assert.equal(r.status, 20, r.stdout + r.stderr);
    const out = lines(r);
    assert.ok(out.includes("restore ok: no") && out.includes("result: FAIL"), r.stdout);
    assert.ok(!out.some((l) => l.startsWith("temp db dropped")), "CREATED was never set, so no drop claim\n" + r.stdout);
    assert.equal(dbExists(), "0");
    assert.equal(sql("SELECT count(*) FROM pg_database WHERE datname = 'aicos_bystander'"), "1", "no other database is touched");
    assert.ok(!/DROP DATABASE/.test(r.record + ""), "no DROP may be issued when CREATE failed");
    sql("DROP DATABASE aicos_bystander");
  } finally { h.cleanup(); }
});

test("real PG: ALTER failure after a REAL CREATE (failure injected in the psql wrapper): the trap drops the database this run created", SKIP, () => {
  const h = harness({ env: { FX_ALTER_FAIL: "1" } });
  try {
    const r = h.runSync();
    assert.equal(r.status, 20, r.stdout + r.stderr);
    const out = lines(r);
    assert.ok(out.includes("restore ok: no") && out.includes("temp db dropped: yes") && out.includes("result: FAIL"), r.stdout);
    assert.equal(dbExists(), "0", "the CREATEd database must not be left behind");
  } finally { h.cleanup(); }
});

test("real PG: a pre-existing database of the throw-away name stops the run (NOT RUN) and is never dropped", SKIP, () => {
  const h = harness();
  try {
    sql("CREATE DATABASE aicos_restore_probe");
    const r = h.runSync();
    assert.equal(r.status, 10, r.stdout + r.stderr);
    assert.ok(lines(r).includes("not run reason: temp-db-exists") && lines(r).includes("result: NOT-RUN"), r.stdout);
    assert.equal(dbExists(), "1", "a database this run did not create must survive");
    sql("DROP DATABASE aicos_restore_probe");
  } finally { h.cleanup(); }
});

// BRA-007: the runbook's manual cleanup lines (docs/runbooks/backup-restore.md, fenced block `cleanup-drill`) are
// the commands an operator runs after a cut-off `full` run. They are read from the runbook, checked statically
// (never the live database name, always -d postgres, one write) and run unchanged (through the same sudo/docker
// shims) against the real cluster, with a leftover throw-away database that still has a connected session.
test("real PG: the runbook's manual cleanup lines drop a leftover throw-away database, end its session and leave aicos_prod untouched", SKIP, async () => {
  const runbook = readFileSync(join(ROOT, "docs/runbooks/backup-restore.md"), "utf8");
  const block = runbook.match(/```bash cleanup-drill\n([\s\S]*?)```/)?.[1];
  assert.ok(block, "cleanup block found in the runbook");
  const cmds = block.split("\n").filter((l) => l.trim() && !l.trim().startsWith("#"));
  assert.equal(cmds.length, 5, "A1 A2 A3 B C");
  for (const c of cmds) {
    assert.ok(!c.includes("aicos_prod"), "never names the live database: " + c);
    assert.match(c, /^sudo -n docker exec -e PGDATABASE= aicos-backup psql -X -q (-At )?-d postgres /, "explicit -d postgres, PGDATABASE emptied: " + c);
    assert.ok(!/\b(dropdb|createdb|prune|rm |pg_terminate_backend)\b/.test(c), "no other destructive tool: " + c);
  }
  const writesIn = cmds.filter((c) => /\b(DROP|CREATE|ALTER|DELETE|UPDATE|INSERT|TRUNCATE)\b/i.test(c));
  assert.deepEqual(writesIn, [cmds[3]], "exactly one write line (B)");
  assert.match(cmds[3], /-c "DROP DATABASE IF EXISTS aicos_restore_probe WITH \(FORCE\)"$/);

  const liveState = () => sql(`SELECT (SELECT oid FROM pg_database WHERE datname='aicos_prod') || ':' || (SELECT count(*) FROM tenants) || ':' || (SELECT count(*) FROM users)
    || ':' || (SELECT count(*) FROM runs) || ':' || (SELECT count(*) FROM approvals) || ':' || (SELECT md5(string_agg(id || name, ',' ORDER BY id)) FROM tenants)
    || ':' || (SELECT count(*) FROM pg_database WHERE datname NOT IN ('postgres','template0','template1','aicos_prod','aicos_restore_probe'))`, "aicos_prod");
  const before = liveState();
  const h = harness();
  let holder;
  try {
    sql("CREATE DATABASE aicos_restore_probe");
    sql("CREATE TABLE leftover (id int); INSERT INTO leftover SELECT g FROM generate_series(1, 500) g;", "aicos_restore_probe");
    // a still-connected session of the cut-off restore
    holder = spawn(pg("psql"), [...baseArgs(), "-d", "aicos_restore_probe", "-c", "SELECT pg_sleep(60)"], { stdio: "ignore" });
    for (let i = 0; i < 50 && sql("SELECT count(*) FROM pg_stat_activity WHERE datname = 'aicos_restore_probe'") === "0"; i++) await new Promise((r) => setTimeout(r, 100));
    const run = (c) => spawnSync("/bin/bash", ["-c", c], { encoding: "utf8", env: h.env, timeout: 30000 });
    const a1 = run(cmds[0]); assert.equal(a1.stdout.trim(), "1", a1.stderr);
    const a2 = run(cmds[1]); assert.equal(a2.stdout.trim(), "1", "the connected session is visible: " + a2.stderr);
    const a3 = run(cmds[2]); assert.match(a3.stdout.trim(), /^[0-9]+$/, a3.stderr);
    const b = run(cmds[3]); assert.equal(b.status, 0, b.stderr);
    const c = run(cmds[4]); assert.equal(c.stdout.trim(), "0", "proof line prints 0");
    assert.equal(dbExists(), "0");
    assert.equal(liveState(), before, "the live database (rows, oid, other databases) is unchanged");
    // running it again on a clean cluster is harmless (A1 prints 0, B is IF EXISTS)
    assert.equal(run(cmds[0]).stdout.trim(), "0");
    assert.equal(run(cmds[3]).status, 0);
  } finally {
    if (holder) holder.kill();
    h.cleanup();
    spawnSync(pg("psql"), [...baseArgs(), "-d", "postgres", "-c", "DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)"], { encoding: "utf8" });
  }
});

test("real PG: rehearse: fresh dump restored, BRA-359 applied/rolled back/re-applied and the restricted role checked on the copy only; dropped; live untouched", SKIP, () => {
  const read = (p) => readFileSync(join(ROOT, p), "utf8");
  const fn = read("packages/db/prisma/migrations/20260616000000_tenant_rls/migration.sql").match(/CREATE OR REPLACE FUNCTION current_tenant_id\(\)[\s\S]*?\$\$;/)[0];
  // the live fixture gets what production has: the tenant function and the users policy (before the dump is taken)
  sql(fn, "aicos_prod");
  sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'users') THEN ALTER TABLE users ENABLE ROW LEVEL SECURITY; CREATE POLICY tenant_rls ON users USING (current_tenant_id() IS NULL OR tenant_id = current_tenant_id()); END IF; END $$", "aicos_prod");
  const d = spawnSync(pg("pg_dump"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "--no-owner", "--no-acl", "-d", "aicos_prod"], { encoding: "utf8", maxBuffer: 64 << 20 });
  assert.equal(d.status, 0, d.stderr);
  liveDumpSql = d.stdout; // the "fresh dump" the rehearsal restores
  // production has aicos_app already (NOLOGIN, set up by ops-app-role-setup); the rehearsal refuses to create it
  sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicos_app') THEN CREATE ROLE aicos_app NOLOGIN NOINHERIT; END IF; END $$", "aicos_prod");
  const roleSnap = () => sql("SELECT rolcanlogin || '/' || rolinherit || '/' || (SELECT count(*) FROM pg_auth_members m WHERE m.member = r.oid) FROM pg_roles r WHERE rolname = 'aicos_app'", "postgres");
  const roleBefore = roleSnap();
  const b64 = (p) => Buffer.from(read(p)).toString("base64");
  const h = harness({ mode: "rehearse", env: {
    MIGRATION_SQL_B64: b64("packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql"),
    ROLLBACK_SQL_B64: b64("scripts/tenants-delete-policy-rollback.sql"),
    SETUP_SQL_B64: b64("packages/db/scripts/app-role-setup.sql"),
  } });
  const liveBefore = sql("SELECT relrowsecurity || '/' || (SELECT count(*) FROM pg_policies WHERE tablename = 'tenants') || '/' || (SELECT count(*) FROM tenants) FROM pg_class WHERE oid = 'tenants'::regclass", "aicos_prod");
  try {
    const r = h.runSync();
    assert.equal(r.status, 0, r.stdout + r.stderr + h.psqlErr());
    const out = lines(r);
    for (const l of ["result: PASS", "run mode: rehearse", "fresh dump taken: yes", "fresh dump name: aicos_prod_20261221-010000.sql.gz", "fresh dump sha256 prefix: 0123456789abcdef",
      "fresh dump offsite: not-configured", "restore ok: yes", "rehearsal state restored: before", "rehearsal apply state: applied", "rehearsal rollback state: before",
      "rehearsal reapply state: applied", "rehearsal role setup: yes", "rehearsal role is app: true", "rehearsal unbound tenants all: true", "rehearsal unbound users all: true",
      "rehearsal unbound delete rows: 0", "rehearsal foreign delete rows: 0", "rehearsal bound users own: true", "rehearsal bound tenants all: true",
      "rehearsal ledger denied: true", "rehearsal ok: yes", "temp db dropped: yes", "app role ready: yes",
      "rehearsal role cluster unchanged: yes", "rehearsal references set: yes"]) {
      assert.ok(out.includes(l), "missing line: " + l + "\n" + r.stdout + h.psqlErr());
    }
    assert.equal(dbExists(), "0");
    assert.equal(roleSnap(), roleBefore, "the cluster-wide role is unchanged");
    assert.equal(sql("SELECT relrowsecurity || '/' || (SELECT count(*) FROM pg_policies WHERE tablename = 'tenants') || '/' || (SELECT count(*) FROM tenants) FROM pg_class WHERE oid = 'tenants'::regclass", "aicos_prod"), liveBefore, "live tenants untouched");
  } finally { h.cleanup(); }
});

test("real PG: rehearse without the SQL payload is NOT RUN before anything is created", SKIP, () => {
  const h = harness({ mode: "rehearse" });
  try {
    const r = h.runSync();
    assert.equal(r.status, 10, r.stdout);
    assert.ok(lines(r).includes("not run reason: payload-missing"), r.stdout);
    assert.equal(dbExists(), "0");
  } finally { h.cleanup(); }
});

test("real PG: rehearse refuses (NOT RUN) when aicos_app has a membership: the cluster-wide role is never changed", SKIP, () => {
  sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'drill_grp') THEN CREATE ROLE drill_grp NOLOGIN; END IF; END $$; GRANT drill_grp TO aicos_app", "postgres");
  const read = (p) => Buffer.from(readFileSync(join(ROOT, p), "utf8")).toString("base64");
  const h = harness({ mode: "rehearse", env: { MIGRATION_SQL_B64: read("packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql"),
    ROLLBACK_SQL_B64: read("scripts/tenants-delete-policy-rollback.sql"), SETUP_SQL_B64: read("packages/db/scripts/app-role-setup.sql") } });
  try {
    const r = h.runSync();
    assert.equal(r.status, 10, r.stdout);
    assert.ok(lines(r).includes("not run reason: app-role-not-ready"), r.stdout);
    assert.equal(sql("SELECT count(*) FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.member WHERE r.rolname = 'aicos_app'", "postgres"), "1", "membership untouched");
    assert.equal(dbExists(), "0");
  } finally { sql("REVOKE drill_grp FROM aicos_app", "postgres"); h.cleanup(); }
});
