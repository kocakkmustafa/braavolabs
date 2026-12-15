// The fake psql only reads stdin. No PostgreSQL server or real backup is used.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { profileHnsw } from "./hnsw-profile.mjs";

const idx = "memory_embeddings_embedding_hnsw_idx";
const definition = `CREATE INDEX ${idx} ON public.memory_embeddings USING hnsw (embedding vector_cosine_ops)`;

function fixture(t, scenario = "ok") {
  const root = mkdtempSync("/tmp/braavo-pg16-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "data"));
  const log = join(root, "statements");
  const env = { PGHOST: root, PGUSER: "postgres", PGDATABASE: "restored", PATH: root };
  const sql = stmt => {
    assert.match(stmt, /braavo\.synthetic_restore/);
    assert.match(stmt, /data_directory/);
    assert.doesNotMatch(stmt, /\b(DROP|CREATE)\b/);
    return "t";
  };
  writeFileSync(join(root, "psql"), `#!${process.execPath}
const fs = require("node:fs");
const scenario = ${JSON.stringify(scenario)};
const info = {
  definition: ${JSON.stringify(definition)}, ready: true, indexBytes: 32768, pid: process.pid,
  pgVersion: "16.9", vectorVersion: "0.8.1", maintenanceWorkMem: "64MB", parallelWorkers: 0,
};
let dropped = false;
const reader = require("node:readline").createInterface({input: process.stdin});
reader.on("line", line => {
  fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
  if (line.includes("max_parallel_maintenance_workers') = '0'")) console.log(scenario === "foreign" ? "f" : "t");
  if (line.includes("AND indrelid =")) {
    if (scenario === "wrong-index") info.definition += " WHERE false";
    if (dropped && scenario === "invalid") info.ready = false;
    console.log(JSON.stringify(info));
  }
  if (line.includes("THEN count(*)")) console.log(scenario === "empty" ? "0" : "1200");
  if (line.includes("DROP INDEX")) dropped = true;
  if (line.includes("to_regclass")) console.log("t");
  if (line.includes("CREATE INDEX")) {
    if (scenario === "error") process.exit(1);
    if (scenario === "fast") console.log("0.5");
    else setTimeout(() => console.log("123.5"), 125);
  }
  if (line.includes("COMMIT") && scenario === "commit-error") process.exit(1);
});
`, { mode: 0o700 });
  return { env, sql, statements: () => existsSync(log) ? readFileSync(log, "utf8") : "" };
}

test("refuses external targets and overrides before making a query", async t => {
  const { env } = fixture(t);
  for (const override of [{ PGHOST: "localhost" }, { PGHOST: "/tmp" }, { PGDATABASE: "aicos_prod" },
    { PGHOSTADDR: "127.0.0.1" }, { PGSERVICE: "external" }, { DATABASE_URL: "postgres://example.invalid" }]) {
    await assert.rejects(profileHnsw({ env: { ...env, ...override }, sql: () => assert.fail("unexpected query") }),
      /private PG16 restore socket/);
  }
});

test("requires the marker even before starting the build session", async t => {
  const { env, statements } = fixture(t);
  await assert.rejects(profileHnsw({ env, sql: () => "f" }), /Not a synthetic/);
  assert.equal(statements(), "");
});

for (const [scenario, reason] of [["foreign", /non-synthetic/], ["wrong-index", /Unexpected restored/],
    ["empty", /fixtures/], ["error", /ended unexpectedly/], ["invalid", /verification/]]) {
  test(`no commit on ${scenario}`, async t => {
    const f = fixture(t, scenario);
    await assert.rejects(profileHnsw(f), reason);
    assert.doesNotMatch(f.statements(), /COMMIT/);
    if (["foreign", "wrong-index", "empty"].includes(scenario)) assert.doesNotMatch(f.statements(), /DROP INDEX/);
  });
}

test("a failed commit cannot return a successful measurement", async t => {
  await assert.rejects(profileHnsw(fixture(t, "commit-error")), /transaction failed/);
});

test("a rebuild shorter than the sampling interval cannot report a memory peak", async t => {
  const p = await profileHnsw(fixture(t, "fast"));
  assert.equal(p.buildMs, 0.5);
  assert.equal(p.peakRssKiB, null);
  assert.equal(p.rssDeltaKiB, null);
  assert.equal(p.rssSamples, 0);
});

test("samples the build PID and commits only after rechecking the index", async t => {
  const f = fixture(t);
  const p = await profileHnsw(f);
  assert.equal(p.dimensions, 1536);
  assert.equal(p.rows, 1200);
  assert.equal(p.buildMs, 123.5);
  assert.equal(p.parallelWorkers, 0);
  assert.ok(p.peakRssKiB >= p.baselineRssKiB && p.baselineRssKiB > 0 && p.rssSamples > 0);
  assert.equal(p.rssDeltaKiB, p.peakRssKiB - p.baselineRssKiB);
  assert.match(f.statements(), /BEGIN;[\s\S]+DROP INDEX public\.memory_embeddings_embedding_hnsw_idx;[\s\S]+CREATE INDEX[\s\S]+pg_get_indexdef[\s\S]+COMMIT;/);
});
