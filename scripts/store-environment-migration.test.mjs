// BRA-253: the store_environment migration against the deploy gate and a REAL PostgreSQL.
//  1. The migration runs through the deploy gate's real `migration_is_eligible` (scripts/deploy-platform.sh, the GENERIC
//     rule: unquoted identifiers, nullable ADD COLUMN only). A CHECK / ADD CONSTRAINT variant is rejected by the same gate,
//     which is why the dictionary is enforced in code (typed) and not by a database CHECK in this migration.
//  2. Static shape: exactly two nullable `ADD COLUMN store_environment TEXT`, no default, no data statement.
//  3. Real PostgreSQL (initdb in a temp directory, 127.0.0.1 only): on minimal tables holding rows written the OLD way, the
//     migration leaves every old row byte for byte as it was (the new column is NULL), allows the four dictionary words and NULL,
//     deletes and rewrites nothing. Skipped, with the reason printed, without PostgreSQL server binaries or as root;
//     REQUIRE_REAL_PG=1 (CI) turns a skip into a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MIGRATIONS = join(ROOT, "packages/db/prisma/migrations");
const NAME = readdirSync(MIGRATIONS).find((d) => /^\d+_store_environment$/.test(d));
assert.ok(NAME, "the store_environment migration directory exists");
const SQL = readFileSync(join(MIGRATIONS, NAME, "migration.sql"), "utf8");
const stripComments = (s) => s.split("\n").map((l) => l.replace(/--.*/, "")).join("\n");
const statements = (s) => stripComments(s).split(";").map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean);

function runGate(sql, previous = "a".repeat(40)) {
  const dir = mkdtempSync(join(tmpdir(), "store-env-gate-"));
  try {
    const path = `packages/db/prisma/migrations/99991231000000_fixture/migration.sql`;
    mkdirSync(join(dir, dirname(path)), { recursive: true });
    writeFileSync(join(dir, path), sql);
    writeFileSync(join(dir, "migration-delta.sha256"), `${createHash("sha256").update(sql).digest("hex")}  ${path}\n`);
    writeFileSync(join(dir, "migration-delta.name-status"), `A\t${path}\n`);
    const source = readFileSync(join(ROOT, "scripts/deploy-platform.sh"), "utf8");
    const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
    assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
    return spawnSync("bash", ["-c", `${source.slice(0, entrypoint)}\nmigration_is_eligible "$STAGED" "$STAGED/migration-delta.sha256"`], {
      cwd: ROOT, encoding: "utf8", timeout: 20_000,
      env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", STAGED: dir, PREVIOUS_RELEASE_COMMIT: previous },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the migration passes the deploy gate's real generic eligibility rule", () => {
  const r = runGate(SQL);
  assert.equal(r.status, 0, r.stderr);
});

test("the missing_indexes migration passes the gate's generic rule and sorts after every other migration", () => {
  const dirs = readdirSync(MIGRATIONS).filter((d) => /^\d/.test(d));
  const idx = dirs.filter((d) => /^\d+_missing_indexes$/.test(d));
  assert.equal(idx.length, 1, "exactly one missing_indexes migration");
  assert.equal([...dirs].sort().at(-1), idx[0], "it is the newest migration by name");
  const sql = readFileSync(join(MIGRATIONS, idx[0], "migration.sql"), "utf8");
  assert.ok(statements(sql).length > 0);
  for (const s of statements(sql)) assert.match(s, /^CREATE INDEX IF NOT EXISTS \w+ ON \w+\(.+\)$/, s);
  const r = runGate(sql);
  assert.equal(r.status, 0, r.stderr);
});

test("the gate refuses the CHECK / ADD CONSTRAINT variants (why this migration carries no database CHECK)", () => {
  for (const sql of [
    `${SQL}\nALTER TABLE mobile_subscriptions ADD CONSTRAINT mobile_subscriptions_store_environment_chk CHECK (store_environment IS NULL OR store_environment IN ('production','sandbox','test','other'));\n`,
    "ALTER TABLE mobile_subscriptions ADD COLUMN store_environment TEXT CHECK (store_environment IN ('production','sandbox','test','other'));\n",
    "ALTER TABLE mobile_subscriptions ADD COLUMN store_environment TEXT NOT NULL;\n",
    'ALTER TABLE "mobile_subscriptions" ADD COLUMN "store_environment" TEXT;\n',
  ]) assert.notEqual(runGate(sql).status, 0, sql.slice(-90));
});

test("static shape: exactly two nullable TEXT columns, no default, no data statement", () => {
  assert.deepEqual(statements(SQL), [
    "ALTER TABLE mobile_subscriptions ADD COLUMN store_environment TEXT",
    "ALTER TABLE entitlement_events ADD COLUMN store_environment TEXT",
  ]);
  assert.doesNotMatch(stripComments(SQL), /\b(insert|update|delete|drop|truncate|default|not null|check|constraint|create|rename|type)\b/i);
});

// ---- real PostgreSQL ----------------------------------------------------------------------------------------------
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
if (skipReason) console.log("# store-environment migration real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => assert.fail("real-Postgres tests cannot run: " + skipReason));
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port;
const pg = (bin) => join(PGBIN, bin);
const psql = (query) => {
  const r = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", "postgres", "-c", query], { encoding: "utf8" });
  return r;
};
const ok = (query) => {
  const r = psql(query);
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 160) + " " + r.stderr);
  return r.stdout.trim();
};
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-store-env-pg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  ok(`
    CREATE TABLE mobile_subscriptions (id text PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL, plan_tier text NOT NULL, auto_renew boolean NOT NULL DEFAULT true, updated_at timestamp(3) NOT NULL);
    CREATE TABLE entitlement_events (id text PRIMARY KEY, tenant_id text NOT NULL, source text NOT NULL, plan_tier text, auto_renew boolean NOT NULL DEFAULT true);
    INSERT INTO mobile_subscriptions VALUES ('s1','t1','active','INDIVIDUAL',true,'2026-12-01 10:00:00'), ('s2','t2','expired','FREE',false,'2026-11-01 10:00:00');
    INSERT INTO entitlement_events VALUES ('e1','t1','apple','INDIVIDUAL',true), ('e2','t2','google',NULL,false);`);
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  // the temp cluster is left for the OS temp cleaner: nothing in the repository or the vault is touched
});

