// BRA-174 step 1: scripts/app-role-setup-remote.sh against a REAL PostgreSQL.
// app-role-setup.test.mjs fakes psql and so cannot show what a server does with the setup SQL, with `psql -1`
// (one transaction), with the READ ONLY session, or with the verify output. Here a throw-away cluster (initdb on a
// free port, trust auth, 127.0.0.1 only, inside a test-created temp directory) plays the production PostgreSQL:
// the superuser is named `aicos`, the live database is `aicos_prod`, the tables are owned by `aicos` (like
// production). The script runs unchanged, with the real packages/db/scripts/app-role-setup.sql, app-role-verify.sql
// and app-role-verify.expected-nologin.txt as payload. Only the host plumbing is faked (sudo and docker: there is no
// Docker here); `docker exec ... psql ...` is passed to the real psql of that cluster, stdin included.
//
// What is real: PostgreSQL, psql, the setup/verify SQL, the single transaction, the read-only session, bash.
// What is NOT (limits): the container boundary, the live schema (a handful of fixture tables, one sequence, one RLS
// table, a ledger table), PostgreSQL 16 (the runner's server version is used; the CI step runs it on the runner's).
// Skipped, with the reason printed, without PostgreSQL server binaries or as root (initdb refuses); REQUIRE_REAL_PG=1
// (CI) turns a skip into a failure. No production data, no network, no secrets (trust auth, throw-away cluster).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SCRIPT = read("scripts/app-role-setup-remote.sh");
const SETUP_SQL = read("packages/db/scripts/app-role-setup.sql");
const VERIFY_SQL = read("packages/db/scripts/app-role-verify.sql");
const EXPECTED = read("packages/db/scripts/app-role-verify.expected-nologin.txt");
const EXPECTED_LINES = EXPECTED.split("\n").filter(Boolean);
const WORKFLOW = read(".github/workflows/ops-app-role-setup.yml");
const FILTER = WORKFLOW.match(/grep -E '(\^\([^']*\$)' "\$raw_out"/)[1];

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
const skipReason =
  process.getuid?.() === 0 ? "running as root (initdb refuses)"
  : !PGBIN ? "no PostgreSQL server binaries (initdb, pg_ctl, psql) found"
  : "";
const SKIP = skipReason ? { skip: skipReason } : {};
if (skipReason) console.log("# app-role-setup real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres app-role-setup tests cannot run: " + skipReason);
  });
}

let tmp, pgdata, port, binDir;
const pg = (bin) => join(PGBIN, bin);
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "aicos", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 120) + " " + r.stderr);
  return r.stdout.trim();
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const roleExists = () => sql("SELECT count(*) FROM pg_roles WHERE rolname = 'aicos_app'", "postgres");
const dataDigest = () => sql(`SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (
  SELECT 't:' || id || name AS x FROM tenants UNION ALL SELECT 'u:' || id || email FROM users UNION ALL SELECT 'r:' || id FROM runs
  UNION ALL SELECT 'a:' || id FROM approvals UNION ALL SELECT 'm:' || migration_name FROM _prisma_migrations UNION ALL SELECT 'n:' || id::text FROM notes) s`);
const catalogDigest = () => sql(`SELECT (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p')) || '/'
  || (SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity) || '/'
  || (SELECT count(*) FROM pg_policy)`);
function resetRole() {
  sql("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicos_app') THEN DROP OWNED BY aicos_app; DROP ROLE aicos_app; END IF; END $$", "aicos_prod");
}

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-app-role-realpg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "aicos", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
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
  binDir = join(tmp, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "sudo"), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n');
  // docker: info / inspect answer; `exec -i -e PGDATABASE= -e PGOPTIONS=... aicos-postgres psql ARGS` runs the real psql
  writeFileSync(join(binDir, "docker"), `#!/bin/bash
case "$1" in
  info) exit 0 ;;
  inspect) echo true; exit 0 ;;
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
exit 98
`);
  chmodSync(join(binDir, "sudo"), 0o755);
  chmodSync(join(binDir, "docker"), 0o755);
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

