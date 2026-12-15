// BRA-168. Import only from the disposable PG16 restore harness. A single psql
// connection owns the transaction, the build and the PID sampled by ps.
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";

const indexName = "memory_embeddings_embedding_hnsw_idx";
const table = "public.memory_embeddings";
const sampleIntervalMs = 50;

function privateTarget(env) {
  const host = env?.PGHOST;
  if (!/^\/(?:private\/)?tmp\/braavo-pg16-[a-zA-Z0-9]{6}$/.test(host) ||
      env.PGUSER !== "postgres" || env.PGDATABASE !== "restored" ||
      !env.PATH || env.PGHOSTADDR || env.PGSERVICE || env.DATABASE_URL ||
      (env.PGPORT && !/^\d{1,5}$/.test(env.PGPORT))) {
    throw new Error("Expected a private PG16 restore socket");
  }
  const dir = lstatSync(host);
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077) ||
      !lstatSync(host + "/data").isDirectory()) throw new Error("Unsafe restore directory");

  // Compare both spellings of macOS's /tmp symlink. Only a socket on the test
  // cluster is acceptable, even if a different psql session passed preflight.
  const canonical = realpathSync(host);
  if (![host, "/private" + host].includes(canonical)) throw new Error("Unexpected restore path");
  const alias = canonical.replace(/^\/private\/tmp\//, "/tmp/");
  return `SELECT current_database() = 'restored' AND current_user = 'postgres'
    AND inet_server_addr() IS NULL AND current_setting('listen_addresses') = ''
    AND current_setting('server_version_num')::int BETWEEN 160000 AND 169999
    AND current_setting('data_directory') IN ('${canonical}/data', '${alias}/data')
    AND current_setting('braavo.synthetic_restore', true) = 'on'
    AND current_setting('max_parallel_maintenance_workers') = '0';`;
}

const indexInfo = `SELECT json_build_object(
  'definition', pg_get_indexdef(indexrelid), 'indexBytes', pg_relation_size(indexrelid),
  'ready', indisvalid AND indisready, 'pid', pg_backend_pid(),
  'pgVersion', current_setting('server_version'),
  'vectorVersion', (SELECT extversion FROM pg_extension WHERE extname = 'vector'),
  'maintenanceWorkMem', current_setting('maintenance_work_mem'),
  'parallelWorkers', current_setting('max_parallel_maintenance_workers')::int)
  FROM pg_index WHERE indexrelid = 'public.${indexName}'::regclass
  AND indrelid = '${table}'::regclass;`;

function rssKiB(pid) {
  const p = spawnSync("/bin/ps", ["-p", String(pid), "-o", "rss="], { encoding: "utf8", timeout: 1000 });
  const rss = Number(p.stdout);
  if (p.status !== 0 || !Number.isSafeInteger(rss) || rss <= 0) throw new Error("Backend RSS unavailable");
  return rss;
}

export async function profileHnsw({ env, sql }) {
  const guard = privateTarget(env);
  if (sql(guard) !== "t") throw new Error("Not a synthetic PG16 restore");
  const child = spawn("psql", ["-XqAt", "-w", "-v", "ON_ERROR_STOP=1"], {
    env: { PATH: env.PATH, HOME: env.PGHOST, LC_ALL: "C", PGPASSFILE: "/dev/null",
      PGHOST: env.PGHOST, PGUSER: "postgres", PGDATABASE: "restored",
      PGPORT: env.PGPORT || "5432", PGCONNECT_TIMEOUT: "5" },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise(resolve => {
    child.once("error", () => resolve(1));
    child.once("close", resolve);
  });
  child.stdin.on("error", () => child.kill("SIGKILL"));
  const deadline = setTimeout(() => child.kill("SIGKILL"), 150_000);
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  const query = async command => {
    child.stdin.write(command + "\n");
    const line = await lines.next();
    if (line.done) throw new Error("HNSW profiling session ended unexpectedly");
    return line.value;
  };

  let timer;
  try {
    if (await query(guard) !== "t") throw new Error("Refusing non-synthetic build session");
    const before = JSON.parse(await query(`BEGIN;
      SET LOCAL lock_timeout = '5s';
      SET LOCAL statement_timeout = '120s';
      SET LOCAL idle_in_transaction_session_timeout = '10s';
      LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE;
      ${indexInfo}`));
    const { definition, pid, pgVersion, vectorVersion, maintenanceWorkMem, parallelWorkers } = before;
    if (!before.ready || !vectorVersion || !Number.isSafeInteger(pid) || pid < 1 || parallelWorkers !== 0 ||
        definition !== `CREATE INDEX ${indexName} ON ${table} USING hnsw (embedding vector_cosine_ops)`) {
      throw new Error("Unexpected restored HNSW index");
    }
    const rows = Number(await query(`SELECT CASE WHEN bool_and(vector_dims(embedding) = 1536
      AND (embedding <#> embedding) < 0) THEN count(*) ELSE 0 END FROM ${table};`));
    if (!Number.isSafeInteger(rows) || rows < 1) throw new Error("Expected nonzero vector(1536) fixtures");

    if (await query(`DROP INDEX public.${indexName};
      SELECT to_regclass('public.${indexName}') IS NULL;`) !== "t") throw new Error("Index still present");
    const baselineRssKiB = rssKiB(pid);
    let peakRssKiB = 0;
    let rssSamples = 0;
    const sample = () => {
      peakRssKiB = Math.max(peakRssKiB, rssKiB(pid));
      rssSamples++;
    };
    timer = setInterval(() => {
      try { sample(); } catch { child.kill("SIGKILL"); }
    }, sampleIntervalMs);
    const buildMs = Number(await query(`SELECT clock_timestamp() AS started \\gset
      ${definition};
      SELECT extract(epoch FROM (clock_timestamp() - :'started'::timestamptz)) * 1000;`));
    clearInterval(timer);
    // Never count a post-build sample. A delayed psql response can also
    // outlast a very short build even though the server finished earlier.
    if (buildMs < sampleIntervalMs) rssSamples = 0;
    const after = JSON.parse(await query(indexInfo));
    if (!(buildMs > 0 && Number.isFinite(buildMs)) || !after.ready || after.pid !== pid ||
        after.definition !== definition || !(after.indexBytes > 0)) throw new Error("HNSW rebuild verification failed");
    child.stdin.end("COMMIT;\n");
    if (await closed !== 0) throw new Error("HNSW transaction failed");
    // RSS includes shared pages. The sampled maximum is not a cluster memory limit.
    return { rows, dimensions: 1536, pgVersion, vectorVersion, maintenanceWorkMem, parallelWorkers,
      indexBytes: after.indexBytes, buildMs, sampleIntervalMs, rssSamples, baselineRssKiB,
      peakRssKiB: rssSamples ? peakRssKiB : null,
      rssDeltaKiB: rssSamples ? peakRssKiB - baselineRssKiB : null };
  } finally {
    clearTimeout(deadline);
    clearInterval(timer);
    output.close();
    // Disconnecting without COMMIT rolls back the drop on any failure.
    if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    await closed;
  }
}
