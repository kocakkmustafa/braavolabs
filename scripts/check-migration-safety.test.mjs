// BRA-144: static migration safety gate. Each rule has a violating fixture (red) and a
// conforming one (green); existing migrations are frozen in a baseline that may only shrink.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BASELINE_MAX, MIGRATIONS_DIR, checkMigrationSafety, checkSql, listNewMigrations, stripSql } from "./check-migration-safety.mjs";
import { BASELINE_PINS } from "./migration-safety-pins.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-migration-safety.mjs");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUTS = "SET lock_timeout = '5s';\nSET statement_timeout = '60s';\n";
const rules = (sql) => checkSql(sql).map((p) => p.rule);

test("a migration with both timeouts first and plain additive DDL is green", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\n`), []);
});

test("a BEFORE TRUNCATE event is safe but a following TRUNCATE still requires approval", () => {
  const guard = TIMEOUTS + "CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON audit.events FOR EACH STATEMENT EXECUTE FUNCTION audit.deny();";
  assert.deepEqual(checkSql(guard), []);
  assert.deepEqual(checkSql(guard.replace("CREATE TRIGGER", "CREATE OR REPLACE TRIGGER")), []);
  assert.ok(rules(guard + " TRUNCATE audit.events;").includes("data-loss"));
  assert.ok(rules(guard + " DELETE FROM audit.events;").includes("data-loss"));
});

test("missing lock_timeout is red", () => {
  assert.ok(rules("SET statement_timeout = '60s';\nALTER TABLE t ADD COLUMN c TEXT;").includes("timeouts"));
});
test("missing statement_timeout is red", () => {
  assert.ok(rules("SET lock_timeout = '5s';\nALTER TABLE t ADD COLUMN c TEXT;").includes("timeouts"));
});
test("timeouts after the first real statement are red", () => {
  assert.ok(rules(`ALTER TABLE t ADD COLUMN c TEXT;\n${TIMEOUTS}`).includes("timeouts"));
});
test("SET LOCAL timeouts count", () => {
  assert.deepEqual(checkSql("SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '1min';\nALTER TABLE t ADD COLUMN c TEXT;"), []);
});

test("CREATE INDEX without CONCURRENTLY on an existing table is red", () => {
  assert.ok(rules(`${TIMEOUTS}CREATE INDEX i ON t (c);`).includes("index-concurrently"));
});
test("CREATE UNIQUE INDEX without CONCURRENTLY on an existing table is red", () => {
  assert.ok(rules(`${TIMEOUTS}CREATE UNIQUE INDEX i ON "t" (c);`).includes("index-concurrently"));
});
test("CREATE INDEX on a table created in the same migration is green", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}CREATE TABLE "n" (id TEXT);\nCREATE INDEX i ON "n" (id);`), []);
});
test("a lone CREATE INDEX CONCURRENTLY is green (a transaction-free migration cannot carry SET)", () => {
  assert.deepEqual(checkSql("CREATE INDEX CONCURRENTLY IF NOT EXISTS i ON t (c);"), []);
});
test("CREATE INDEX CONCURRENTLY next to another statement is red (Prisma runs the file as one implicit transaction)", () => {
  assert.ok(rules(`${TIMEOUTS}CREATE INDEX CONCURRENTLY i ON t (c);`).includes("concurrently-alone"));
});

