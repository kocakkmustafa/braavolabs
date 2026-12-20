// BRA-007: tests for scripts/restore-drill-remote.sh and .github/workflows/ops-restore-drill.yml.
// Nothing here reaches Docker, PostgreSQL, SSH or a real backup: sudo, docker, psql, flock, date,
// free, df and journalctl are replaced by fakes on PATH. The fake psql records every call, so the
// tests can assert the safety rules (explicit -d, fixed write statements, read-only live queries).
// The restore pipeline itself (gunzip | grep -v hnsw | psql) runs for real against a fixture dump.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/restore-drill-remote.sh");
const script = readFileSync(SCRIPT, "utf8");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-restore-drill.yml"), "utf8");

const DUMP_NAME = "/backups/aicos_prod_20261202-030000.sql.gz";
const NOW = 1_796_000_000; // fixed "now" (epoch seconds) of the fake clock

// A tiny plain-SQL dump: one HNSW index statement that must be filtered, one data row that merely
// CONTAINS the words (must survive), ordinary statements, and the pg_dump trailer.
const DUMP_SQL = [
  "CREATE TABLE public.memory_items (id text, body text);",
  "COPY public.memory_items (id, body) FROM stdin;",
  "1\tplain row",
  "2\tmentions CREATE INDEX x ON public.t USING hnsw (v) inside a sentence",
  "\\.",
  "CREATE INDEX memory_embeddings_embedding_hnsw_idx ON public.memory_embeddings USING hnsw (embedding public.vector_cosine_ops);",
  "CREATE INDEX plain_idx ON public.memory_items USING btree (id);",
  "-- PostgreSQL database dump complete",
  "",
].join("\n");

const BASE = {
  FX_HOUR: "02", FX_NOW: String(NOW), FX_RUNNING: "true",
  FX_DUMP: DUMP_NAME, FX_BYTES: String(50 * 1048576), FX_MTIME: String(NOW - 5 * 3600),
  FX_GZIP_RC: "0", FX_TRAILER_RC: "0",
  FX_LIVE_MB: "500", FX_DISK: "5000", FX_MEM: "900", FX_OOM: "0", FX_JOURNAL_FAIL: "0",
  FX_EXISTING: "0", FX_LOCK_RC: "0", FX_PGMEM: "20.5%", FX_DUMP_RUNNING: "1", FX_TOOLS_RC: "0", FX_MEM_DURING: "900", FX_RESTORE_SLEEP: "0", FX_RESTORE_RC: "0", FX_DROP_FAIL: "0",
  FX_TABLES_DRILL: "68", FX_TABLES_LIVE: "68", FX_RLS_DRILL: "51", FX_RLS_LIVE: "51",
  FX_IDX_DRILL: "190", FX_IDX_LIVE: "190",
  FX_MIG_DRILL: "20261121100000_email_suppression", FX_MIG_LIVE: "20261121100000_email_suppression",
  FX_SEL_DRILL: "10", FX_SEL_LIVE: "12",
};

