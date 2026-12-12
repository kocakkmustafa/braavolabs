// BRA-174 step 2: scripts/app-role-cutover-remote.sh against a REAL PostgreSQL.
// app-role-cutover.test.mjs fakes psql, so it cannot show that `ALTER ROLE ... PASSWORD` really runs, that the generated password really logs in
// (SCRAM), that it stays out of the server log, or that a rollback really leaves the role as step 1 made it. Here a throw-away cluster (initdb on a free
// port, 127.0.0.1 only, inside a test-created temp directory) plays the production PostgreSQL: superuser `aicos` (trust), every other role needs a
// SCRAM password. The script runs unchanged with the real app-role-verify.sql / expected file; only the host plumbing is faked: sudo, docker
// (`exec` goes to the real psql of the cluster; `compose up` plays the API container: it starts a session as aicos_app with the password read from
// the `.env` the script wrote, so a wrong or missing password makes the "API" fail exactly as it would).
//
// What is real: PostgreSQL, psql, SCRAM login, the verify SQL, the single transaction, statement/error logging switches, openssl, bash.
// What is NOT (limits): the container boundary, the live schema (a handful of fixture tables and one RLS table), real `docker compose`, the health URL,
// PostgreSQL 16 (the runner's server version is used; CI runs it on the runner's). Skipped, with the reason printed, without server binaries or as root;
// REQUIRE_REAL_PG=1 (CI) turns a skip into a failure. No production data, no network, no secrets (throw-away cluster, generated passwords).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SCRIPT = read("scripts/app-role-cutover-remote.sh");
const SETUP_SQL = read("packages/db/scripts/app-role-setup.sql");
const VERIFY_SQL = read("packages/db/scripts/app-role-verify.sql");
const EXPECTED = read("packages/db/scripts/app-role-verify.expected-nologin.txt");
const SHA = "a".repeat(40);
const ENV_ORIGINAL = "NODE_ENV=production\nDATABASE_URL=postgresql://owner-placeholder\n";
const KEY_RE = /^[a-z][a-z0-9_]{2,45}=(true|false|yes|no|n\/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$/;

const which = (name) => spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8" }).stdout.trim();
function findPgBin() {
  const need = ["initdb", "pg_ctl", "psql"];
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
const skipReason =
  process.getuid?.() === 0 ? "running as root (initdb refuses)"
  : !PGBIN ? "no PostgreSQL server binaries (initdb, pg_ctl, psql) found"
  : !which("openssl") ? "no openssl"
  : "";
const SKIP = skipReason ? { skip: skipReason } : {};
if (skipReason) console.log("# app-role-cutover real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres app-role-cutover tests cannot run: " + skipReason);
  });
}

