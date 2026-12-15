// BRA-007. Synthetic data only. Create the cluster here so neither a supplied
// connection string nor an existing dump can point the drill at a real database.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const profile = args.at(-1) === "--profile-hnsw";
if (profile) args.pop();
const [arg = "1000", ...extra] = args;
const rows = Number(arg);
assert(!extra.length && /^\d+$/.test(arg) && rows >= 2 && rows <= 10000, "expected 2 to 10000 synthetic rows");
const bin = process.env.PG16_BIN;
assert(bin?.startsWith("/"), "set PG16_BIN to the absolute PostgreSQL 16 bin directory");
const path = bin + ":" + process.env.PATH;
const version = execFileSync(join(bin, "postgres"), ["--version"], { env: { PATH: path }, encoding: "utf8" }).trim();
assert(/\(PostgreSQL\) 16\./.test(version), "expected PostgreSQL 16, got " + version);
for (const name of ["initdb", "pg_ctl", "psql", "pg_dump"]) {
  assert(existsSync(join(bin, name)), "missing PG16 program " + name);
}

// A short, private Unix socket directory also works on macOS. Never inherit
// service files, DATABASE_URL, PGOPTIONS, client startup files or passwords.
const tmp = mkdtempSync("/tmp/braavo-pg16-");
const data = join(tmp, "data");
const env = {
  PATH: path, HOME: tmp, LC_ALL: "C", PGUSER: "postgres", PGHOST: tmp, PGDATABASE: "restored",
};
function run(command, args, overrides = {}) {
  return execFileSync(command, args, {
    cwd: root, env: { ...env, ...overrides }, encoding: "utf8", timeout: 300_000,
  }).trim();
}
function sql(query, db = "restored") {
  return run("psql", ["-XqAt", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", query]);
}

function snapshot(db) {
  const counts = sql(`
    SELECT string_agg(format('SELECT %L AS name, count(*) AS n FROM public.%I', relname, relname),
                      ' UNION ALL ' ORDER BY relname)
    FROM pg_class WHERE relkind IN ('r','p') AND relnamespace='public'::regnamespace`, db);
  assert(counts, "empty schema");
  return {
    counts: sql(counts + " ORDER BY name", db),
    rls: sql(`SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class
      WHERE relnamespace='public'::regnamespace AND relkind IN ('r','p') ORDER BY relname`, db),
    policies: sql("SELECT row_to_json(p) FROM pg_policies p WHERE schemaname='public' ORDER BY tablename, policyname", db),
    indexes: sql("SELECT indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY indexname", db),
    vectors: sql("SELECT count(*), md5(string_agg(md5(embedding::text), '' ORDER BY id)) FROM memory_embeddings", db),
  };
}

try {
  run("initdb", ["-D", data, "-U", "postgres", "-E", "UTF8", "--locale=C", "--auth-local=trust", "--auth-host=reject"]);
  run("pg_ctl", ["-D", data, "-w", "-l", join(tmp, "postgres.log"), "-o",
    `-k ${tmp} -c listen_addresses='' -c max_parallel_maintenance_workers=0 -c braavo.synthetic_restore=on`, "start"]);
  assert.equal(sql("SHOW server_version_num", "postgres").slice(0, 2), "16");
  for (const db of ["source", "restored"]) sql("CREATE DATABASE " + db, "postgres");
  run(join(root, "packages/db/node_modules/.bin/prisma"),
    ["migrate", "deploy", "--schema", "packages/db/prisma/schema.prisma"],
    { DATABASE_URL: `postgresql://postgres@localhost/source?host=${tmp}&schema=public` });
  sql(`
    INSERT INTO tenants(id,name,slug,updated_at) SELECT t,t,t,now() FROM unnest(ARRAY['t0','t1']) t;
    INSERT INTO companies(id,tenant_id,name,slug,updated_at) SELECT id,id,id,id,now() FROM tenants;
    INSERT INTO memory_items(id,company_id,type,content,updated_at)
      SELECT i::text,'t'||(i%2),'SEMANTIC','synthetic '||i,now() FROM generate_series(1,${rows}) i;
    SELECT setseed(0.42);
    INSERT INTO memory_embeddings(id,memory_item_id,embedding)
      SELECT i::text,i::text,ARRAY(SELECT (random()*2-1)::real FROM generate_series(1,1536) WHERE i > 0)::vector
      FROM generate_series(1,${rows}) i;`, "source");
  assert.equal(sql("SELECT count(DISTINCT md5(embedding::text)) FROM memory_embeddings WHERE vector_norm(embedding)>0 AND vector_dims(embedding)=1536", "source"), String(rows));
  const original = snapshot("source");
  assert.match(original.indexes, /memory_embeddings_embedding_hnsw_idx .* USING hnsw .*vector_cosine_ops/);

  const dump = join(tmp, "source.sql.gz");
  const start = performance.now();
  run("pg_dump", ["-d", "source", "--no-owner", "--no-acl", "-Z", "6", "-f", dump]);
  const dumped = performance.now();
  const result = run("bash", ["packages/db/scripts/restore-with-grants.sh", dump, "restored"]);
  const restored = performance.now();
  assert.match(result, /^result=PASS$/m);
  assert.deepEqual(snapshot("restored"), original);
  for (const tenant of [0, 1]) {
    const visible = sql(`BEGIN; SET LOCAL ROLE aicos_app; SET LOCAL app.tenant_id='t${tenant}';
      SELECT count(*), count(*) FILTER (WHERE id::integer % 2 <> ${tenant}) FROM memory_embeddings;
      ROLLBACK;`);
    assert.equal(visible, Math.floor((rows + tenant) / 2) + "|0");
  }
  let hnsw;
  if (profile) {
    const { profileHnsw } = await import("./hnsw-profile.mjs");
    hnsw = await profileHnsw({ env, sql });
    assert.equal(hnsw.rows, rows);
    assert.deepEqual(snapshot("restored"), original);
  }
  console.log(JSON.stringify({
    hnsw,
    version, pgvector: sql("SELECT extversion FROM pg_extension WHERE extname='vector'"),
    tables: original.counts.split("\n").length, rows, dimensions: 1536, tenantsChecked: 2,
    dumpBytes: statSync(dump).size, dumpMs: Math.round(dumped - start),
    restoreWithGrantsMs: Math.round(restored - dumped),
  }));
} finally {
  // Do not remove a data directory after a failed shutdown.
  if (existsSync(join(data, "postmaster.pid"))) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  rmSync(tmp, { recursive: true, force: true });
}