function harness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-restore-drill-"));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const state = join(dir, "state"); mkdirSync(state);
  const exe = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o700); };
  const real = (name) => spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8" }).stdout.trim();
  writeFileSync(join(dir, "fixture.sql.gz"), gzipSync(DUMP_SQL));
  writeFileSync(join(state, "exists"), String(overrides.FX_EXISTING ?? BASE.FX_EXISTING));
  writeFileSync(join(state, "date-calls"), "0");

  exe("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
  exe("flock", 'exit "${FX_LOCK_RC:-0}"');
  exe("date", [
    'case "$*" in',
    '  "-u +%H") echo "$FX_HOUR";;',
    '  "-u +%s") n=$(cat "$STATE/date-calls"); echo $((n + 1)) > "$STATE/date-calls"; echo $((FX_NOW + n * 3));;',
    '  *) exit 1;;',
    'esac',
  ].join("\n"));
  // free: $FX_MEM normally, $FX_MEM_DURING while the fake restore stream is running (watchdog tests).
  exe("free", 'm="$FX_MEM"; [ -f "$STATE/restoring" ] && m="$FX_MEM_DURING"\necho "              total        used        free      shared  buff/cache   available"\necho "Mem:           1900         800         100           5         900         $m"');
  exe("df", 'd="$FX_DISK"; [ -f "$STATE/restoring" ] && [ -n "${FX_DISK_DURING:-}" ] && d="$FX_DISK_DURING"\necho "Filesystem 1048576-blocks Used Available Capacity Mounted on"\necho "/dev/x 20000 1000 $d 10% /var/lib/docker"');
  exe("journalctl", [
    '[ "$FX_JOURNAL_FAIL" = 1 ] && exit 1',
    'i=0; while [ "$i" -lt "$FX_OOM" ]; do echo "kernel: Out of memory: Killed process $i (postgres)"; i=$((i + 1)); done',
    'echo "kernel: unrelated line"',
  ].join("\n"));
  // docker: answers inspect/info itself, and for `exec` runs the command with the -e variables exported.
  exe("docker", [
    'echo "docker $*" >> "$RECORD"',
    'case "$1" in',
    '  inspect) echo "$FX_RUNNING"; exit 0;;',
    '  info) echo "/var/lib/docker"; exit 0;;',
    '  stats) m="$FX_PGMEM"; [ -f "$STATE/restoring" ] && [ -n "${FX_PGMEM_DURING:-}" ] && m="$FX_PGMEM_DURING"; echo "$m"; exit 0;;',
    '  exec) shift;;',
    '  *) exit 2;;',
    'esac',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -e) shift; case "$1" in DUMP=*) export DUMP="$FIXTURE";; *=*) export "$1";; *) ;; esac; shift;;',
    '    -i) shift;;',
    '    aicos-backup) shift; break;;',
    '    *) shift;;',
    '  esac',
    'done',
    'case "$*" in',
    '  "sh -c ls -1 /backups/"*) echo "$FX_DUMP"; exit 0;;',
    '  "stat -c %s "*) echo "$FX_BYTES"; exit 0;;',
    '  "stat -c %Y "*) echo "$FX_MTIME"; exit 0;;',
    '  "sh -c pgrep -x pg_dump"*) echo "rc=$FX_DUMP_RUNNING"; exit 0;;',
    '  "sh -c for t in timeout"*) echo "rc=$FX_TOOLS_RC"; exit 0;;',
    '  *"gzip -t"*) exit "$FX_GZIP_RC";;',
    '  *"dump complete"*) exit "$FX_TRAILER_RC";;',
    '  timeout*) shift; shift; exec "$@";;',   // timeout N sh -c '<pipeline>': run the real pipeline
    '  psql*) exec "$@";;',
    'esac',
    'exit 3',
  ].join("\n"));
  // psql: records calls; answers by database and SQL; a call without -c reads stdin (the restore stream).
  exe("psql", [
    'db=""; sqls=(); while [ "$#" -gt 0 ]; do case "$1" in -d) db="$2"; shift 2;; -c) sqls+=("$2"); shift 2;; *) shift;; esac; done',
    'if [ "${#sqls[@]}" -eq 0 ]; then',
    '  echo "db=$db restore-stream" >> "$RECORD"',
    '  touch "$STATE/restoring"; cat > "$SINK"',
    '  [ "$FX_RESTORE_SLEEP" -gt 0 ] && sleep "$FX_RESTORE_SLEEP"',
    '  rm -f "$STATE/restoring"',
    '  [ "$(cat "$STATE/exists")" = 0 ] && exit 1   # the throw-away database was dropped under the stream (FORCE)',
    '  exit "$FX_RESTORE_RC"',
    'fi',
    'for sql in "${sqls[@]}"; do',
    '  echo "db=$db opts=[${PGOPTIONS:-}] sql=$sql" >> "$RECORD"',
    '  case "$sql" in',
    '    "CREATE DATABASE aicos_restore_probe") echo 1 > "$STATE/exists";;',
    '    "DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)") [ "$FX_DROP_FAIL" = 1 ] || echo 0 > "$STATE/exists";;',
    '    "ALTER DATABASE aicos_restore_probe SET "*) ;;',
    '    *"FROM pg_database WHERE datname"*) cat "$STATE/exists";;',
    '    *"pg_database_size(\'aicos_prod\')"*) echo "$FX_LIVE_MB";;',
    '    *"pg_database_size(\'aicos_restore_probe\')"*) echo 123;;',
    '    *"relkind IN (\'r\',\'p\')"*) [ "$db" = aicos_prod ] && echo "$FX_TABLES_LIVE" || echo "$FX_TABLES_DRILL";;',
    '    *"relrowsecurity"*) [ "$db" = aicos_prod ] && echo "$FX_RLS_LIVE" || echo "$FX_RLS_DRILL";;',
    '    *"FROM pg_indexes"*) [ "$db" = aicos_prod ] && echo "$FX_IDX_LIVE" || echo "$FX_IDX_DRILL";;',
    '    *"_prisma_migrations"*) [ "$db" = aicos_prod ] && echo "$FX_MIG_LIVE" || echo "$FX_MIG_DRILL";;',
    // per-table override FX_SEL_<table>_DRILL / _LIVE, else the common FX_SEL_DRILL / FX_SEL_LIVE
    '    "SELECT count(*) FROM public."*) t="${sql##*public.}"; side=DRILL; [ "$db" = aicos_prod ] && side=LIVE; v="FX_SEL_${t}_${side}"; w="FX_SEL_${side}"; echo "${!v:-${!w}}";;',
    '    *) exit 9;;',
    '  esac',
    'done',
  ].join("\n"));

  const env = {
    PATH: bin + ":" + dirname(real("gunzip")) + ":/usr/bin:/bin",
    HOME: dir, STATE: state, RECORD: join(dir, "record"), SINK: join(dir, "sink"),
    FIXTURE: join(dir, "fixture.sql.gz"),
    PGPASSWORD: "test-placeholder-pw",
    ...BASE, ...overrides,
  };
  // The mode is the script's first argument; the tests run `full` unless a test says otherwise.
  const modeArgs = "DRILL_MODE_ARG" in overrides ? (overrides.DRILL_MODE_ARG === null ? [] : [overrides.DRILL_MODE_ARG]) : ["full"];
  // viaStdin: run it the way production does (`ssh … 'bash -s' < script`): the script text is the shell's stdin.
  const run = (viaStdin = false) => {
    const r = viaStdin
      ? spawnSync("/bin/bash", ["-s", "--", ...modeArgs], { encoding: "utf8", env, timeout: 30000, input: script })
      : spawnSync("/bin/bash", [SCRIPT, ...modeArgs], { encoding: "utf8", env, timeout: 30000 });
    const record = existsSync(env.RECORD) ? readFileSync(env.RECORD, "utf8").split("\n").filter(Boolean) : [];
    const sink = existsSync(env.SINK) ? readFileSync(env.SINK, "utf8") : null;
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, record, sink, exists: readFileSync(join(state, "exists"), "utf8").trim() };
  };
  return { run, cleanup: () => rmSync(dir, { recursive: true, force: true }) }; // exact test-created directory only
}
function drill(overrides, viaStdin = false) { const h = harness(overrides); try { return h.run(viaStdin); } finally { h.cleanup(); } }