let tmp, pgdata, port, binDir, appRoot, envFile, fakeDir, pgLog;
const pg = (bin) => join(PGBIN, bin);
const psqlArgs = (db, extra) => ["-h", "127.0.0.1", "-p", String(port), "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, ...extra];
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), psqlArgs(db, ["-U", "aicos", "-c", query]), { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 120) + " " + r.stderr);
  return r.stdout.trim();
}
function loginAs(password, query = "SELECT current_user") {
  return spawnSync(pg("psql"), psqlArgs("aicos_prod", ["-U", "aicos_app", "-c", query]), { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: tmp, PGPASSWORD: password } });
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const roleRow = () => sql("SELECT rolcanlogin::text || ',' || (rolpassword IS NULL)::text || ',' || rolsuper::text || ',' || rolbypassrls::text FROM pg_authid WHERE rolname = 'aicos_app'", "postgres");
const rolePasswordKind = () => sql("SELECT coalesce(split_part(rolpassword, '$', 1), 'NULL') FROM pg_authid WHERE rolname = 'aicos_app'", "postgres");
const dataDigest = () => sql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT 't:' || id || name AS x FROM tenants UNION ALL SELECT 'u:' || id || email FROM users UNION ALL SELECT 'r:' || id FROM runs
  UNION ALL SELECT 'm:' || migration_name FROM _prisma_migrations UNION ALL SELECT 'n:' || id::text FROM notes) s`);
const sessionsAsApp = () => sql("SELECT count(*) FROM pg_stat_activity WHERE usename = 'aicos_app'", "postgres");
const backups = () => readdirSync(join(appRoot, "app")).filter((f) => f.startsWith(".env.bak-bra174-"));
const envNow = () => readFileSync(envFile, "utf8");
const runtimeUrlPassword = () => envNow().match(/^RUNTIME_DATABASE_URL=postgresql:\/\/aicos_app:([0-9a-f]{64})@/m)?.[1];

/** ALTER SYSTEM cannot run in a multi-statement `-c` (implicit transaction): one statement per call, then a reload. */
function serverSetting(name, value) {
  sql(value === null ? `ALTER SYSTEM RESET ${name}` : `ALTER SYSTEM SET ${name} = ${value}`, "postgres");
  sql("SELECT pg_reload_conf()", "postgres");
}
function stopApiFake() {
  const pidFile = join(fakeDir, "api.pid");
  if (existsSync(pidFile)) {
    spawnSync("/bin/sh", ["-c", `kill $(cat "${pidFile}") 2>/dev/null; true`]);
    rmSync(pidFile, { force: true });
  }
}
function resetAll() {
  stopApiFake();
  for (const s of ["log_statement", "log_min_duration_statement", "log_min_error_statement"]) serverSetting(s, null);
  sql("ALTER ROLE aicos_app NOLOGIN PASSWORD NULL", "postgres");
  // end any session left over from an earlier run (NOLOGIN does not end sessions)
  sql("SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE usename = 'aicos_app'", "postgres");
  writeFileSync(envFile, ENV_ORIGINAL);
  chmodSync(envFile, 0o600);
  for (const b of backups()) rmSync(join(appRoot, "app", b), { force: true }); // exact test-created files only
  for (const f of ["unhealthy", "argv.log"]) rmSync(join(fakeDir, f), { force: true });
}

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-cutover-realpg-"));
  pgdata = join(tmp, "pgdata");
  pgLog = join(tmp, "pg.log");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "aicos", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  // production-like: the owner is trusted on loopback, every other role must present its SCRAM password
  writeFileSync(join(pgdata, "pg_hba.conf"), "host all aicos 127.0.0.1/32 trust\nhost all all 127.0.0.1/32 scram-sha-256\n");
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", pgLog, "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  sql("CREATE DATABASE aicos_prod", "postgres");
  sql(`
    CREATE TABLE tenants (id text PRIMARY KEY, name text);
    CREATE TABLE users (id text PRIMARY KEY, tenant_id text REFERENCES tenants(id), email text);
    CREATE TABLE runs (id text PRIMARY KEY, tenant_id text);
    CREATE TABLE approvals (id text PRIMARY KEY, run_id text);
    CREATE TABLE notes (id serial PRIMARY KEY, body text);
    CREATE TABLE _prisma_migrations (migration_name text, finished_at timestamptz);
    ALTER TABLE runs ENABLE ROW LEVEL SECURITY;
    CREATE POLICY runs_all ON runs USING (true);
    INSERT INTO tenants SELECT 't' || g, 'tenant ' || g FROM generate_series(1, 5) g;
    INSERT INTO users SELECT 'u' || g, 't' || (1 + g % 5), 'user' || g || '@example.test' FROM generate_series(1, 40) g;
    INSERT INTO runs SELECT 'r' || g, 't' || (1 + g % 5) FROM generate_series(1, 25) g;
    INSERT INTO approvals SELECT 'a' || g, 'r' || g FROM generate_series(1, 10) g;
    INSERT INTO notes (body) SELECT 'n' || g FROM generate_series(1, 6) g;
    INSERT INTO _prisma_migrations VALUES ('20261121100000_email_suppression', now());
  `);
  // step 1 is done on this cluster: the role exists, NOLOGIN, with the table and sequence grants
  r = spawnSync(pg("psql"), psqlArgs("aicos_prod", ["-U", "aicos", "-f", "-"]), { input: SETUP_SQL, encoding: "utf8" });
  assert.equal(r.status, 0, "setup SQL failed: " + r.stderr);

  appRoot = join(tmp, "opt-braavolabs");
  mkdirSync(join(appRoot, "app"), { recursive: true });
  envFile = join(appRoot, "app", ".env");
  writeFileSync(envFile, ENV_ORIGINAL);
  chmodSync(envFile, 0o600);
  fakeDir = join(tmp, "fake");
  mkdirSync(fakeDir);
  const composeFile = join(appRoot, "releases", SHA, "input/ENV/compose.prod.yaml");
  writeFileSync(join(fakeDir, "compose_files"), composeFile + "\n");

  binDir = join(tmp, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "sudo"), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n');
  // docker: info/inspect answer; `exec ... aicos-postgres psql ARGS` runs the real psql; `compose up` plays the API container
  writeFileSync(join(binDir, "docker"), `#!/bin/bash