const b64 = (s) => Buffer.from(s).toString("base64");
function run(mode, { setup = SETUP_SQL, verify = VERIFY_SQL } = {}) {
  const prefix = `SETUP_SQL_B64=${b64(setup)}\nVERIFY_SQL_B64=${b64(verify)}\nEXPECTED_B64=${b64(EXPECTED)}\n`;
  const r = spawnSync("bash", ["-s", "--", mode], {
    input: prefix + SCRIPT, encoding: "utf8", timeout: 120_000,
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp, FAKE_PGBIN: PGBIN, FAKE_PGPORT: String(port) },
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  return { ...r, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
}
function assertPublic(r) {
  const kept = spawnSync("grep", ["-E", FILTER], { input: r.stdout, encoding: "utf8" }).stdout;
  assert.equal(kept, r.stdout, "a printed line would be dropped by the workflow filter");
  assert.equal(r.stderr, "");
}

test("real PG: check on a database without the role passes and writes nothing", SKIP, () => {
  resetRole();
  const data = dataDigest(), cat = catalogDigest();
  const r = run("check");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_app_role_exists"), "false");
  assert.equal(r.get("before_verify_lines"), "28");
  assert.equal(r.get("setup_applied"), undefined);
  assert.equal(roleExists(), "0", "check must not create the role");
  assert.equal(dataDigest(), data);
  assert.equal(catalogDigest(), cat);
  assertPublic(r);
});

test("real PG: apply creates a NOLOGIN role, no password, and the after-reading equals the expected file", SKIP, () => {
  resetRole();
  const data = dataDigest(), cat = catalogDigest();
  const r = run("apply");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("setup_applied"), "true");
  assert.equal(r.get("verify_matches_expected"), "true");
  assert.equal(r.get("after_expected_matched"), String(EXPECTED_LINES.length));
  for (const k of ["tables_total", "tables_rls_enabled", "tables_rls_forced"]) assert.equal(r.get(`${k}_unchanged`), "true");
  assert.equal(r.get("before_app_role_exists"), "false");
  assert.equal(r.get("after_app_role_exists"), "true");
  assert.equal(r.get("after_app_role_login"), "false");
  // independent of the script's own comparison: the real role row
  assert.equal(sql("SELECT rolcanlogin::text || ',' || (rolpassword IS NULL)::text || ',' || rolsuper::text || ',' || rolbypassrls::text FROM pg_authid WHERE rolname = 'aicos_app'", "postgres"), "false,true,false,false");
  assert.equal(dataDigest(), data, "no row changed");
  assert.equal(catalogDigest(), cat, "no table or policy added or removed");
  // and the verify SQL, run directly, prints every expected line
  const v = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "aicos", "-X", "-At", "-d", "aicos_prod", "-c", VERIFY_SQL.replace(/;\s*$/, "")], { encoding: "utf8" });
  for (const l of EXPECTED_LINES) assert.ok(v.stdout.split("\n").includes(l), `verify lacks ${l}`);
  assertPublic(r);
});

test("real PG: the role can do the app's work (DML, sequence use) but not the ledger, DDL, TRUNCATE or setval", SKIP, () => {
  // the role is NOLOGIN: act through SET ROLE from the owner session
  const q = (s) => spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "aicos", "-X", "-q", "-At", "-d", "aicos_prod", "-c", "SET ROLE aicos_app; " + s], { encoding: "utf8" });
  assert.equal(q("INSERT INTO notes (body) VALUES ('from-role')").status, 0);
  assert.equal(q("UPDATE notes SET body = 'x' WHERE body = 'from-role'").status, 0);
  assert.equal(q("DELETE FROM notes WHERE body = 'x'").status, 0);
  for (const bad of ["SELECT * FROM _prisma_migrations", "TRUNCATE notes", "CREATE TABLE evil (id int)", "SELECT setval('notes_id_seq', 1)", "DROP TABLE notes", "ALTER TABLE notes ADD COLUMN z int"]) {
    const r = q(bad);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /permission denied|must be owner/, bad);
  }
});

test("real PG: apply a second time is idempotent (PASS, nothing moves) and check afterwards matches all expected lines", SKIP, () => {
  const data = dataDigest(), cat = catalogDigest();
  const again = run("apply");
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.get("result"), "PASS");
  assert.equal(again.get("before_expected_matched"), String(EXPECTED_LINES.length), "the before-reading of the second run already equals the expected file");
  assert.equal(dataDigest(), data);
  assert.equal(catalogDigest(), cat);
  const c = run("check");
  assert.equal(c.get("result"), "PRECHECK-PASS");
  assert.equal(c.get("before_expected_matched"), String(EXPECTED_LINES.length));
  assertPublic(again);
  assertPublic(c);
});