const LINE = /^[a-z0-9][a-z0-9 <>=()-]{1,46}: [A-Za-z0-9._-]{1,40}$/;
const psqlCalls = (r) => r.record.filter((l) => l.startsWith("db="));
const writes = (r) => psqlCalls(r).filter((l) => /\b(CREATE DATABASE|ALTER DATABASE|DROP DATABASE)\b/.test(l));

function assertPublicShape(r) {
  for (const l of r.stdout.split("\n").filter(Boolean)) assert.match(l, LINE, "unsafe output line: " + l);
  for (const secret of ["test-placeholder-pw", "aicos_prod", "/backups", "aicos_prod_2026", "restore_probe"]) {
    assert.ok(!r.stdout.includes(secret) && !r.stderr.includes(secret), secret + " must never be printed");
  }
}

test("PASS path: everything holds, the throw-away database is created, filled and dropped, output is label: value only", () => {
  const r = drill();
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^result: PASS$/m);
  for (const l of ["restore ok: yes", "table count equal: yes", "rls table count equal: yes", "newest migration equal: yes",
    "dump older than live schema: no", "selected tables restored<=live: yes", "temp db dropped: yes", "hnsw index rebuilt: not-tested",
    "watchdog tripped: no", "postgres container mem pct: 20",
    "tenants rows restored: 5-19", "tenants rows live: 5-19", "users rows restored: 5-19", "users rows live: 5-19",
    "runs rows restored: 5-19", "runs rows live: 5-19", "approvals rows restored: 5-19", "approvals rows live: 5-19"]) {
    assert.ok(r.stdout.split("\n").includes(l), "missing line: " + l);
  }
  assertPublicShape(r);
  assert.equal(r.exists, "0", "the throw-away database is gone at the end");
});