F="$FAKE_DIR"
echo "docker $*" >> "$F/argv.log"
envhas() { grep -q '^RUNTIME_DATABASE_URL=' "$FAKE_ENV_FILE" 2>/dev/null; }
stop_api() { if [ -f "$F/api.pid" ]; then kill "$(cat "$F/api.pid")" 2>/dev/null; rm -f "$F/api.pid"; fi; }
case "$1" in
  info) exit 0 ;;
  inspect)
    fmt="$3"; name="$4"
    case "$fmt" in
      '{{.State.Running}}') echo true ;;
      *'.Config.Labels'*)
        case "$fmt" in
          *compose.project.config_files*) cat "$F/compose_files" ;;
          *compose.project\\"*) echo env ;;
          *compose.service*) echo api ;;
        esac ;;
      *Health*) if envhas && [ -e "$F/unhealthy" ]; then echo true:unhealthy; else echo true:healthy; fi ;;
    esac ;;
  compose)
    stop_api
    if envhas; then
      url="$(grep '^RUNTIME_DATABASE_URL=' "$FAKE_ENV_FILE" | tail -n 1)"
      pw="\${url#*aicos_app:}"; pw="\${pw%%@*}"
      PGPASSWORD="$pw" nohup "$FAKE_PGBIN/psql" -h 127.0.0.1 -p "$FAKE_PGPORT" -U aicos_app -d aicos_prod -X -q -At -c "select pg_sleep(600)" >/dev/null 2>&1 &
      echo $! > "$F/api.pid"
      for i in $(seq 1 60); do
        n="$("$FAKE_PGBIN/psql" -h 127.0.0.1 -p "$FAKE_PGPORT" -U aicos -d postgres -X -q -At -c "select count(*) from pg_stat_activity where usename = 'aicos_app'" 2>/dev/null)"
        [ "$n" -gt 0 ] 2>/dev/null && break
        sleep 0.1
      done
    fi
    exit 0 ;;
  exec)
    shift
    opts=""
    while [ "$1" != "aicos-postgres" ]; do
      if [ "$1" = "-e" ]; then shift; case "$1" in PGOPTIONS=*) opts="\${1#PGOPTIONS=}" ;; esac; fi
      shift
    done
    shift; shift
    PGOPTIONS="$opts" PGDATABASE= exec "$FAKE_PGBIN/psql" -h 127.0.0.1 -p "$FAKE_PGPORT" "$@" ;;