test("real PG: a failing statement inside the setup rolls EVERYTHING back (one transaction): no role, FAIL, setup_applied=false", SKIP, () => {
  resetRole();
  const data = dataDigest(), cat = catalogDigest();
  const r = run("apply", { setup: SETUP_SQL + "\nSELECT 1/0;\n" });
  assert.equal(r.status, 20, r.stdout);
  assert.equal(r.get("result"), "FAIL");
  assert.equal(r.get("setup_applied"), "false");
  assert.equal(r.get("fail_reason"), "setup-sql-failed");
  assert.equal(roleExists(), "0", "CREATE ROLE was rolled back with the rest");
  assert.equal(dataDigest(), data);
  assert.equal(catalogDigest(), cat);
  assertPublic(r);
});

test("real PG: a table owned by another role stops the run before any write (guard), no role is created", SKIP, () => {
  resetRole();
  sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'someone_else') THEN CREATE ROLE someone_else NOLOGIN; END IF; END $$", "postgres");
  sql("CREATE TABLE foreign_owned (id int); ALTER TABLE foreign_owned OWNER TO someone_else");
  try {
    const r = run("apply");
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "tables-not-owned-by-session-user");
    assert.equal(r.get("guard_tables_not_owned"), "1");
    assert.equal(roleExists(), "0");
    assertPublic(r);
  } finally {
    sql("DROP TABLE foreign_owned");
  }
});

test("real PG: a verify SQL with a hidden write (writable CTE) is refused by the READ ONLY session, nothing is deleted", SKIP, () => {
  resetRole();
  const data = dataDigest();
  const evil = "WITH d AS (DELETE FROM approvals RETURNING 1) SELECT 'app_role_exists=' || (SELECT count(*) FROM d)::text;";
  const r = run("apply", { verify: evil });
  assert.equal(r.status, 10, r.stdout);
  assert.equal(r.get("not_run_reason"), "verify-query-failed");
  assert.equal(dataDigest(), data, "approvals still intact");
  assert.equal(roleExists(), "0");
  assertPublic(r);
});

test("real PG: a setup SQL that sets a password or enables login is refused before anything runs", SKIP, () => {
  resetRole();
  for (const extra of ["\nALTER ROLE aicos_app PASSWORD 'x';\n", "\nALTER ROLE aicos_app LOGIN;\n", "\nDROP TABLE approvals;\n"]) {
    const r = run("apply", { setup: SETUP_SQL + extra });
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "setup-sql-not-clean");
    assert.equal(roleExists(), "0");
    assert.equal(sql("SELECT count(*) FROM approvals"), "10");
    assertPublic(r);
  }
});