for (const [name, stmt] of [
  ["DROP COLUMN", "ALTER TABLE t DROP COLUMN c;"],
  ["SET NOT NULL", "ALTER TABLE t ALTER COLUMN c SET NOT NULL;"],
  ["foreign key without NOT VALID", "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id);"],
  ["ALTER COLUMN TYPE", "ALTER TABLE t ALTER COLUMN c TYPE BIGINT;"],
  ["ALTER COLUMN SET DATA TYPE", "ALTER TABLE t ALTER COLUMN c SET DATA TYPE BIGINT;"],
  ["DROP TABLE", "DROP TABLE t;"],
  ["RENAME TO", "ALTER TABLE t RENAME TO renamed;"],
  ["RENAME COLUMN", 'ALTER TABLE IF EXISTS ONLY public."T" RENAME COLUMN "old name" TO "new name";'],
  ["RENAME on a quoted table", 'ALTER TABLE "old""name" RENAME TO newer;'],
  ["RENAME shorthand", 'ALTER TABLE t RENAME "old name" TO c;'],
  ["RENAME on a possibly existing table", "CREATE TABLE IF NOT EXISTS t (id INT); ALTER TABLE t RENAME id TO n;"],
  ["RENAME on a different schema", "CREATE TABLE a.t (id INT); ALTER TABLE b.t RENAME TO renamed;"],
]) {
  test(`narrowing ${name} without a marker is red`, () => {
    assert.ok(rules(`${TIMEOUTS}${stmt}`).includes("contract-step"));
  });
  test(`narrowing ${name} with the contract-step marker is accepted`, () => {
    const r = rules(`${TIMEOUTS}-- migration-safety: contract-step rollback images proven\n${stmt}`);
    assert.ok(!r.includes("contract-step"));
  });
}
test("an unquoted Turkish table name still requires a rename marker", () => {
  assert.deepEqual(rules(`${TIMEOUTS}ALTER TABLE şirketler RENAME TO firmalar;`), ["contract-step"]);
});
test("a closing identifier quote can touch the RENAME keyword", () => {
  assert.deepEqual(rules(`${TIMEOUTS}ALTER TABLE public."t"RENAME COLUMN c TO d;`), ["contract-step"]);
});
test("renaming a constraint or a column on a fresh table does not need a contract marker", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t RENAME CONSTRAINT t_pk TO t_pk_new;`), []);
  assert.deepEqual(checkSql(`${TIMEOUTS}CREATE TABLE t (id INT); ALTER TABLE t RENAME COLUMN id TO n;`), []);
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t ADD COLUMN "rename to" TEXT;`), []);
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE before_rename ADD COLUMN c TEXT;`), []);
});
test("foreign key with NOT VALID is not narrowing", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (a) REFERENCES u (id) NOT VALID;`), []);
});
test("a contract-step marker without a reason does not count", () => {
  assert.ok(rules(`${TIMEOUTS}-- migration-safety: contract-step\nALTER TABLE t DROP COLUMN c;`).includes("contract-step"));
});

for (const [name, stmt] of [
  ["DELETE", "DELETE FROM t WHERE a = 1;"],
  ["TRUNCATE", "TRUNCATE TABLE t;"],
  ["DROP TABLE", "DROP TABLE t;"],
]) {
  test(`data-loss ${name} without approval is red and says owner approval`, () => {
    const p = checkSql(`${TIMEOUTS}-- migration-safety: contract-step ok\n${stmt}`).find((x) => x.rule === "data-loss");
    assert.ok(p);
    assert.match(p.message, /requires owner approval/);
  });
  test(`data-loss ${name} with the approval marker has no data-loss finding`, () => {
    const r = rules(`${TIMEOUTS}-- migration-safety: contract-step ok\n-- migration-safety: data-loss-approved owner agreed\n${stmt}`);
    assert.ok(!r.includes("data-loss"));
  });
}

test("keywords in comments and string literals are not findings", () => {
  const sql = `${TIMEOUTS}-- DROP TABLE t; DELETE FROM t;\n/* TRUNCATE t; CREATE INDEX i ON t (c); */\nINSERT INTO t (note) VALUES ('DROP TABLE x; ALTER TABLE t DROP COLUMN c');`;
  assert.deepEqual(checkSql(sql), []);
});
test("stripSql blanks comments and strings", () => {
  assert.ok(!/DROP/.test(stripSql("-- DROP\nSELECT 'DROP', 1 /* DROP */;")));
});

test("BASELINE_MAX is pinned at 68", () => {
  assert.equal(BASELINE_MAX, 68);
});

test("a marker inside a string literal does not open the gate", () => {
  assert.ok(rules(`${TIMEOUTS}INSERT INTO t (n) VALUES ('-- migration-safety: contract-step x');\nALTER TABLE t DROP COLUMN c;`).includes("contract-step"));
  assert.ok(rules(`${TIMEOUTS}INSERT INTO t (n) VALUES ('-- migration-safety: data-loss-approved ok');\nDELETE FROM t;`).includes("data-loss"));
});
test("a marker inside a block comment does not open the gate", () => {
  assert.ok(rules(`${TIMEOUTS}/* -- migration-safety: contract-step x */\nALTER TABLE t DROP COLUMN c;`).includes("contract-step"));
});
test("a marker inside a dollar-quoted body does not open the gate", () => {
  assert.ok(rules(`${TIMEOUTS}SELECT $$\n-- migration-safety: contract-step x\n$$;\nALTER TABLE t DROP COLUMN c;`).includes("contract-step"));
});
test("a real comment line marker, also trailing a statement, is accepted", () => {
  assert.ok(!rules(`${TIMEOUTS}ALTER TABLE t DROP COLUMN c; -- migration-safety: contract-step rollback proven`).includes("contract-step"));
});

