import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkRlsCoverage, evaluateCoverage, parseSchemaTables, replayMigrations, stripSql } from "./check-rls-coverage.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "check-rls-coverage.mjs");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const model = (name, map) => `model ${name} {\n  id String @id\n${map ? `  @@map("${map}")\n` : ""}}\n`;
const covered = (t, p = "tenant_rls") => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY;\nCREATE POLICY ${p} ON ${t} USING (true);\n`;

// Builds a throw-away repo with schema.prisma, migrations (in the given order) and rls-exemptions.json.
function repo({ schema, migrations, exemptions = { exempt: [], pendingPolicy: [] } }) {
  const root = mkdtempSync(join(tmpdir(), "rls-"));
  const files = {
    "packages/db/prisma/schema.prisma": schema,
    "packages/db/rls-exemptions.json": typeof exemptions === "string" ? exemptions : JSON.stringify(exemptions),
  };
  migrations.forEach((sql, i) => {
    files[`packages/db/prisma/migrations/2026010${i}000000_m${i}/migration.sql`] = sql;
  });
  files["packages/db/prisma/migrations/migration_lock.toml"] = 'provider = "postgresql"\n';
  for (const [rel, text] of Object.entries(files)) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, text);
  }
  return root;
}
const run = (root) => spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });

test("covered table passes", () => {
  const r = checkRlsCoverage(repo({ schema: model("Agent", "agents"), migrations: ["CREATE TABLE agents (id TEXT);", covered("agents")] }));
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.covered, ["agents"]);
});

test("new table without RLS and without exemption fails", () => {
  const r = checkRlsCoverage(
    repo({ schema: model("Agent", "agents") + model("Widget", "widgets"), migrations: [covered("agents"), "CREATE TABLE widgets (id TEXT);"] }),
  );
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /uncovered table: widgets \(model Widget\): RLS not enabled/);
});

test("RLS enabled but no policy fails", () => {
  const r = checkRlsCoverage(repo({ schema: model("Agent", "agents"), migrations: ["ALTER TABLE agents ENABLE ROW LEVEL SECURITY;"] }));
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /agents .*RLS enabled but no policy/);
});

test("policy without RLS enabled fails", () => {
  const r = checkRlsCoverage(repo({ schema: model("Agent", "agents"), migrations: ["CREATE POLICY p ON agents USING (true);"] }));
  assert.match(r.problems[0], /RLS not enabled/);
});

test("@@map decides the table name; a model without @@map uses the model name", () => {
  assert.deepEqual(parseSchemaTables(model("MediaAsset", "media_assets") + model("Plain")), [
    { model: "MediaAsset", table: "media_assets" },
    { model: "Plain", table: "Plain" },
  ]);
  const ok = checkRlsCoverage(repo({ schema: model("MediaAsset", "media_assets"), migrations: [covered('"media_assets"')] }));
  assert.deepEqual(ok.problems, []);
  // Coverage on the model name does not count for the mapped table.
  const bad = checkRlsCoverage(repo({ schema: model("MediaAsset", "media_assets"), migrations: [covered('"MediaAsset"')] }));
  assert.match(bad.problems[0], /uncovered table: media_assets/);
});

test("enums, comments and a commented @@map are ignored by the schema parser", () => {
  const schema = `enum Plan {\n  A\n}\n// model Ghost {\nmodel Real {\n  id String @id\n  // @@map("nope")\n  @@map("reals")\n}\n`;
  assert.deepEqual(parseSchemaTables(schema), [{ model: "Real", table: "reals" }]);
});

test("RLS disabled in a later migration fails", () => {
  const r = checkRlsCoverage(
    repo({ schema: model("Agent", "agents"), migrations: [covered("agents"), "ALTER TABLE IF EXISTS ONLY public.agents DISABLE ROW LEVEL SECURITY;"] }),
  );
  assert.match(r.problems[0], /agents .*RLS not enabled/);
});

test("policy dropped in a later migration fails; drop + recreate passes", () => {
  const dropped = checkRlsCoverage(repo({ schema: model("Agent", "agents"), migrations: [covered("agents"), "DROP POLICY IF EXISTS tenant_rls ON agents;"] }));
  assert.match(dropped.problems[0], /RLS enabled but no policy/);
  const recreated = checkRlsCoverage(
    repo({ schema: model("Agent", "agents"), migrations: [covered("agents"), "DROP POLICY IF EXISTS tenant_rls ON agents;\nCREATE POLICY tenant_rls ON agents USING (true);"] }),
  );
  assert.deepEqual(recreated.problems, []);
});

test("dropping one of two policies keeps the table covered", () => {
  const r = checkRlsCoverage(
    repo({ schema: model("Agent", "agents"), migrations: [covered("agents", "a") + "CREATE POLICY b ON agents USING (true);", "DROP POLICY a ON agents;"] }),
  );
  assert.deepEqual(r.problems, []);
});

test("DROP TABLE clears the state of a re-created table", () => {
  const r = checkRlsCoverage(
    repo({ schema: model("Agent", "agents"), migrations: [covered("agents"), "DROP TABLE IF EXISTS other, agents CASCADE;\nCREATE TABLE agents (id TEXT);"] }),
  );
  assert.match(r.problems[0], /uncovered table: agents/);
});

test("table rename carries RLS state to the new name", () => {
  const r = checkRlsCoverage(repo({ schema: model("Agent", "agents"), migrations: [covered("old_agents"), 'ALTER TABLE "old_agents" RENAME TO agents;'] }));
  assert.deepEqual(r.problems, []);
  // A RENAME COLUMN is not a table rename.
  const col = replayMigrations([covered("agents"), "ALTER TABLE agents RENAME COLUMN a TO b;"]);
  assert.ok(col.get("agents").rls);
});