// BRA-174 review (Orta-1): the setup SQL does not touch LOGIN (the founder's step 2 owns it), so a role that already has LOGIN can never reach the
// NOLOGIN expected reading. The check says so BEFORE anything is written, and apply refuses instead of writing and then failing.
const roleAttrs = () => sql("SELECT rolcanlogin::text || ',' || rolcreatedb::text FROM pg_authid WHERE rolname = 'aicos_app'", "postgres");
test("real PG: a role that already has LOGIN: check FAILS with apply_would_fail=yes, apply is NOT RUN and changes nothing (CREATEDB is still there)", SKIP, () => {
  resetRole();
  sql("CREATE ROLE aicos_app LOGIN CREATEDB", "postgres");
  try {
    const before = roleAttrs();
    assert.equal(before, "true,true");
    const c = run("check");
    assert.equal(c.status, 20, c.stdout);
    assert.equal(c.get("result"), "FAIL");
    assert.equal(c.get("fail_reason"), "apply-would-fail");
    assert.equal(c.get("apply_would_fail"), "yes");
    assert.ok(c.lines.includes("apply_would_fail_reason=role-has-login"), c.stdout);
    assertPublic(c);
    const a = run("apply");
    assert.equal(a.status, 10, a.stdout);
    assert.equal(a.get("result"), "NOT-RUN");
    assert.equal(a.get("not_run_reason"), "apply-would-fail");
    assert.equal(a.get("setup_applied"), undefined);
    // the setup SQL (ALTER ROLE ... NOCREATEDB) never ran: the role is exactly as it was
    assert.equal(roleAttrs(), before);
    assertPublic(a);
  } finally {
    resetRole();
  }
});
test("real PG: PUBLIC with CREATE on the schema (the other state the setup cannot repair): check FAILS, apply NOT RUN, no role is created", SKIP, () => {
  resetRole();
  sql("GRANT CREATE ON SCHEMA public TO PUBLIC");
  try {
    const c = run("check");
    assert.equal(c.status, 20, c.stdout);
    assert.equal(c.get("apply_would_fail"), "yes");
    assert.ok(c.lines.includes("apply_would_fail_reason=public-can-create-schema"), c.stdout);
    const a = run("apply");
    assert.equal(a.status, 10, a.stdout);
    assert.equal(a.get("not_run_reason"), "apply-would-fail");
    assert.equal(roleExists(), "0", "nothing was written");
    assertPublic(c);
    assertPublic(a);
  } finally {
    sql("REVOKE CREATE ON SCHEMA public FROM PUBLIC");
  }
});
test("real PG: a role with its own settings is also refused up front; the plain finished state still passes check and apply", SKIP, () => {
  resetRole();
  sql("CREATE ROLE aicos_app NOLOGIN", "postgres");
  sql("ALTER ROLE aicos_app SET statement_timeout = '5s'", "postgres");
  try {
    const c = run("check");
    assert.equal(c.status, 20, c.stdout);
    assert.ok(c.lines.includes("apply_would_fail_reason=role-has-settings"), c.stdout);
    assertPublic(c);
  } finally {
    resetRole();
  }
  const ok = run("apply");
  assert.equal(ok.status, 0, ok.stdout);
  assert.equal(ok.get("apply_would_fail"), "no");
  assert.equal(ok.get("result"), "PASS");
  assertPublic(ok);
  const again = run("check");
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.get("apply_would_fail"), "no");
  resetRole();
});
test("real PG: a '--' inside a string cannot hide PASSWORD from the clean-SQL scan (refused before anything runs)", SKIP, () => {
  resetRole();
  const r = run("apply", { setup: SETUP_SQL + "\nSELECT '--'; ALTER ROLE aicos_app PASSWORD 'x';\n" });
  assert.equal(r.status, 10, r.stdout);
  assert.equal(r.get("not_run_reason"), "setup-sql-not-clean");
  assert.equal(roleExists(), "0");
  assertPublic(r);
});