test("the HNSW statement is filtered out of the restore stream, a data row that merely mentions it is kept", () => {
  const r = drill();
  assert.ok(r.sink, "restore stream reached psql");
  assert.ok(!/USING hnsw \(embedding/.test(r.sink), "the HNSW CREATE INDEX statement is removed");
  assert.ok(r.sink.includes("mentions CREATE INDEX x ON public.t USING hnsw (v) inside a sentence"), "data row must survive");
  assert.ok(r.sink.includes("CREATE INDEX plain_idx"), "other indexes are kept");
  assert.ok(r.sink.includes("PostgreSQL database dump complete"));
});

const notRun = [
  ["window", { FX_HOUR: "12" }],
  ["window", { FX_HOUR: "05" }],
  ["window", { FX_HOUR: "00" }],
  ["backup-container", { FX_RUNNING: "false" }],
  ["no-dump", { FX_DUMP: "" }],
  ["no-dump", { FX_DUMP: "/backups/../etc/passwd" }],
  ["dump-stale", { FX_MTIME: String(NOW - 40 * 3600) }],
  ["dump-incomplete", { FX_GZIP_RC: "1" }],
  ["dump-incomplete", { FX_TRAILER_RC: "1" }],
  ["live-size-unreadable", { FX_LIVE_MB: "" }],
  ["disk", { FX_DISK: String(3 * 500 + 50 - 1) }],
  ["memory", { FX_MEM: "399" }],
  ["postgres-memory", { FX_PGMEM: "61.0%" }],
  ["postgres-memory-unreadable", { FX_PGMEM: "n/a" }],
  ["backup-running", { FX_DUMP_RUNNING: "0" }],
  ["backup-check-unreadable", { FX_DUMP_RUNNING: "127" }],
  ["container-tools", { FX_TOOLS_RC: "1" }],
  ["container-tools", { FX_TOOLS_RC: "" }],
  ["oom", { FX_OOM: "1" }],
  ["oom-unreadable", { FX_JOURNAL_FAIL: "1" }],
  ["temp-db-exists", { FX_EXISTING: "1" }],
  ["lock", { FX_LOCK_RC: "1" }],
];
for (const [reason, overrides] of notRun) {
  test("NOT RUN (" + reason + ") " + JSON.stringify(overrides) + ": exit 10, nothing created, nothing dropped", () => {
    const r = drill(overrides);
    assert.equal(r.status, 10, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp("^not run reason: " + reason + "$", "m"));
    assert.match(r.stdout, /^result: NOT-RUN$/m);
    assert.deepEqual(writes(r), [], "no CREATE/ALTER/DROP may be issued before every precondition holds");
    assertPublicShape(r);
  });
}

test("the exact thresholds pass: disk = 3 x live + dump, memory = 400 MB, dump age = 36 h, hour 01 and 04", () => {
  for (const o of [{ FX_DISK: String(3 * 500 + 50) }, { FX_MEM: "400" }, { FX_MTIME: String(NOW - 36 * 3600) }, { FX_HOUR: "01" }, { FX_HOUR: "04" }]) {
    const r = drill(o);
    assert.equal(r.status, 0, JSON.stringify(o) + "\n" + r.stdout);
  }
});

test("a pre-existing throw-away database is never dropped (this run did not create it)", () => {
  const r = drill({ FX_EXISTING: "1" });
  assert.deepEqual(writes(r), []);
  assert.equal(r.exists, "1", "left exactly as found");
});

test("restore failure: FAIL, exit 20, the throw-away database is still dropped and proven gone", () => {
  const r = drill({ FX_RESTORE_RC: "3" });
  assert.equal(r.status, 20);
  assert.match(r.stdout, /^restore ok: no$/m);
  assert.match(r.stdout, /^temp db dropped: yes$/m);
  assert.match(r.stdout, /^result: FAIL$/m);
  assert.equal(r.exists, "0");
  assertPublicShape(r);
});

test("drop failure is reported (temp db dropped: no) and the run fails", () => {
  const r = drill({ FX_DROP_FAIL: "1" });
  assert.equal(r.status, 20);
  assert.match(r.stdout, /^temp db dropped: no$/m);
  assert.match(r.stdout, /^result: FAIL$/m);
});

test("comparison failures fail the drill: table count, RLS count, empty or larger-than-live selected tables, unrelated newest migration", () => {
  for (const [o, line] of [
    [{ FX_TABLES_DRILL: "60" }, "table count equal: no"],
    [{ FX_RLS_DRILL: "40" }, "rls table count equal: no"],
    [{ FX_SEL_DRILL: "0" }, "selected tables restored<=live: no"],
    [{ FX_SEL_DRILL: "13" }, "selected tables restored<=live: no"],
    [{ FX_MIG_DRILL: "" }, "newest migration equal: no"],
  ]) {
    const r = drill(o);
    assert.equal(r.status, 20, JSON.stringify(o) + "\n" + r.stdout);
    assert.ok(r.stdout.split("\n").includes(line), JSON.stringify(o) + " expected " + line + "\n" + r.stdout);
  }
});

test("a dump older than the live schema (live moved on after the dump) is reported, not failed", () => {
  const r = drill({ FX_MIG_DRILL: "20261101000000_a", FX_MIG_LIVE: "20261121100000_b" });
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^newest migration equal: no$/m);
  assert.match(r.stdout, /^dump older than live schema: yes$/m);
});