const digest = () => ok(`SELECT md5(string_agg(row(id, tenant_id, status, plan_tier, auto_renew, updated_at)::text, '|' ORDER BY id)) FROM mobile_subscriptions`)
  + ok(`SELECT md5(string_agg(row(id, tenant_id, source, plan_tier, auto_renew)::text, '|' ORDER BY id)) FROM entitlement_events`);

test("real PG: old rows are untouched by the migration, the new column is NULL on all of them, the four words and NULL are accepted", T, () => {
  const before = digest();
  assert.equal(ok("SELECT count(*) FROM mobile_subscriptions") + ok("SELECT count(*) FROM entitlement_events"), "22");
  ok(SQL);
  assert.equal(digest(), before, "every old row is byte for byte as it was");
  assert.equal(ok("SELECT count(*) FROM mobile_subscriptions WHERE store_environment IS NULL"), "2");
  assert.equal(ok("SELECT count(*) FROM entitlement_events WHERE store_environment IS NULL"), "2");
  for (const w of ["production", "sandbox", "test", "other"]) {
    ok(`UPDATE mobile_subscriptions SET store_environment = '${w}' WHERE id = 's1'`);
    assert.equal(ok("SELECT store_environment FROM mobile_subscriptions WHERE id = 's1'"), w);
  }
  ok("UPDATE mobile_subscriptions SET store_environment = NULL WHERE id = 's1'");
  assert.equal(ok("SELECT count(*) FROM mobile_subscriptions"), "2");
  assert.equal(ok("SELECT count(*) FROM entitlement_events"), "2");
});

test("real PG: the migration is additive only - a second application is refused, nothing is silently rewritten", T, () => {
  const r = psql(SQL);
  assert.notEqual(r.status, 0, "ADD COLUMN twice must fail loudly, never reapply");
  assert.match(r.stderr, /already exists/);
  assert.equal(ok("SELECT count(*) FROM mobile_subscriptions") + ok("SELECT count(*) FROM entitlement_events"), "22");
});