// BRA-163: a `pg_dump --no-owner --no-acl` dump restored into a new database has no grants for aicos_app.
// packages/db/scripts/restore-with-grants.sh restores, re-applies the setup, compares the verify output and smoke-tests as the role.
const RESTORE = join(ROOT, "packages/db/scripts/restore-with-grants.sh");
const RESTORE_SRC = existsSync(RESTORE) ? read("packages/db/scripts/restore-with-grants.sh") : "";
const SMOKE_SQL = join(ROOT, "packages/db/scripts/app-role-smoke.sql");
const RESTORED = ["aicos_restored_a", "aicos_restored_b", "aicos_restored_c"];
const dropRestored = () => { for (const d of RESTORED) sql(`DROP DATABASE IF EXISTS ${d} WITH (FORCE)`, "postgres"); };
const pgEnv = () => ({ PATH: `${PGBIN}:/usr/bin:/bin`, HOME: tmp, PGHOST: "127.0.0.1", PGPORT: String(port), PGUSER: "aicos" });
const psqlOn = (db, extra, input) => spawnSync(pg("psql"), ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-d", db, ...extra], { encoding: "utf8", env: pgEnv(), input });
function makeDump(gz) {
  const d = spawnSync(pg("pg_dump"), ["--no-owner", "--no-acl", "-d", "aicos_prod"], { encoding: "utf8", env: pgEnv() });
  assert.equal(d.status, 0, d.stderr);
  assert.ok(!/GRANT |aicos_app/.test(d.stdout), "the dump must carry no grants and no role");
  const file = join(tmp, gz ? "restore.sql.gz" : "restore.sql");
  writeFileSync(file, gz ? gzipSync(d.stdout) : d.stdout);
  return file;
}
function restoreRun(args) {
  const r = spawnSync("bash", [RESTORE, ...args], { encoding: "utf8", env: pgEnv(), timeout: 120_000 });
  const lines = r.stdout.split("\n").filter(Boolean);
  return { ...r, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
}
const verifyLines = (db) => psqlOn(db, ["-f", join(ROOT, "packages/db/scripts/app-role-verify.sql")]).stdout.split("\n").filter((l) => /^(app_role_|public_can_create_in_schema=)/.test(l));

test("real PG: restored --no-owner --no-acl dump: the app smoke query is 42501 without the setup (red), passes after it, verify equals the expected file line by line", SKIP, () => {
  dropRestored();
  resetRole();
  sql("CREATE ROLE aicos_app NOLOGIN", "postgres"); // role already on the server (same-cluster restore): it still holds nothing in the new database
  const dump = makeDump(false);
  try {
    sql("CREATE DATABASE aicos_restored_a", "postgres");
    const load = psqlOn("aicos_restored_a", ["-1", "-f", dump]);
    assert.equal(load.status, 0, load.stderr);
    const red = psqlOn("aicos_restored_a", ["-f", SMOKE_SQL]);
    assert.notEqual(red.status, 0, "without the setup the role must be locked out");
    assert.match(red.stderr, /42501/, red.stderr);
    assert.notDeepEqual(verifyLines("aicos_restored_a"), EXPECTED_LINES);
    const setup = psqlOn("aicos_restored_a", ["-f", join(ROOT, "packages/db/scripts/app-role-setup.sql")]);
    assert.equal(setup.status, 0, setup.stderr);
    const green = psqlOn("aicos_restored_a", ["-f", SMOKE_SQL]);
    assert.equal(green.status, 0, green.stderr);
    assert.deepEqual(verifyLines("aicos_restored_a"), EXPECTED_LINES);
  } finally {
    dropRestored();
    resetRole();
  }
});

test("real PG: restore-with-grants.sh on a new server (no role yet), gzip dump: PASS, NOLOGIN without password, data equal, smoke passes", SKIP, () => {
  dropRestored();
  resetRole();
  const dump = makeDump(true);
  try {
    sql("CREATE DATABASE aicos_restored_b", "postgres");
    const r = restoreRun([dump, "aicos_restored_b"]);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.get("result"), "PASS");
    assert.equal(r.get("verify_matches_expected"), "true");
    assert.equal(r.get("smoke_as_app_role"), "ok");
    assert.equal(sql("SELECT rolcanlogin::text || ',' || (rolpassword IS NULL)::text FROM pg_authid WHERE rolname = 'aicos_app'", "postgres"), "false,true");
    assert.equal(sql("SELECT count(*) FROM tenants", "aicos_restored_b"), sql("SELECT count(*) FROM tenants"));
    assert.equal(sql("SELECT count(*) FROM approvals", "aicos_restored_b"), sql("SELECT count(*) FROM approvals"));
    assert.deepEqual(verifyLines("aicos_restored_b"), EXPECTED_LINES);
    // a failure of the smoke query would exit non-zero: prove the script does not hide it (grants revoked afterwards, smoke re-run directly)
    sql("REVOKE ALL ON TABLE tenants FROM aicos_app", "aicos_restored_b");
    const lockedOut = psqlOn("aicos_restored_b", ["-f", SMOKE_SQL]);
    assert.match(lockedOut.stderr, /42501/);
  } finally {
    dropRestored();
    resetRole();
  }
});

test("real PG: restore-with-grants.sh refuses the live database name, a non-empty target and a connection string; nothing is created", SKIP, () => {
  dropRestored();
  resetRole();
  const dump = makeDump(false);
  try {
    const cases = [["aicos_prod", "live-database-name-refused"], ["AICOS_PROD", "live-database-name-refused"], ["postgresql://127.0.0.1/aicos_prod", "bad-database-name"],
      ["dbname=aicos_prod", "bad-database-name"], ["", "bad-database-name"], ["-d", "bad-database-name"]];
    for (const [bad, reason] of cases) {
      const r = restoreRun([dump, bad]);
      assert.equal(r.status, 2, `${bad}: ${r.stdout}`);
      assert.equal(r.get("result"), "NOT-RUN");
      assert.equal(r.get("not_run_reason"), reason, bad);
    }
    const noArg = restoreRun([dump]);
    assert.equal(noArg.status, 2);
    assert.equal(noArg.get("not_run_reason"), "usage");
    // --new-server does not open the name for a database that already has tables (the live one): refused, nothing written
    const live = restoreRun(["--new-server", dump, "aicos_prod"]);
    assert.equal(live.status, 2, live.stdout);
    assert.equal(live.get("not_run_reason"), "target-not-empty");
    assert.equal(sql("SELECT count(*) FROM tenants"), "5");
    assert.equal(roleExists(), "0", "a refused run must not create the role");
    sql("CREATE DATABASE aicos_restored_c", "postgres");
    sql("CREATE TABLE already_here (id int)", "aicos_restored_c");
    const r = restoreRun([dump, "aicos_restored_c"]);
    assert.equal(r.status, 2, r.stdout);
    assert.equal(r.get("not_run_reason"), "target-not-empty");
    assert.equal(sql("SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace", "aicos_restored_c"), "1");
    assert.equal(roleExists(), "0");
  } finally {
    dropRestored();
    resetRole();
  }
});

test("real PG: restore-with-grants.sh on a new server: an EMPTY aicos_prod is refused without --new-server and restored with it; the target is printed", SKIP, () => {
  dropRestored();
  resetRole();
  const dump = makeDump(false);
  sql("ALTER DATABASE aicos_prod RENAME TO aicos_src_hold", "postgres");
  try {
    sql("CREATE DATABASE aicos_prod", "postgres");
    const no = restoreRun([dump, "aicos_prod"]);
    assert.equal(no.status, 2, no.stdout);
    assert.equal(no.get("not_run_reason"), "live-database-name-refused");
    assert.equal(sql("SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace", "aicos_prod"), "0");
    assert.equal(roleExists(), "0");
    const yes = restoreRun(["--new-server", dump, "aicos_prod"]);
    assert.equal(yes.status, 0, yes.stdout + yes.stderr);
    assert.equal(yes.get("result"), "PASS");
    assert.equal(yes.get("target_host"), "127.0.0.1");
    assert.equal(yes.get("target_port"), String(port));
    assert.equal(yes.get("target_database"), "aicos_prod");
    assert.equal(sql("SELECT count(*) FROM tenants", "aicos_prod"), "5");
  } finally {
    sql("DROP DATABASE IF EXISTS aicos_prod WITH (FORCE)", "postgres");
    sql("ALTER DATABASE aicos_src_hold RENAME TO aicos_prod", "postgres");
    resetRole();
  }
});

test("real PG: restore-with-grants.sh with a broken dump (bad statement at the end): single transaction, no table is left, exit 1, no role", SKIP, () => {
  dropRestored();
  resetRole();
  const dump = makeDump(false);
  const broken = join(tmp, "broken.sql");
  writeFileSync(broken, readFileSync(dump, "utf8") + "\nSELECT 1/0;\n");
  try {
    sql("CREATE DATABASE aicos_restored_b", "postgres");
    const r = restoreRun([broken, "aicos_restored_b"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.get("fail_reason"), "restore-failed");
    assert.equal(r.get("setup_applied"), undefined);
    assert.equal(sql("SELECT count(*) FROM pg_class WHERE relnamespace = 'public'::regnamespace", "aicos_restored_b"), "0");
    assert.equal(roleExists(), "0");
  } finally {
    dropRestored();
    resetRole();
  }
});

test("real PG: restore-with-grants.sh fails (exit 1, verify_matches_expected=false) when the verify output differs (role setting the setup cannot reset); it never sets a password or LOGIN", SKIP, () => {
  dropRestored();
  resetRole();
  sql("CREATE ROLE aicos_app NOLOGIN", "postgres");
  sql("ALTER ROLE aicos_app SET statement_timeout = '5s'", "postgres");
  const dump = makeDump(false);
  try {
    sql("CREATE DATABASE aicos_restored_b", "postgres");
    const r = restoreRun([dump, "aicos_restored_b"]);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(r.get("result"), "FAIL");
    assert.equal(r.get("verify_matches_expected"), "false");
    assert.ok(r.lines.includes("verify_diff=app_role_guc_settings=1"), r.stdout);
  } finally {
    dropRestored();
    resetRole();
  }
  const code = RESTORE_SRC.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.ok(!/PASSWORD|ALTER ROLE|CREATE ROLE|\bLOGIN\b/i.test(code), "the script must not touch passwords or LOGIN");
});