test("every psql call names its database; writes go only to the maintenance database and only with the fixed statements; live queries are read-only", () => {
  const r = drill();
  const calls = psqlCalls(r);
  assert.ok(calls.length > 10);
  for (const c of calls) assert.match(c, /^db=(aicos_prod|aicos_restore_probe|postgres)( |$)/, "database must be explicit and allowlisted: " + c);
  const w = writes(r);
  assert.deepEqual(w.map((l) => l.replace(/^db=postgres opts=\[\] sql=/, "")), [
    "CREATE DATABASE aicos_restore_probe",
    "ALTER DATABASE aicos_restore_probe SET maintenance_work_mem = '32MB'",
    "ALTER DATABASE aicos_restore_probe SET max_parallel_maintenance_workers = 0",
    "ALTER DATABASE aicos_restore_probe SET synchronous_commit = off",
    "DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)",
  ], "the only write statements, in order");
  for (const l of w) assert.ok(l.startsWith("db=postgres "), "writes only on the maintenance database: " + l);
  for (const c of calls.filter((l) => l.startsWith("db=aicos_prod"))) {
    assert.match(c, /default_transaction_read_only=on/, "live query must be read-only: " + c);
    assert.ok(/^db=aicos_prod opts=\[[^\]]*\] sql=(SELECT|select)/.test(c), "live queries are SELECTs: " + c);
  }
  assert.ok(!calls.some((l) => l.startsWith("db=aicos_restore_probe") && /DROP|CREATE DATABASE/.test(l)));
  assert.match(r.record.find((l) => l.startsWith("db=aicos_restore_probe restore-stream")) ?? "", /restore-stream/);
});