test("ALTER TABLE ... DROP c without the COLUMN word is narrowing", () => {
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t DROP c;`).includes("contract-step"));
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t ADD COLUMN d INT, DROP c;`).includes("contract-step"));
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t DROP IF EXISTS c;`).includes("contract-step"));
});
test("dropping a constraint, default or NOT NULL is not narrowing", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t DROP CONSTRAINT k, ALTER COLUMN c DROP DEFAULT, ALTER COLUMN d DROP NOT NULL;`), []);
});
test("DELETE inside a WITH query is data loss", () => {
  assert.ok(rules(`${TIMEOUTS}WITH x AS (DELETE FROM t RETURNING *) SELECT * FROM x;`).includes("data-loss"));
});
test("DROP SCHEMA ... CASCADE is narrowing and data loss", () => {
  const r = rules(`${TIMEOUTS}DROP SCHEMA s CASCADE;`);
  assert.ok(r.includes("contract-step") && r.includes("data-loss"));
});
test("DROP TYPE is narrowing", () => {
  assert.ok(rules(`${TIMEOUTS}DROP TYPE e;`).includes("contract-step"));
});
test("a DO block is red whatever it contains", () => {
  assert.ok(rules(`${TIMEOUTS}DO $$ BEGIN PERFORM 1; END $$;`).includes("do-block"));
  assert.ok(rules(`${TIMEOUTS}DO $x$ BEGIN PERFORM 1; END $x$;`).includes("do-block"));
});
test("DDL and DELETE inside a function body are scanned", () => {
  const fn = (body) => `${TIMEOUTS}CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $fn$ BEGIN ${body} END $fn$;`;
  assert.ok(rules(fn("DELETE FROM t;")).includes("data-loss"));
  assert.ok(rules(fn("ALTER TABLE t DROP COLUMN c;")).includes("contract-step"));
  assert.ok(rules(fn("ALTER TABLE t RENAME TO renamed;")).includes("contract-step"));
  assert.deepEqual(checkSql(fn("PERFORM 1;")), []);
});

test("unbounded timeouts are red", () => {
  for (const v of ["0", "= 0", "TO 0", "= '0'", "= '0ms'", "= DEFAULT"]) {
    const set = (name) => `SET ${name} ${v.startsWith("=") || v.startsWith("TO") ? v : `= ${v}`};\n`;
    assert.ok(rules(`${set("lock_timeout")}SET statement_timeout = '60s';\nALTER TABLE t ADD COLUMN c TEXT;`).includes("timeouts"), `lock ${v}`);
    assert.ok(rules(`SET lock_timeout = '5s';\n${set("statement_timeout")}ALTER TABLE t ADD COLUMN c TEXT;`).includes("timeouts"), `statement ${v}`);
  }
});
test("positive timeouts in other units are green", () => {
  assert.deepEqual(checkSql("SET lock_timeout TO '500ms';\nSET statement_timeout = 30000;\nALTER TABLE t ADD COLUMN c TEXT;"), []);
});

test("data-loss-approved without a reason does not count", () => {
  const sql = `${TIMEOUTS}-- migration-safety: contract-step ok\n-- migration-safety: data-loss-approved\nDELETE FROM t;`;
  assert.ok(rules(sql).includes("data-loss"));
  assert.ok(!rules(sql.replace("data-loss-approved", "data-loss-approved owner agreed")).includes("data-loss"));
});

test("a backslash-escaped quote inside an E string does not end it", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}INSERT INTO t (n) VALUES (E'it\\'s; DROP TABLE x; --');`), []);
});
test("a backslash does not escape in a plain string", () => {
  assert.ok(rules(`${TIMEOUTS}INSERT INTO t (n) VALUES ('a\\'); DROP TABLE x;`).includes("data-loss"));
});