test("policy rename keeps the policy", () => {
  const s = replayMigrations([covered("agents", "a"), "ALTER POLICY a ON agents RENAME TO b;"]);
  assert.deepEqual([...s.get("agents").policies], ["b"]);
});

test("RLS keywords in comments and string literals are not statements", () => {
  const sql = "-- ALTER TABLE agents ENABLE ROW LEVEL SECURITY;\n/* CREATE POLICY x ON agents */\nSELECT 'ALTER TABLE agents ENABLE ROW LEVEL SECURITY';\n";
  assert.equal(replayMigrations([sql]).size, 0);
  assert.doesNotMatch(stripSql(sql), /ENABLE/);
});

test("quoted identifiers keep their case; unquoted fold to lower case; non-public schemas are ignored", () => {
  const s = replayMigrations([
    'ALTER TABLE "Mixed" ENABLE ROW LEVEL SECURITY; ALTER TABLE Lower ENABLE ROW LEVEL SECURITY; ALTER TABLE audit.agents ENABLE ROW LEVEL SECURITY;',
  ]);
  assert.deepEqual([...s.keys()].sort(), ["Mixed", "lower"]);
});

test("migrations replay in directory order", () => {
  // m0 disables, m1 enables: ordered replay ends covered.
  const r = checkRlsCoverage(
    repo({ schema: model("Agent", "agents"), migrations: ["ALTER TABLE agents DISABLE ROW LEVEL SECURITY;", covered("agents")] }),
  );
  assert.deepEqual(r.problems, []);
});

test("exempt table without RLS passes; pendingPolicy table is reported but does not fail", () => {
  const r = checkRlsCoverage(
    repo({
      schema: model("Bench", "bench_runs") + model("Ref", "referrals"),
      migrations: ["CREATE TABLE bench_runs (id TEXT);"],
      exemptions: { exempt: [{ table: "bench_runs", reason: "global" }], pendingPolicy: [{ table: "referrals", reason: "YENI-14b" }] },
    }),
  );
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.exempt, [{ table: "bench_runs", reason: "global" }]);
  assert.deepEqual(r.pending, [{ table: "referrals", reason: "YENI-14b", why: "RLS not enabled" }]);
});

test("stale exemption (table not in schema) fails, in both lists", () => {
  const r = checkRlsCoverage(
    repo({
      schema: model("Agent", "agents"),
      migrations: [covered("agents")],
      exemptions: { exempt: [{ table: "gone", reason: "x" }], pendingPolicy: [{ table: "gone_too", reason: "x" }] },
    }),
  );
  assert.equal(r.problems.length, 2);
  assert.match(r.problems[0], /stale exempt entry: gone /);
  assert.match(r.problems[1], /stale pendingPolicy entry: gone_too /);
});

test("unnecessary exemption (table is covered) fails, in both lists", () => {
  const r = checkRlsCoverage(
    repo({
      schema: model("Agent", "agents") + model("Ref", "referrals"),
      migrations: [covered("agents") + covered("referrals")],
      exemptions: { exempt: [{ table: "agents", reason: "x" }], pendingPolicy: [{ table: "referrals", reason: "x" }] },
    }),
  );
  assert.equal(r.problems.length, 2);
  assert.match(r.problems.join("\n"), /unnecessary exempt entry: agents/);
  assert.match(r.problems.join("\n"), /unnecessary pendingPolicy entry: referrals/);
});

test("empty reason, duplicate entry and malformed lists fail", () => {
  const tables = [{ model: "A", table: "a" }];
  const state = new Map();
  assert.match(evaluateCoverage(tables, state, { exempt: [{ table: "a", reason: "  " }], pendingPolicy: [] }).problems[0], /a has an empty reason/);
  assert.match(
    evaluateCoverage(tables, state, { exempt: [{ table: "a", reason: "x" }], pendingPolicy: [{ table: "a", reason: "y" }] }).problems[0],
    /listed more than once/,
  );
  assert.match(evaluateCoverage(tables, state, { exempt: [] }).problems[0], /"pendingPolicy" must be an array/);
});

test("CLI exit codes: 0 when covered, 1 with the uncovered table named, 1 fail-closed on missing inputs", () => {
  const ok = run(repo({ schema: model("Agent", "agents"), migrations: [covered("agents")] }));
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /check-rls-coverage: ok \(1 tables, 1 migrations: 1 covered, 0 exempt, 0 pending policy\)/);

  const bad = run(repo({ schema: model("Agent", "agents") + model("Widget", "widgets"), migrations: [covered("agents")] }));
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /uncovered table: widgets/);

  const none = run(mkdtempSync(join(tmpdir(), "rls-empty-")));
  assert.equal(none.status, 1);
  assert.match(none.stderr, /fail closed/);

  const badJson = run(repo({ schema: model("Agent", "agents"), migrations: [covered("agents")], exemptions: "{" }));
  assert.equal(badJson.status, 1);
  assert.match(badJson.stderr, /not valid JSON/);
});

test("pending tables print under their own heading", () => {
  const r = run(
    repo({ schema: model("Ref", "referrals"), migrations: ["SELECT 1;"], exemptions: { exempt: [], pendingPolicy: [{ table: "referrals", reason: "YENI-14b" }] } }),
  );
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /pending a policy migration[^\n]*\n {2}- referrals: RLS not enabled \(YENI-14b\)/);
});

test("the real repository is green", () => {
  const r = checkRlsCoverage(ROOT);
  assert.equal(r.fatal, undefined);
  assert.deepEqual(r.problems, []);
  assert.ok(r.tables >= 60 && r.covered.length >= 50, `expected the real schema, got ${r.tables} tables / ${r.covered.length} covered`);
  const cli = run(ROOT);
  assert.equal(cli.status, 0, cli.stderr);
});