esac
exit 0
`);
  chmodSync(join(binDir, "sudo"), 0o755);
  chmodSync(join(binDir, "docker"), 0o755);
});
after(() => {
  if (skipReason || !tmp) return;
  stopApiFake();
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

const b64 = (s) => Buffer.from(s).toString("base64");
function run(mode) {
  const prefix = `APPROVED_SHA=${SHA}\nVERIFY_SQL_B64=${b64(VERIFY_SQL)}\nEXPECTED_B64=${b64(EXPECTED)}\n`;
  const r = spawnSync("bash", ["-s", "--", mode], {
    input: prefix + SCRIPT, encoding: "utf8", timeout: 120_000,
    env: {
      PATH: `${binDir}:/usr/bin:/bin:${dirname(which("openssl") || "/usr/bin/openssl")}`, HOME: tmp, FAKE_DIR: fakeDir, FAKE_ENV_FILE: envFile, FAKE_PGBIN: PGBIN, FAKE_PGPORT: String(port),
      CUTOVER_HERMETIC_TEST: "1", TEST_APP_ROOT: appRoot, TEST_HEALTH_URL: "", TEST_SETTLE_TRIES: "5", TEST_SETTLE_SLEEP: "0.2",
    },
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  return { ...r, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
}
function assertPublic(r) {
  for (const l of r.lines) assert.match(l, KEY_RE, "a printed line is not a fixed key=value: " + l.slice(0, 40));
  assert.equal(r.stderr, "", "nothing on stderr");
}
/** The password must be in no output, no docker argument, no file except `.env`, and not in the server log. */
function assertNoLeak(pw, r) {
  assert.match(pw, /^[0-9a-f]{64}$/);
  assert.ok(!r.stdout.includes(pw) && !r.stderr.includes(pw), "password in the script's output");
  const argv = existsSync(join(fakeDir, "argv.log")) ? readFileSync(join(fakeDir, "argv.log"), "utf8") : "";
  assert.ok(!argv.includes(pw), "password in a docker argument list (visible to ps)");
  assert.ok(!readFileSync(pgLog, "utf8").includes(pw), "password in the PostgreSQL server log");
  const hits = spawnSync("grep", ["-rlF", "--exclude=.env", "--", pw, tmp], { encoding: "utf8" }).stdout.trim();
  assert.equal(hits, "", "password found in a file other than .env: " + hits);
  assert.equal(statSync(envFile).mode & 0o777, 0o600, ".env stays mode 600");
}

test("real PG: check on the step-1 state passes and writes nothing (no password, no .env change, no backup, no session)", SKIP, () => {
  resetAll();
  const data = dataDigest();
  const r = run("check");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_is_step1_state"), "true");
  assert.equal(r.get("log_statement_none"), "true");
  assert.equal(r.get("runtime_url_in_env"), "false");
  assert.equal(roleRow(), "false,true,false,false");
  assert.equal(envNow(), ENV_ORIGINAL);
  assert.deepEqual(backups(), []);
  assert.equal(sessionsAsApp(), "0");
  assert.equal(dataDigest(), data);
  assertPublic(r);
});

test("real PG: apply makes a SCRAM login that really works, writes the .env line once, backs up first, and the password leaks nowhere (even with every statement slow-logged)", SKIP, () => {
  resetAll();
  // worst realistic server logging short of log_statement: log every statement's duration WITH its text
  serverSetting("log_min_duration_statement", "0");
  serverSetting("log_min_error_statement", "'error'");
  const data = dataDigest();
  const r = run("apply");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("role_login_set"), "true");
  assert.equal(r.get("env_line_added"), "true");
  assert.equal(r.get("verify_matches_expected_login"), "true");
  assert.ok(Number(r.get("api_sessions_as_app_role")) > 0);
  // the real role row: LOGIN, SCRAM password, still no superuser / BYPASSRLS
  assert.equal(roleRow(), "true,false,false,false");
  assert.equal(rolePasswordKind(), "SCRAM-SHA-256");
  const pw = runtimeUrlPassword();
  assert.ok(pw, "the .env must carry the runtime URL with a 64-hex password");
  assert.equal(envNow().startsWith(ENV_ORIGINAL), true, "the original .env content is untouched, the line is appended");
  assert.equal(envNow().match(/^RUNTIME_DATABASE_URL=/gm).length, 1);
  // the password REALLY works, and a wrong one does not
  const ok = loginAs(pw);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout.trim(), "aicos_app");
  assert.notEqual(loginAs("0".repeat(64)).status, 0, "a wrong password must be refused");
  // the dated backup is the original, mode 600
  const [bk] = backups();
  assert.equal(backups().length, 1);
  assert.equal(readFileSync(join(appRoot, "app", bk), "utf8"), ENV_ORIGINAL);
  assert.equal(statSync(join(appRoot, "app", bk)).mode & 0o777, 0o600);
  assert.equal(dataDigest(), data, "no row changed");
  assertNoLeak(pw, r);
  assertPublic(r);
});

test("real PG: apply a second time is refused before any write (runtime URL already set): nothing moves", SKIP, () => {
  const pw = runtimeUrlPassword();
  const before = { role: roleRow(), env: envNow(), backups: backups().length };
  const r = run("apply");
  assert.equal(r.status, 10, r.stdout);
  assert.equal(r.get("result"), "NOT-RUN");
  assert.equal(r.get("not_run_reason"), "runtime-url-already-set");
  assert.deepEqual({ role: roleRow(), env: envNow(), backups: backups().length }, before);
  assert.equal(loginAs(pw).status, 0, "the first password still works");
  assertPublic(r);
});

test("real PG: rollback returns the role to step 1 (NOLOGIN, no password), restores the .env byte for byte, and the old password no longer works", SKIP, () => {
  const pw = runtimeUrlPassword();
  const r = run("rollback");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("rollback_done"), "true");
  assert.equal(r.get("verify_matches_expected_nologin"), "true");
  assert.equal(roleRow(), "false,true,false,false");
  assert.equal(rolePasswordKind(), "NULL");
  assert.equal(envNow(), ENV_ORIGINAL);
  assert.equal(sessionsAsApp(), "0");
  assert.notEqual(loginAs(pw).status, 0, "the old password must be dead after the rollback");
  assertNoLeak(pw, r);
  assertPublic(r);
});

test("real PG: log_statement=all stops the run BEFORE a password is generated or any write", SKIP, () => {
  resetAll();
  serverSetting("log_statement", "'all'");
  const r = run("apply");
  assert.equal(r.status, 10, r.stdout);
  assert.equal(r.get("not_run_reason"), "log-statement-not-none");
  assert.equal(roleRow(), "false,true,false,false");
  assert.equal(envNow(), ENV_ORIGINAL);
  assert.deepEqual(backups(), []);
  assert.equal(r.get("role_login_set"), undefined);
  assertPublic(r);
});

test("real PG: an API that cannot come up healthy after the change ROLLS BACK by itself (NOLOGIN, no password, .env identical), exit 20", SKIP, () => {
  resetAll();
  writeFileSync(join(fakeDir, "unhealthy"), "");
  const r = run("apply");
  assert.equal(r.status, 20, r.stdout);
  assert.equal(r.get("result"), "FAIL");
  assert.equal(r.get("fail_reason"), "api-unhealthy");
  assert.equal(r.get("rollback_done"), "true");
  assert.equal(roleRow(), "false,true,false,false");
  assert.equal(rolePasswordKind(), "NULL");
  assert.equal(envNow(), ENV_ORIGINAL);
  assert.equal(sessionsAsApp(), "0");
  assertPublic(r);
  // the password existed for a moment: it must not be anywhere now, not even in a leftover file
  const leaked = spawnSync("grep", ["-rEl", "--exclude=.env*", "--exclude=pg.log", "--exclude-dir=pgdata", "--", "[0-9a-f]{64}", tmp], { encoding: "utf8" }).stdout.trim();
  assert.equal(leaked, "", "a 64-hex value was left in a file: " + leaked);
});