function entry(name, files) {
  return { name, sha256: createHash("sha256").update(files[name] ?? "").digest("hex") };
}
function repo({ baseline, files, entries }) {
  const root = mkdtempSync(join(tmpdir(), "mig-"));
  const put = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  for (const [n, sql] of Object.entries(files)) put(`packages/db/prisma/migrations/${n}/migration.sql`, sql);
  put("packages/db/prisma/migrations/migration_lock.toml", 'provider = "postgresql"\n');
  put("scripts/migration-safety-baseline.json", JSON.stringify({ migrations: entries ?? baseline.map((n) => entry(n, files)) }));
  return root;
}
const run = (root) => spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });

// Use one genuine frozen file so the CLI fixture exercises the same pins as CI.
const frozenName = Object.keys(BASELINE_PINS)[0];
const frozen = { name: frozenName, sha256: BASELINE_PINS[frozenName] };
const original = readFileSync(join(ROOT, MIGRATIONS_DIR, frozen.name, "migration.sql"));

test("a subset of the pinned baseline is exempt, new migrations are checked", () => {
  const root = repo({ baseline: [frozen.name], files: { [frozen.name]: original, "20260102_new": `${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;` } });
  assert.deepEqual(checkMigrationSafety(root), { problems: [], baseline: 1, checked: 1 });
  assert.deepEqual(listNewMigrations(root), [join(MIGRATIONS_DIR, "20260102_new", "migration.sql")]);
  assert.equal(run(root).status, 0);
});
for (const [change, name, sql] of [
  ["swap a migration name", "20260102_new", original],
  ["re-hash a changed file", frozen.name, "SELECT 2;"],
]) {
  test(`a matching baseline and file cannot ${change}`, () => {
    const root = repo({ baseline: [name], files: { [name]: sql } });
    assert.deepEqual(checkMigrationSafety(root).problems.map((p) => p.rule), ["baseline-pin"]);
    assert.deepEqual(listNewMigrations(root), [join(MIGRATIONS_DIR, name, "migration.sql")]);
    const r = run(root);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /baseline-pin/);
  });
}
test("a new violating migration makes the CLI exit 1 and names the file", () => {
  const root = repo({ baseline: [], files: { "20260102_new": "DROP TABLE x;" } });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /20260102_new/);
  assert.match(r.stderr + r.stdout, /requires owner approval/);
});
test("a baseline entry that is not on disk is red (stale)", () => {
  const root = repo({ baseline: ["20260101_gone"], files: {} });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline" && /20260101_gone/.test(p.message)));
});
test("a duplicated baseline entry is red", () => {
  const root = repo({ baseline: ["20260101_a", "20260101_a"], files: { "20260101_a": "" } });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline" && /twice/.test(p.message)));
});
test("the baseline may not grow beyond the frozen size", () => {
  const names = Array.from({ length: BASELINE_MAX + 1 }, (_, i) => `2026${String(i).padStart(4, "0")}_m`);
  const root = repo({ baseline: names, files: Object.fromEntries(names.map((n) => [n, ""])) });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline-grew"));
});

test("a frozen migration whose content changed is red", () => {
  const changed = repo({ entries: [frozen], files: { [frozen.name]: "SELECT 2;" } });
  assert.deepEqual(checkMigrationSafety(changed).problems.map((p) => p.rule), ["baseline-modified"]);
  assert.deepEqual(listNewMigrations(changed), [join(MIGRATIONS_DIR, frozen.name, "migration.sql")]);
});
test("baseline entries must be objects with a name and a 64-hex digest", () => {
  const files = { "20260101_a": "" };
  for (const bad of ["20260101_a", { name: "20260101_a" }, { name: "20260101_a", sha256: "abc" }]) {
    const root = repo({ baseline: [], files, entries: [bad] });
    assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline"), JSON.stringify(bad));
  }
});
test("the real baseline entries carry digests that match the migration files", () => {
  const baseline = JSON.parse(readFileSync(join(ROOT, "scripts", "migration-safety-baseline.json"), "utf8")).migrations;
  assert.ok(baseline.length > 0 && baseline.every((e) => /^[0-9a-f]{64}$/.test(e.sha256)));
});
test("the baseline file keeps each name and its digest on separate lines", () => {
  const lines = readFileSync(join(ROOT, "scripts", "migration-safety-baseline.json"), "utf8").split("\n");
  assert.ok(lines.some((l) => /[0-9a-f]{64}/.test(l)));
  for (const l of lines) assert.ok(!(/[0-9a-f]{64}/.test(l) && /"name"/.test(l)), l);
});

