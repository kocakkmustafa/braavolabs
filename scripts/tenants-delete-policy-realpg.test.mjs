// BRA-359: the tenants delete-policy migration on a REAL PostgreSQL, as a restricted role (NOSUPERUSER NOBYPASSRLS).
// A throw-away cluster (initdb in a temp directory, 127.0.0.1 only, trust auth) holds a minimal `tenants` table plus the
// REAL current_tenant_id() definition cut out of 20260616000000_tenant_rls, and the migration file is applied unchanged.
// Checked: own tenant deletable, another tenant not (0 rows), no bound tenant -> nothing deletable, SELECT/INSERT/UPDATE
// behave as before, the owner is exempt (no FORCE), the migration is idempotent. Skipped, with the reason printed,
// without PostgreSQL server binaries or as root; REQUIRE_REAL_PG=1 (CI) turns a skip into a failure.
// TENANTS_POLICY_SKIP_MIGRATION=1 skips applying the migration (used once to show the checks fail without it).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ROOT, "packages/db/prisma/migrations");
const NAME = readdirSync(MIGRATIONS).find((d) => /^\d+_tenants_delete_policy$/.test(d));
assert.ok(NAME, "the tenants_delete_policy migration directory exists");
const SQL = readFileSync(join(MIGRATIONS, NAME, "migration.sql"), "utf8");
const BASE = readFileSync(join(MIGRATIONS, "20260616000000_tenant_rls/migration.sql"), "utf8");
const FUNCTION_SQL = BASE.match(/CREATE OR REPLACE FUNCTION current_tenant_id\(\)[\s\S]*?\$\$;/)?.[0];
assert.ok(FUNCTION_SQL, "current_tenant_id() definition found in the base RLS migration");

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
const skipReason = process.getuid?.() === 0 ? "running as root (initdb refuses)" : !PGBIN ? "no PostgreSQL server binaries (initdb, pg_ctl, psql) found" : "";
if (skipReason) console.log("# tenants delete-policy real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => assert.fail("real-Postgres tests cannot run: " + skipReason));
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port;
const pg = (bin) => join(PGBIN, bin);
const psql = (query) => spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", query], { encoding: "utf8" });
const ok = (query) => {
  const r = psql(query);
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 160) + " " + r.stderr);
  return r.stdout.trim();
};
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

// One statement as the restricted role with app.tenant_id bound (null = unbound); returns the affected row count.
function asApp(tenant, statement) {
  const bind = tenant === null ? "" : `SELECT set_config('app.tenant_id', '${tenant}', true);`;
  const script = `BEGIN; SET LOCAL ROLE app_probe; ${bind} WITH r AS (${statement} RETURNING 1) SELECT count(*) FROM r; ROLLBACK;`;
  const r = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", script], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return Number(r.stdout.split("\n").find((l) => /^\d+$/.test(l)));
}

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-tenants-policy-pg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  ok(`
    CREATE ROLE app_probe NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    CREATE TABLE tenants (id text PRIMARY KEY, name text NOT NULL, slug text);
    GRANT SELECT, INSERT, UPDATE, DELETE ON tenants TO app_probe;
    ${FUNCTION_SQL}
    INSERT INTO tenants VALUES ('t1','one','one'), ('t2','two','two'), ('t3','three','three');
    CREATE ROLE tenant_owner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    ALTER TABLE tenants OWNER TO tenant_owner;`);
  // The migration runs as the (non-superuser) table owner, like a real migration role.
  if (process.env.TENANTS_POLICY_SKIP_MIGRATION !== "1") ok("SET ROLE tenant_owner; " + SQL + (process.env.TENANTS_POLICY_TEST_EXTRA_SQL ?? ""));
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
});

test("real PG: the restricted role deletes its own tenant (bound = own id)", T, () => {
  assert.equal(asApp("t1", "DELETE FROM tenants WHERE id = 't1'"), 1);
});
test("real PG: the restricted role cannot delete another tenant (0 rows)", T, () => {
  assert.equal(asApp("t1", "DELETE FROM tenants WHERE id = 't2'"), 0);
  assert.equal(asApp("t1", "DELETE FROM tenants"), 1, "a bulk delete only reaches the own row");
});
test("real PG: with no tenant bound nothing can be deleted", T, () => {
  assert.equal(asApp(null, "DELETE FROM tenants"), 0);
  assert.equal(asApp("", "DELETE FROM tenants"), 0);
});
test("real PG: SELECT, INSERT and UPDATE behave as before", T, () => {
  for (const tenant of [null, "t1"]) {
    assert.equal(asApp(tenant, "UPDATE tenants SET name = name"), 3);
    assert.equal(asApp(tenant, "INSERT INTO tenants VALUES ('t9','nine','nine')"), 1);
    assert.equal(asApp(tenant, "UPDATE tenants SET name = 'x' WHERE id = 't2'"), 1);
  }
  const rows = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-d", "postgres", "-c",
    "BEGIN; SET LOCAL ROLE app_probe; SELECT count(*) FROM tenants; ROLLBACK;"], { encoding: "utf8" });
  assert.equal(rows.stdout.split("\n").find((l) => /^\d+$/.test(l)), "3");
});
test("real PG: the owner is exempt (no FORCE) and the migration is idempotent", T, () => {
  if (process.env.TENANTS_POLICY_SKIP_MIGRATION === "1") assert.fail("migration not applied");
  assert.equal(ok("SELECT relrowsecurity::text || relforcerowsecurity::text FROM pg_class WHERE relname = 'tenants'"), "truefalse");
  ok("SET ROLE tenant_owner; " + SQL);
  assert.equal(ok("SELECT string_agg(policyname || ':' || cmd || ':' || permissive, ',' ORDER BY policyname) FROM pg_policies WHERE tablename = 'tenants'"),
    "tenants_delete:DELETE:PERMISSIVE,tenants_insert:INSERT:PERMISSIVE,tenants_select:SELECT:PERMISSIVE,tenants_update:UPDATE:PERMISSIVE");
  assert.equal(ok("WITH r AS (DELETE FROM tenants WHERE id = 't3' RETURNING 1) SELECT count(*) FROM r"), "1");
});
test("real PG: a non-superuser table owner is exempt too (no tenant bound, still deletes and reads)", T, () => {
  assert.equal(ok("SELECT rolsuper::text || rolbypassrls::text FROM pg_roles WHERE rolname = 'tenant_owner'"), "falsefalse");
  const total = ok("SELECT count(*) FROM tenants");
  assert.ok(Number(total) >= 2, "rows left to delete");
  const num = (out) => out.split("\n").find((l) => /^\d+$/.test(l));
  assert.equal(num(ok("BEGIN; SET LOCAL ROLE tenant_owner; SELECT count(*) FROM tenants; ROLLBACK;")), total);
  assert.equal(num(ok("BEGIN; SET LOCAL ROLE tenant_owner; WITH r AS (DELETE FROM tenants RETURNING 1) SELECT count(*) FROM r; ROLLBACK;")), total);
});