test("script text: PGDATABASE is emptied, the fixed names are constants, the live database is never the target of a write", () => {
  assert.match(script, /^export PGDATABASE=$/m);
  assert.match(script, /^readonly DRILL_DB="aicos_restore_probe"$/m);
  assert.match(script, /^readonly LIVE_DB="aicos_prod"$/m);
  assert.doesNotMatch(script, /DROP DATABASE[^\n]*aicos_prod|CREATE DATABASE[^\n]*aicos_prod|dropdb|createdb/);
  // (the tool-presence probe `command -v ... psql` only looks the binary up; it never connects)
  const psqlLines = script.split("\n").filter((l) => /\bpsql\b/.test(l) && !/^\s*#/.test(l) && !/command -v /.test(l));
  for (const l of psqlLines) assert.match(l, /-d |-d\\?$|psql -X/, "psql line without an explicit database: " + l);
  // restore runs inside the container under timeout (killing the docker client would not stop it)
  assert.match(script, /exec -e PGDATABASE= -e "DUMP=\$dump" "\$BACKUP_CT" timeout "\$RESTORE_TIMEOUT_S" sh -c/);
  assert.match(script, /--single-transaction/);
  assert.match(script, /set \+x/);
});

test("the workflow: manual only, main only, production environment, one run at a time, approval bound to the exact commit, script on stdin, output filtered", () => {
  assert.match(workflow, /^on:\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run):/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /concurrency:\n  group: ops-production-db-change\n  cancel-in-progress: false/);
  assert.match(workflow, /approved_sha:/);
  assert.match(workflow, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  // Inputs reach the shell through env only, never interpolated into the script body.
  const runBody = workflow.split("        run: |\n")[1];
  assert.ok(runBody && !/\$\{\{/.test(runBody), "no ${{ }} expression inside the run script");
  assert.match(workflow, /'timeout -k 60 2100 bash -s -- '"\$DRILL_MODE" < "\$payload_file"/, "the whole remote run is time-boxed; the mode is a validated argument");
  assert.match(workflow, /cat scripts\/restore-drill-remote\.sh\n/, "the payload ends with the checked-out script");
  assert.match(workflow, /if \[\[ "\$DRILL_MODE" == rehearse \]\]; then\n/, "SQL assignments precede the script only in rehearse mode");
  assert.match(workflow, /\[\[ "\$DRILL_MODE" =~ \^\(check\|full\|rehearse\)\$ \]\]/, "the mode is validated before it reaches the shell command");
  assert.match(workflow, /mode:\n(?:.*\n)*?        default: check\n/, "check is the default mode");
  assert.match(workflow, /-o ServerAliveInterval=15 -o ServerAliveCountMax=4/, "a dead SSH session is noticed");
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/, "checkout names the dispatched commit");
  assert.match(workflow, /\[\[ "\$\(git rev-parse HEAD\)" == "\$APPROVED_SHA" \]\]/, "HEAD is compared with the approved SHA");
  assert.match(workflow, /grep -E '\^\([a-z0-9 <=|-]+\): \[A-Za-z0-9\._-\]\{1,40\}\$'/, "public filter is a fixed label list");
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /set \+x/);
  assert.doesNotMatch(workflow, /docker (compose|restart|stop|rm)|\bdeploy\b.*run:/);
  // the approval check comes before any secret is written to disk
  assert.ok(workflow.indexOf("GITHUB_SHA") < workflow.indexOf("LIGHTSAIL_SSH_KEY\" >"), "SHA check first");
});

test("row counts of the four selected tables are printed as buckets, never as exact numbers", () => {
  const cases = [
    [{ FX_SEL_DRILL: "3", FX_SEL_LIVE: "1500" }, "1-4", "100-up", 0],
    [{ FX_SEL_DRILL: "99", FX_SEL_LIVE: "100" }, "20-99", "100-up", 0],
    [{ FX_SEL_DRILL: "10000", FX_SEL_LIVE: "123456" }, "100-up", "100-up", 0],
    [{ FX_SEL_DRILL: "0", FX_SEL_LIVE: "5" }, "zero", "5-19", 20], // an empty restored table is a FAIL, and visible
    [{ FX_SEL_DRILL: "x", FX_SEL_LIVE: "5" }, "unreadable", "unreadable", 20],
  ];
  for (const [o, restored, live, status] of cases) {
    const r = drill(o);
    assert.equal(r.status, status, JSON.stringify(o) + "\n" + r.stdout);
    for (const t of ["tenants", "users", "runs", "approvals"]) {
      assert.ok(r.stdout.split("\n").includes(t + " rows restored: " + restored), t + " restored bucket " + restored + "\n" + r.stdout);
      assert.ok(r.stdout.split("\n").includes(t + " rows live: " + live), t + " live bucket " + live + "\n" + r.stdout);
    }
    for (const exact of ["1500", "123456"]) assert.ok(!r.stdout.includes(": " + exact), "no exact count in the public output");
    assertPublicShape(r);
  }
});

test("each table gets ITS OWN bucket (no label/table mix-up), bucket edges are exact, a leading zero counts as decimal", () => {
  const edges = [["1", "1-4"], ["4", "1-4"], ["5", "5-19"], ["19", "5-19"], ["20", "20-99"], ["99", "20-99"], ["100", "100-up"], ["9999", "100-up"], ["10000", "100-up"]];
  for (const [n, bucket] of edges) {
    const r = drill({ FX_SEL_DRILL: n, FX_SEL_LIVE: "20000" });
    assert.equal(r.status, 0, n + "\n" + r.stdout);
    assert.ok(r.stdout.split("\n").includes("users rows restored: " + bucket), n + " -> " + bucket + "\n" + r.stdout);
  }
  const r = drill({
    FX_SEL_tenants_DRILL: "3", FX_SEL_tenants_LIVE: "4", FX_SEL_users_DRILL: "10", FX_SEL_users_LIVE: "19",
    FX_SEL_runs_DRILL: "50", FX_SEL_runs_LIVE: "99", FX_SEL_approvals_DRILL: "500", FX_SEL_approvals_LIVE: "9999",
  });
  assert.equal(r.status, 0, r.stdout);
  for (const l of ["tenants rows restored: 1-4", "tenants rows live: 1-4", "users rows restored: 5-19", "users rows live: 5-19",
    "runs rows restored: 20-99", "runs rows live: 20-99", "approvals rows restored: 100-up", "approvals rows live: 100-up"]) {
    assert.ok(r.stdout.split("\n").includes(l), "missing " + l + "\n" + r.stdout);
  }
  // "08" is 8, not an invalid octal: 8 <= 10 holds and the run passes
  const z = drill({ FX_SEL_DRILL: "08", FX_SEL_LIVE: "10" });
  assert.equal(z.status, 0, z.stdout);
  assert.ok(z.stdout.split("\n").includes("tenants rows restored: 5-19"), z.stdout);
});

test("the bucket set is the census set (zero, 1-4, 5-19, 20-99, 100-up) and no other token can appear", () => {
  const tokens = [...script.matchAll(/printf '([^']+)'/g)].map((m) => m[1]).filter((t) => /^(zero|\d+-\w+)$/.test(t));
  assert.deepEqual(tokens, ["zero", "1-4", "5-19", "20-99", "100-up"]);
  for (const n of ["0", "1", "4", "5", "19", "20", "99", "100", "100000"]) {
    const r = drill({ FX_SEL_DRILL: n, FX_SEL_LIVE: "100000" });
    const got = r.stdout.split("\n").find((l) => l.startsWith("users rows restored: "))?.split(": ")[1];
    assert.ok(["zero", "1-4", "5-19", "20-99", "100-up"].includes(got), n + " -> " + got);
  }
});

test("every line the script can print matches the workflow's public filter (nothing is dropped by accident)", () => {
  const r = drill();
  for (const l of r.stdout.split("\n").filter(Boolean)) assert.match(l, LINE);
  const labels = [...script.matchAll(/emit "([a-z0-9 <>=()-]+)"/g)].map((m) => m[1]);
  assert.ok(labels.length >= 15);
  for (const label of labels) assert.match(label + ": yes", LINE, "label shape: " + label);
});

test("the workflow's public filter lists exactly the labels the script can emit", () => {
  const scriptLabels = new Set([...script.matchAll(/(?:emit|eq) "([a-z0-9 <>=()-]+)"/g)].map((m) => m[1]));
  scriptLabels.delete("invalid label"); // emit()'s own fallback label is never published
  const alt = workflow.match(/grep -E '\^\(([^)]+)\): \[A-Za-z0-9\._-\]\{1,40\}\$'/)?.[1];
  assert.ok(alt, "filter alternation found");
  const filterLabels = new Set(alt.split("|"));
  assert.deepEqual([...scriptLabels].sort(), [...filterLabels].sort());
});

test("watchdog: free memory collapsing during the restore drops the throw-away database and the run FAILS", () => {
  const r = drill({ FX_RESTORE_SLEEP: "4", FX_MEM_DURING: "100", DRILL_WATCHDOG_INTERVAL_S: "1" });
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /^watchdog tripped: yes$/m);
  assert.match(r.stdout, /^restore ok: no$/m);
  assert.match(r.stdout, /^result: FAIL$/m);
  assert.match(r.stdout, /^temp db dropped: yes$/m);
  assert.equal(r.exists, "0");
  assert.ok(psqlCalls(r).some((l) => l.includes("DROP DATABASE IF EXISTS aicos_restore_probe WITH (FORCE)")));
  assertPublicShape(r);
});

