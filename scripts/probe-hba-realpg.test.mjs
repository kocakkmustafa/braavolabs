// BRA-289: the `app_role_hba_rule` line of the rls-readout mode of .github/workflows/ops-readonly-probe.yml, run against a REAL PostgreSQL.
// The select is taken verbatim from the workflow and run in a read-only transaction on a throw-away cluster (initdb on a free port,
// 127.0.0.1 only, test-created temp directory) whose pg_hba.conf the test rewrites. Then the runner-side filter (also verbatim) turns the raw
// output into the public line. Shown: yes / no / unknown for rule sets, and a role that may not read the view gets "unknown", never "no".
// Skipped, with the reason printed, when no PostgreSQL binaries exist or when run as root. CI sets REQUIRE_REAL_PG=1: there a skip is a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");
const SELECT = workflow.split("\n").map((l) => l.trim()).find((l) => l.startsWith("select 'app_role_hba_rule='"));
const FILTER = workflow.match(/( {12}labels="[\s\S]*?)\n {12}cat "\$probe_out"/)?.[1];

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
if (skipReason) console.log("# probe-hba real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres probe-hba tests cannot run: " + skipReason);
  });
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port;
const pg = (bin) => join(PGBIN, bin);
const tryPort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
function psql(user, input, db = "postgres") {
  return spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", user, "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db], { input, encoding: "utf8" });
}
const setHba = (rules) => {
  writeFileSync(join(pgdata, "pg_hba.conf"), rules.join("\n") + "\n");
  const r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "reload"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  for (let i = 0; i < 50; i++) { // reload is asynchronous: wait until the view shows the new file
    const v = psql("postgres", "select count(*) from pg_hba_file_rules;");
    if (v.status === 0 && Number(v.stdout.trim()) === rules.length) return;
    spawnSync("/bin/sleep", ["0.1"]);
  }
};
/** Raw psql output of the shipped select (read-only transaction, as the workflow does), then the shipped filter; returns the public line. */
function probe(user, db = "postgres", select = SELECT) {
  const raw = psql(user, `begin read only;\n${select}\ncommit;\n`, db).stdout;
  const dir = mkdtempSync(join(tmpdir(), "hba-filter-"));
  try {
    mkdirSync(join(dir, "packages/db/prisma/migrations"), { recursive: true }); // the filter lists repo migration directories
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${FILTER}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return { raw: raw.trim(), line: r.stdout.split("\n").find((l) => l.startsWith("app_role_hba_rule=")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const ME = ["host all postgres 127.0.0.1/32 trust", "host all lowpriv 127.0.0.1/32 trust"];

before(async () => {
  if (skipReason) return;
  assert.ok(SELECT && FILTER, "workflow carries the select and the filter");
  tmp = mkdtempSync(join(tmpdir(), "braavo-hba-realpg-"));
  pgdata = join(tmp, "pgdata");
  port = await tryPort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  assert.equal(psql("postgres", "create role lowpriv login;").status, 0);
  assert.equal(psql("postgres", "create database aicos_app;").status, 0);
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

test("superuser: a rule for all users and all databases covers the app role => yes", T, () => {
  setHba(["host all all 127.0.0.1/32 trust"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=yes");
});
test("superuser: a rule naming the app role (and the probe role) => yes", T, () => {
  setHba([...ME, "host all aicos_app 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=yes");
});
test("superuser: rules only for other roles => no", T, () => {
  setHba([...ME, "host all aicos_other 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=no");
});
test("superuser: a replication-only rule for the app role does not count => no", T, () => {
  setHba([...ME, "host replication aicos_app 10.0.0.0/8 scram-sha-256", "host replication all 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=no");
});
test("superuser: a rule for the app role on another database does not count => no", T, () => {
  setHba([...ME, "host otherdb aicos_app 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=no");
});
test("superuser: a reject rule does not count => no", T, () => {
  setHba([...ME, "host all aicos_app 10.0.0.0/8 reject"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=no");
});
test("superuser: a local (socket) rule does not cover a network app role => no", T, () => {
  setHba([...ME, "local all aicos_app trust"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=no");
});
test("superuser: group (+role) or @file entries cannot be resolved here => unknown, not no", T, () => {
  setHba([...ME, "host all +app_group 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=unknown");
  setHba([...ME, "host @dbs.txt all 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=unknown");
});
test("restricted role (no right to read the view): nothing is printed raw and the public line is unknown, never no", T, () => {
  setHba([...ME, "host all aicos_other 10.0.0.0/8 scram-sha-256"]);
  const r = probe("lowpriv");
  assert.equal(r.raw, "");
  assert.equal(r.line, "app_role_hba_rule=unknown");
});
test("public line never carries address, mask, method, file or rule text", T, () => {
  setHba([...ME, "host all aicos_app 10.9.8.7/32 scram-sha-256"]);
  const r = probe("postgres");
  assert.equal(r.raw, "app_role_hba_rule=yes");
  assert.match(r.line, /^app_role_hba_rule=(yes|no|unknown)$/);
});
test("superuser: a rule named for the current database => yes (the database scope counts)", T, () => {
  setHba([...ME, "host postgres aicos_app 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=yes");
});
test("superuser: sameuser cannot match another database => unknown (never a silent no); on a database named like the app role => yes", T, () => {
  setHba([...ME, "host sameuser aicos_app 10.0.0.0/8 scram-sha-256", "host all postgres 127.0.0.1/32 trust"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=unknown");
  assert.equal(probe("postgres", "aicos_app").line, "app_role_hba_rule=yes");
  setHba([...ME, "host samegroup aicos_app 10.0.0.0/8 scram-sha-256"]);
  assert.equal(probe("postgres").line, "app_role_hba_rule=unknown");
});
test("superuser: an empty view (no row at all) => unknown, never no", T, () => {
  setHba(ME);
  const empty = SELECT.replace("from pg_hba_file_rules;", "from (select * from pg_hba_file_rules where false) as empty_view;");
  assert.notEqual(empty, SELECT);
  assert.equal(probe("postgres", "postgres", empty).line, "app_role_hba_rule=unknown");
});
