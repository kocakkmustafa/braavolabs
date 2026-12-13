// BRA-144: static migration safety gate. Each rule has a violating fixture (red) and a
// conforming one (green); existing migrations are frozen in a baseline that may only shrink.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { BASELINE_MAX, checkMigrationSafety, checkSql, stripSql } from "./check-migration-safety.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-migration-safety.mjs");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TIMEOUTS = "SET lock_timeout = '5s';\nSET statement_timeout = '60s';\n";
const rules = (sql) => checkSql(sql).map((p) => p.rule);

test("a migration with both timeouts first and plain additive DDL is green", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\n`), []);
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
]) {
  test(`narrowing ${name} without a marker is red`, () => {
    assert.ok(rules(`${TIMEOUTS}${stmt}`).includes("contract-step"));
  });
  test(`narrowing ${name} with the contract-step marker is accepted`, () => {
    const r = rules(`${TIMEOUTS}-- migration-safety: contract-step rollback images proven\n${stmt}`);
    assert.ok(!r.includes("contract-step"));
  });
}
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
    const r = rules(`${TIMEOUTS}-- migration-safety: contract-step ok\n-- migration-safety: data-loss-approved owner approved\n${stmt}`);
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

const sha = (t) => createHash("sha256").update(t).digest("hex");
function repo({ baseline, files, digests }) {
  const root = mkdtempSync(join(tmpdir(), "mig-"));
  const put = (rel, text) => {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  };
  for (const [n, sql] of Object.entries(files)) put(`packages/db/prisma/migrations/${n}/migration.sql`, sql);
  put("packages/db/prisma/migrations/migration_lock.toml", 'provider = "postgresql"\n');
  const d = digests ?? Object.fromEntries(baseline.filter((n) => n in files).map((n) => [n, sha(files[n])]));
  put("scripts/migration-safety-baseline.json", JSON.stringify({ migrations: baseline, digests: d }));
  return root;
}
const run = (root) => spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });

test("baseline migrations are exempt, new ones are checked", () => {
  const root = repo({ baseline: ["20260101_old"], files: { "20260101_old": "DROP TABLE x;", "20260102_new": `${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;` } });
  assert.deepEqual(checkMigrationSafety(root).problems, []);
  assert.equal(run(root).status, 0);
});
test("a new violating migration makes the CLI exit 1 and names the file", () => {
  const root = repo({ baseline: [], files: { "20260102_new": "DROP TABLE x;" } });
  const r = run(root);
  assert.equal(r.status, 1);
  assert.match(r.stderr + r.stdout, /20260102_new/);
  assert.match(r.stderr + r.stdout, /requires owner approval/);
});
test("a baseline entry that is not on disk is red (stale)", () => {
  const root = repo({ baseline: ["20260101_gone"], files: {} });
  assert.ok(checkMigrationSafety(root).problems.some((p) => /20260101_gone/.test(p.message)));
});
test("a duplicated baseline entry is red", () => {
  const root = repo({ baseline: ["20260101_a", "20260101_a"], files: { "20260101_a": "" } });
  assert.ok(checkMigrationSafety(root).problems.length > 0);
});
test("the baseline may not grow beyond the frozen size", () => {
  const names = Array.from({ length: BASELINE_MAX + 1 }, (_, i) => `2026${String(i).padStart(4, "0")}_m`);
  const root = repo({ baseline: names, files: Object.fromEntries(names.map((n) => [n, ""])) });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline-grew"));
});

test("the real migrations pass (all existing ones are frozen in the baseline)", () => {
  const r = checkMigrationSafety(ROOT);
  assert.deepEqual(r.problems, []);
  assert.ok(r.baseline > 0);
});
test("the frozen baseline size is pinned independently of the script", () => {
  assert.equal(BASELINE_MAX, 68);
  assert.equal(checkMigrationSafety(ROOT).baseline, 68);
});
test("changing the content of a frozen migration is red (digest)", () => {
  const root = repo({ baseline: ["20260101_old"], files: { "20260101_old": "SELECT 1;" }, digests: { "20260101_old": sha("SELECT 2;") } });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline-digest"));
});
test("a frozen migration without a digest is red", () => {
  const root = repo({ baseline: ["20260101_old"], files: { "20260101_old": "SELECT 1;" }, digests: {} });
  assert.ok(checkMigrationSafety(root).problems.some((p) => p.rule === "baseline-digest"));
});
test("the real baseline is exactly the frozen size or smaller", () => {
  assert.ok(checkMigrationSafety(ROOT).baseline <= BASELINE_MAX);
});

const DROPC = "ALTER TABLE t DROP COLUMN c;";
test("a marker inside a string literal does not open the gate", () => {
  const sql = `${TIMEOUTS}INSERT INTO t (n) VALUES ('-- migration-safety: contract-step x');\n${DROPC}`;
  assert.ok(rules(sql).includes("contract-step"));
  const del = `${TIMEOUTS}-- migration-safety: contract-step ok\nINSERT INTO t (n) VALUES ('-- migration-safety: data-loss-approved y');\nDELETE FROM t;`;
  assert.ok(rules(del).includes("data-loss"));
});
test("a marker inside a block comment does not count", () => {
  assert.ok(rules(`${TIMEOUTS}/* -- migration-safety: contract-step x */\n${DROPC}`).includes("contract-step"));
});
test("data-loss-approved without a reason is red", () => {
  const r = rules(`${TIMEOUTS}-- migration-safety: contract-step ok\n-- migration-safety: data-loss-approved\nDELETE FROM t;`);
  assert.ok(r.includes("data-loss"));
});
for (const stmt of ["ALTER TABLE t DROP c;", "ALTER TABLE t ADD COLUMN a INT, DROP b;", "ALTER TABLE t DROP IF EXISTS c;", "DROP SCHEMA s CASCADE;", "DROP TYPE e;"]) {
  test(`narrowing without marker is red: ${stmt}`, () => {
    assert.ok(rules(`${TIMEOUTS}${stmt}`).includes("contract-step"));
  });
}
for (const stmt of ["ALTER TABLE t DROP CONSTRAINT k;", "ALTER TABLE t ALTER COLUMN c DROP NOT NULL;", "ALTER TABLE t ALTER COLUMN c DROP DEFAULT;"]) {
  test(`relaxing statement is not narrowing: ${stmt}`, () => {
    assert.deepEqual(checkSql(`${TIMEOUTS}${stmt}`), []);
  });
}
for (const stmt of ["WITH x AS (DELETE FROM t RETURNING id) SELECT * FROM x;", "DROP SCHEMA s CASCADE;", "DROP TYPE e;"]) {
  test(`data-loss without approval is red: ${stmt}`, () => {
    assert.ok(rules(`${TIMEOUTS}-- migration-safety: contract-step ok\n${stmt}`).includes("data-loss"));
  });
}
for (const sql of [
  "DO $$ BEGIN DELETE FROM t; END $$;",
  "DO $do$ BEGIN EXECUTE 'DROP TABLE t'; END $do$;",
  "CREATE FUNCTION f() RETURNS void AS $fn$ BEGIN DELETE FROM t; END $fn$ LANGUAGE plpgsql;",
]) {
  test(`dollar-quoted body is red even with markers: ${sql.slice(0, 20)}`, () => {
    const r = rules(`${TIMEOUTS}-- migration-safety: contract-step ok\n-- migration-safety: data-loss-approved ok\n${sql}`);
    assert.ok(r.includes("dollar-quoted"));
  });
}
for (const v of ["= 0", "= '0'", "TO 0", "= '0ms'", "= DEFAULT", "= ''"]) {
  test(`unlimited lock_timeout (${v}) is red`, () => {
    assert.ok(rules(`SET lock_timeout ${v};\nSET statement_timeout = '60s';\nALTER TABLE t ADD COLUMN c TEXT;`).includes("timeouts"));
  });
  test(`unlimited statement_timeout (${v}) is red`, () => {
    assert.ok(rules(`SET lock_timeout = '5s';\nSET statement_timeout ${v};\nALTER TABLE t ADD COLUMN c TEXT;`).includes("timeouts"));
  });
}
test("resetting a timeout to unlimited later in the file is red", () => {
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\nSET statement_timeout = 0;`).includes("timeouts"));
  assert.ok(rules(`${TIMEOUTS}ALTER TABLE t ADD COLUMN c TEXT;\nRESET lock_timeout;`).includes("timeouts"));
});
test("a backslash-escaped quote in an E string does not end the literal", () => {
  assert.deepEqual(checkSql(`${TIMEOUTS}INSERT INTO t (n) VALUES (E'it\\'s; DROP TABLE x');`), []);
});