test("watchdog: the live postgres container's memory climbing during the restore trips it too", () => {
  // FX_PGMEM is read before the run (20%) AND by the watchdog; start high enough for the watchdog only.
  const r = drill({ FX_RESTORE_SLEEP: "4", DRILL_WATCHDOG_INTERVAL_S: "1", FX_PGMEM_DURING: "95.0%" });
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /^watchdog tripped: yes$/m);
  assert.equal(r.exists, "0");
});

test("a dropped SSH session cannot kill the script before its cleanup (SIGPIPE ignored); CREATED is set only after CREATE succeeded", () => {
  assert.match(script, /^trap '' PIPE$/m);
  const create = script.indexOf("create_drill_db || {");
  const created = script.indexOf("\nCREATED=1 ", create);
  assert.ok(create > 0 && created > create, "CREATED=1 comes after the CREATE DATABASE call");
  assert.ok(script.indexOf("watchdog \"$root\"") > created, "the watchdog starts after the throw-away database exists");
  assert.match(script, /watchdog "\$root" <\/dev\/null >\/dev\/null 2>&1 9>&- 3>&- &/);
});

test("run as production runs it (script text on stdin, `bash -s`): no child eats the rest of the script, same result", () => {
  const r = drill({}, true);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^result: PASS$/m);
  assert.match(r.stdout, /^temp db dropped: yes$/m);
  assert.equal(r.exists, "0");
});

test("watchdog: blind (every reading unreadable) for six turns in a row counts as a breach", () => {
  const r = drill({ FX_RESTORE_SLEEP: "9", DRILL_WATCHDOG_INTERVAL_S: "1", FX_MEM_DURING: "x", FX_DISK_DURING: "x", FX_PGMEM_DURING: "n/a" });
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /^watchdog tripped: yes$/m);
  assert.equal(r.exists, "0");
});