test("the real migrations pass (all existing ones are frozen in the baseline)", () => {
  const r = checkMigrationSafety(ROOT);
  assert.deepEqual(r.problems, []);
  assert.ok(r.baseline > 0);
});
test("the real baseline is exactly the frozen size or smaller", () => {
  assert.ok(checkMigrationSafety(ROOT).baseline <= BASELINE_MAX);
});

const LATER = [
  "SET lock_timeout = 0",
  "SET statement_timeout = 0",
  "SET lock_timeout = DEFAULT",
  "SET statement_timeout TO DEFAULT",
  "SET lock_timeout = '0'",
  "SET statement_timeout = '0ms'",
  "SET LOCAL lock_timeout = 0",
  "SET LOCAL statement_timeout = '0'",
  "RESET lock_timeout",
  "RESET statement_timeout",
  "RESET ALL",
];
for (const stmt of LATER) {
  test(`later unbounded timeout or reset is red: ${stmt}`, () => {
    assert.ok(rules(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\n${stmt};\nALTER TABLE t ADD COLUMN d TEXT;`).includes("timeouts"));
  });
}
test("later unbounded timeout inside a DO body is red", () => {
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\nDO $$ BEGIN SET lock_timeout = 0; END $$;`).includes("timeouts"));
});
test("a later positive timeout and a commented or quoted RESET are green", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\nSET LOCAL lock_timeout = '2s';\n-- RESET ALL;\nSELECT 'RESET ALL';`), []);
});

const T = (sql) => rules(`${TIMEOUTS}${sql}`);
test("unbounded quoted timeout in a function body is red", () => {
  assert.ok(T("CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN SET lock_timeout = '0'; END $$;\nSELECT f();").includes("timeouts"));
});
test("unbounded quoted timeout in a DO body is red", () => {
  assert.ok(T("DO $$ BEGIN SET statement_timeout = '0'; END $$;").includes("timeouts"));
});
test("a quoted positive timeout in a body with an unquoted header does not crash", () => {
  const sql = "SET lock_timeout = 5000;\nSET statement_timeout = 5000;\nCREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$ BEGIN SET lock_timeout = '5s'; END $$;";
  assert.doesNotThrow(() => checkSql(sql));
  assert.deepEqual(rules(sql), []);
});
for (const stmt of [
  "SELECT set_config('lock_timeout', '0', true)",
  "SELECT pg_catalog.set_config('statement_timeout', '0', true)",
  "SELECT set_config('lock_timeout', '5s', true)",
  'SET "statement_timeout" = 0',
  'RESET "lock_timeout"',
  "SET lock_timeout = '0.4ms'",
  "SET statement_timeout = '100us'",
  "SET lock_timeout TO DEFAULT",
]) {
  test(`later bypass is red: ${stmt}`, () => {
    assert.ok(T(`ALTER TABLE t ADD COLUMN c TEXT;\n${stmt};`).includes("timeouts"));
  });
}
test("a name-only SET of a timeout is red", () => {
  assert.ok(T("ALTER TABLE t ADD COLUMN c TEXT;\nSET lock_timeout FROM CURRENT;").includes("timeouts"));
});
test("a sub-millisecond head timeout is red", () => {
  assert.ok(rules("SET lock_timeout = '100us';\nSET statement_timeout = '60s';\nALTER TABLE t ADD COLUMN c TEXT;").includes("timeouts"));
});
for (const stmt of [
  "SELECT set_config('application_name', 'x', true), set_config('lock_timeout', '0', true)",
  'SELECT "set_config"(\'lock_timeout\', \'0\', true)',
  'SELECT pg_catalog."set_config"(\'statement_timeout\', \'0\', true)',
  "SELECT set_config(current_setting('x'), '0', true)",
  "SELECT set_config('search_path', 'public', true)",
  "UPDATE pg_settings SET setting = '0' WHERE name = 'statement_timeout'",
  "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $$ SELECT set_config('lock_timeout', '0', true) $$",
]) {
  test(`set_config or pg_settings is red: ${stmt}`, () => {
    const out = T(`ALTER TABLE t ADD COLUMN c TEXT;\n${stmt};`);
    assert.ok(out.includes("timeouts"));
  });
}
test("set_config or pg_settings inside a string or comment is green", () => {
  assert.deepEqual(T("ALTER TABLE t ADD COLUMN c TEXT;\n-- set_config(x)\nSELECT 'pg_settings set_config';"), []);
});