test("watchdog lifetime: the cleanup kills it, it holds no lock descriptor and stops when the main script is gone", () => {
  assert.match(script, /\[\[ -n "\$wd_pid" \]\] && kill "\$wd_pid"/);
  assert.match(script, /watchdog "\$root" <\/dev\/null >\/dev\/null 2>&1 9>&- 3>&- &/);
  assert.match(script, /kill -0 "\$MAIN_PID" 2>\/dev\/null \|\| exit 0/);
  const killAt = script.indexOf('[[ -n "$wd_pid" ]] && kill');
  const nextDrop = script.indexOf("drop_drill_db || true", killAt);
  assert.ok(killAt > 0 && nextDrop > killAt && nextDrop - killAt < 600, "cleanup stops the watchdog right before it drops anything itself");
  assert.match(script, /dk\(\) \{ sudo -n docker "\$@" 2>\/dev\/null <\/dev\/null 3>&-; \}/, "no child reads the script's stdin");
});

test("check mode (the default): every precondition runs, nothing is created, result PRECHECK-PASS", () => {
  for (const o of [{ DRILL_MODE_ARG: "check" }, { DRILL_MODE_ARG: null }]) {
    const r = drill(o);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^run mode: check$/m);
    assert.match(r.stdout, /^result: PRECHECK-PASS$/m);
    assert.match(r.stdout, /^free memory mb: /m, "the preconditions were evaluated");
    assert.equal(writes(r).length, 0, "no CREATE/ALTER/DROP in check mode");
    assert.ok(!r.record.some((l) => l.includes("restore-stream")), "no restore stream");
    assert.equal(r.exists, "0");
    assertPublicShape(r);
  }
});

test("check mode still stops on a failed precondition (NOT RUN, exit 10), full mode is the only one that restores", () => {
  const r = drill({ DRILL_MODE_ARG: "check", FX_MEM: "399" });
  assert.equal(r.status, 10, r.stdout + r.stderr);
  assert.match(r.stdout, /^not run reason: memory$/m);
  const f = drill({ DRILL_MODE_ARG: "full" });
  assert.match(f.stdout, /^result: PASS$/m);
  assert.ok(writes(f).length > 0);
});

test("an unknown mode is NOT RUN before anything else happens", () => {
  for (const bad of ["fulll", "FULL", "check;rm", "full check"]) { // (an empty argument is the default, check; the workflow never sends one)
    const r = drill({ DRILL_MODE_ARG: bad });
    assert.equal(r.status, 10, bad + " " + r.stdout + r.stderr);
    assert.match(r.stdout, /^not run reason: mode$/m);
    assert.equal(r.record.length, 0, "no docker or psql call");
  }
});

test("the workflow accepts only the result that belongs to the mode (full: PASS, check: PRECHECK-PASS)", () => {
  assert.match(workflow, /DRILL_MODE" == full \|\| "\$DRILL_MODE" == rehearse \]\]; then\s+grep -Eqx 'result: PASS'/);
  assert.match(workflow, /else\s+grep -Eqx 'result: PRECHECK-PASS'/);
  assert.doesNotMatch(workflow, /PASS\|PRECHECK-PASS/);
});

test("check mode also proves the container has the tools a full run needs", () => {
  assert.match(script, /for t in timeout gzip gunzip grep psql; do command -v "\$t"/, "one lookup per tool (busybox ash may check only the first of several names)");
  assert.ok(script.indexOf("container-tools") < script.indexOf('if [[ "$MODE" == check ]]'), "checked before check mode stops");
});

// The PG16 drill is a separate local program. It must never accept a target
// or reuse a caller's database configuration, even if the shell has one set.
const localDrill = join(ROOT, "scripts/restore-pg16.mjs");

test("local PG16 drill refuses a target argument and invalid or unbounded row counts", () => {
  for (const arg of ["postgresql://localhost/test", "1", "0", "3.5", "2e3", "10001", "-2"]) {
    const r = spawnSync(process.execPath, [localDrill, arg], { encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /expected 2 to 10000 synthetic rows/);
  }
});

test("local PG16 drill refuses the wrong major before initdb and strips inherited connection settings", () => {
  const bin = mkdtempSync(join(tmpdir(), "drill-bin-"));
  try {
    const fake = join(bin, "postgres");
    writeFileSync(fake, `#!/bin/sh
[ "$1" = --version ] || exit 2
[ -z "$DATABASE_URL$PGHOSTADDR$PGSERVICE$PGOPTIONS$PGPASSWORD" ] || exit 3
echo 'postgres (PostgreSQL) 18.6'
`, { mode: 0o755 });
    const r = spawnSync(process.execPath, [localDrill, "2"], {
      env: { PATH: process.env.PATH, PG16_BIN: bin, DATABASE_URL: "unused", PGHOSTADDR: "unused",
        PGSERVICE: "unused", PGOPTIONS: "unused", PGPASSWORD: "unused" },
      encoding: "utf8",
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /expected PostgreSQL 16.*18\.6/);
    assert.doesNotMatch(r.stderr, /unused/);
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
