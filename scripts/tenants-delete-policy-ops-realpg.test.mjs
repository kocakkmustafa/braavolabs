// BRA-359 alone (EKP-01): .github/workflows/ops-tenants-delete-policy.yml + scripts/tenants-delete-policy-remote.sh.
//  1. Workflow contract (static): dispatch only, approved_sha, modes check|apply|rollback, main only, production environment,
//     pinned actions, only the four SSH secrets, one SSH stdin stream, the exact migration and rollback files as payload.
//  2. The public-log filter keeps every line the script prints and drops hostile lines.
//  3. The remote script on a REAL throw-away PostgreSQL (docker/sudo faked, psql real): check -> apply -> check -> rollback,
//     refusals before any write, the ledger guard on rollback, a payload with a data statement refused.
// Skipped without PostgreSQL server binaries or as root; REQUIRE_REAL_PG=1 (CI) turns a skip into a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const WORKFLOW = read(".github/workflows/ops-tenants-delete-policy.yml");
const SCRIPT = read("scripts/tenants-delete-policy-remote.sh");
const MIGRATION = read("packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql");
const ROLLBACK = read("scripts/tenants-delete-policy-rollback.sql");
const BASE = read("packages/db/prisma/migrations/20260616000000_tenant_rls/migration.sql");
const FUNCTION_SQL = BASE.match(/CREATE OR REPLACE FUNCTION current_tenant_id\(\)[\s\S]*?\$\$;/)?.[0];
const FILTER = WORKFLOW.match(/grep -E '(\^\([^']*\$)' "\$raw_out"/)?.[1];

test("workflow: dispatch only, approved_sha, modes, main only, production, shared DB-change concurrency group", () => {
  assert.match(WORKFLOW, /^on:\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(WORKFLOW, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run|release):/m);
  assert.match(WORKFLOW, /approved_sha:\n\s+description:[^\n]*\n\s+required: true\n\s+type: string/);
  assert.match(WORKFLOW, /default: check\n\s+type: choice\n\s+options:\n\s+- check\n\s+- apply\n\s+- rollback\n/);
  assert.match(WORKFLOW, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(WORKFLOW, /environment: production/);
  assert.match(WORKFLOW, /permissions:\n  contents: read\n/);
  assert.match(WORKFLOW, /concurrency:\n  group: ops-production-db-change\n  cancel-in-progress: false/);
  assert.match(WORKFLOW, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  assert.match(WORKFLOW, /\[\[ "\$\(git rev-parse HEAD\)" == "\$APPROVED_SHA" \]\]/);
  const runBody = WORKFLOW.split("        run: |\n")[1];
  assert.ok(runBody && !/\$\{\{/.test(runBody), "no ${{ }} expression inside the run script");
});

test("workflow: pinned actions, four SSH secrets, one ssh call, the exact payload files, no other write path", () => {
  for (const u of [...WORKFLOW.matchAll(/^\s+uses: (\S+)/gm)].map((m) => m[1])) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  const secrets = [...new Set([...WORKFLOW.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(secrets, ["LIGHTSAIL_HOST", "LIGHTSAIL_KNOWN_HOSTS", "LIGHTSAIL_SSH_KEY", "LIGHTSAIL_USER"]);
  assert.match(WORKFLOW, /\n\s+set \+x\n/);
  assert.equal([...WORKFLOW.matchAll(/^\s+ssh "\$\{ssh_args\[@\]\}"/gm)].length, 1);
  assert.match(WORKFLOW, /bash -s -- '"\$POLICY_MODE" < "\$payload_file" > "\$raw_out" 2>\/dev\/null/);
  assert.match(WORKFLOW, /migration_sql=packages\/db\/prisma\/migrations\/20261212100000_tenants_delete_policy\/migration\.sql\n/);
  assert.match(WORKFLOW, /rollback_sql=scripts\/tenants-delete-policy-rollback\.sql\n/);
  assert.match(WORKFLOW, /remote_sh=scripts\/tenants-delete-policy-remote\.sh\n/);
  assert.doesNotMatch(WORKFLOW, /docker (compose|restart|run|rm|stop)|systemctl|scp |rsync|git push|gh (api|pr|workflow)/);
  assert.match(WORKFLOW, /chmod 0600 "\$identity_file" "\$known_hosts_file"/);
});

test("rollback file undoes exactly the migration: the four policies and the RLS flag, nothing else", () => {
  const created = [...MIGRATION.matchAll(/CREATE POLICY (\w+) ON tenants/g)].map((m) => m[1]).sort();
  const dropped = [...ROLLBACK.matchAll(/DROP POLICY IF EXISTS (\w+) ON tenants;/g)].map((m) => m[1]).sort();
  assert.deepEqual(dropped, created);
  assert.match(ROLLBACK, /\nALTER TABLE tenants DISABLE ROW LEVEL SECURITY;\n/);
  const code = ROLLBACK.split("\n").filter((l) => l.trim() && !l.trim().startsWith("--"));
  assert.equal(code.length, 1 + created.length + 1, "SET LOCAL, the drops, the DISABLE: no other statement");
  assert.doesNotMatch(MIGRATION.replace(/^\s*--.*$/gm, ""), /FORCE/i, "the migration does not FORCE (by design)");
});

test("filter: every key the script can emit passes; hostile lines do not", () => {
  assert.ok(FILTER);
  const re = new RegExp(FILTER);
  for (const bad of ["result=PASS extra", "fail_reason=password=abc", "before_tenants_rls_enabled=yes", "postgresql://x:y@h/db",
    "before_state=unknown", "run_mode=drop", "migration_applied=1;DROP"]) assert.doesNotMatch(bad, re, bad);
});

// ---- real PostgreSQL -------------------------------------------------------------------------------------------------
const which = (name) => spawnSync("/bin/sh", ["-c", "command -v " + name], { encoding: "utf8" }).stdout.trim();
function findPgBin() {
  const need = ["initdb", "pg_ctl", "psql"];
  const dirs = [];
  const onPath = which("initdb");
  if (onPath) dirs.push(dirname(onPath));
  for (const base of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(base)) continue;
    for (const d of readdirSync(base).sort().reverse()) if (/^postgresql(@?\d+)?$/.test(d) || /^\d+$/.test(d)) dirs.push(join(base, d, "bin"));
  }
  return dirs.find((d) => need.every((n) => existsSync(join(d, n)))) ?? null;
}
const PGBIN = findPgBin();
const skipReason = process.getuid?.() === 0 ? "running as root (initdb refuses)" : !PGBIN ? "no PostgreSQL server binaries found" : "";
const SKIP = skipReason ? { skip: skipReason } : {};
if (skipReason) console.log("# tenants-delete-policy ops real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1)", () => assert.fail("cannot run: " + skipReason));
}

let tmp, pgdata, port, binDir;
const pg = (bin) => join(PGBIN, bin);
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "aicos", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 100) + " " + r.stderr);
  return r.stdout.trim();
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-tenants-ops-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "aicos", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  sql("CREATE DATABASE aicos_prod", "postgres");
  sql(FUNCTION_SQL);
  sql(`CREATE TABLE tenants (id text PRIMARY KEY, name text);
       CREATE TABLE users (id text PRIMARY KEY, tenant_id text REFERENCES tenants(id) ON DELETE CASCADE);
       ALTER TABLE users ENABLE ROW LEVEL SECURITY;
       CREATE POLICY tenant_rls ON users USING (current_tenant_id() IS NULL OR tenant_id = current_tenant_id());
       CREATE TABLE _prisma_migrations (migration_name text, finished_at timestamptz, rolled_back_at timestamptz);
       INSERT INTO tenants SELECT 't' || g, 'n' || g FROM generate_series(1, 4) g;
       INSERT INTO users SELECT 'u' || g, 't' || (1 + g % 4) FROM generate_series(1, 12) g;`);
  binDir = join(tmp, "bin");
  mkdirSync(binDir);
  writeFileSync(join(binDir, "sudo"), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n');
  writeFileSync(join(binDir, "docker"), `#!/bin/bash
case "$1" in
  info) exit 0 ;;
  inspect) echo true; exit 0 ;;
  exec)
    shift; opts=""
    while [ "$1" != "aicos-postgres" ]; do
      if [ "$1" = "-e" ]; then shift; case "$1" in PGOPTIONS=*) opts="\${1#PGOPTIONS=}" ;; esac; fi
      shift
    done
    shift; shift
    PGOPTIONS="$opts" PGDATABASE= exec "$FAKE_PGBIN/psql" -h 127.0.0.1 -p "$FAKE_PGPORT" "$@" ;;
esac
exit 98
`);
  chmodSync(join(binDir, "sudo"), 0o755);
  chmodSync(join(binDir, "docker"), 0o755);
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true });
});

const b64 = (s) => Buffer.from(s).toString("base64");
function run(mode, { migration = MIGRATION, rollback = ROLLBACK } = {}) {
  const r = spawnSync("bash", ["-s", "--", mode], {
    input: `MIGRATION_SQL_B64=${b64(migration)}\nROLLBACK_SQL_B64=${b64(rollback)}\n` + SCRIPT, encoding: "utf8", timeout: 60_000,
    env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp, FAKE_PGBIN: PGBIN, FAKE_PGPORT: String(port) },
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  const kept = spawnSync("grep", ["-E", FILTER], { input: r.stdout, encoding: "utf8" }).stdout;
  assert.equal(kept, r.stdout, "every printed line passes the public filter");
  assert.equal(r.stderr, "");
  return { ...r, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
}
const tenantsState = () => sql("SELECT relrowsecurity || '/' || relforcerowsecurity || '/' || (SELECT count(*) FROM pg_policies WHERE tablename = 'tenants') FROM pg_class WHERE oid = 'tenants'::regclass");
const dataDigest = () => sql("SELECT md5(string_agg(id || coalesce(tenant_id, ''), ',' ORDER BY id)) FROM (SELECT id, null AS tenant_id FROM tenants UNION ALL SELECT id, tenant_id FROM users) s");

test("real PG: check, apply, check, rollback round trip with readbacks; no row changes", SKIP, () => {
  const data = dataDigest();
  let r = run("check");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_state"), "before");
  assert.equal(tenantsState(), "false/false/0");

  r = run("apply");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("after_state"), "applied");
  assert.equal(r.get("after_tenants_delete_policy_ok"), "true");
  assert.equal(r.get("rls_enabled_delta_ok"), "true");
  assert.equal(tenantsState(), "true/false/4");

  // the policy behaves: a restricted role bound to t1 cannot delete t2, unbound deletes nothing (rolled back)
  sql("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'probe_app') THEN CREATE ROLE probe_app NOSUPERUSER NOBYPASSRLS; END IF; END $$; GRANT SELECT, DELETE ON tenants, users TO probe_app");
  assert.equal(sql("BEGIN; SET LOCAL ROLE probe_app; WITH d AS (DELETE FROM tenants RETURNING 1) SELECT count(*) FROM d; ROLLBACK;"), "0");
  assert.equal(sql("BEGIN; SET LOCAL ROLE probe_app; SELECT set_config('app.tenant_id', 't1', true) IS NULL; WITH d AS (DELETE FROM tenants WHERE id = 't2' RETURNING 1) SELECT count(*) FROM d; ROLLBACK;").split("\n").pop(), "0");

  r = run("check");
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_state"), "applied");

  r = run("apply");
  assert.equal(r.status, 10);
  assert.equal(r.get("not_run_reason"), "state-not-before");

  r = run("rollback");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("after_state"), "before");
  assert.equal(tenantsState(), "false/false/0");
  assert.equal(dataDigest(), data, "no row read-changed");

  r = run("rollback");
  assert.equal(r.status, 10);
  assert.equal(r.get("not_run_reason"), "state-not-applied");
});

test("real PG: rollback is refused once the ledger records the migration", SKIP, () => {
  assert.equal(run("apply").get("result"), "PASS");
  sql("INSERT INTO _prisma_migrations VALUES ('20261212100000_tenants_delete_policy', now(), NULL)");
  const r = run("rollback");
  assert.equal(r.status, 10);
  assert.equal(r.get("not_run_reason"), "ledger-records-migration");
  assert.equal(tenantsState(), "true/false/4");
  sql("DELETE FROM _prisma_migrations");
  assert.equal(run("rollback").get("result"), "PASS");
});

test("real PG: a payload carrying a data or role statement is refused before anything runs", SKIP, () => {
  for (const extra of ["DELETE FROM tenants;", "TRUNCATE users;", "ALTER TABLE tenants FORCE ROW LEVEL SECURITY;", "GRANT ALL ON tenants TO PUBLIC;"]) {
    const r = run("apply", { migration: MIGRATION + "\n" + extra + "\n" });
    assert.equal(r.status, 10, extra);
    assert.equal(r.get("not_run_reason"), "payload-sql-not-clean");
    assert.equal(tenantsState(), "false/false/0");
  }
});

test("real PG: a failing migration leaves the state unchanged (one transaction)", SKIP, () => {
  const r = run("apply", { migration: MIGRATION + "\nSELECT 1/0;\n" });
  assert.equal(r.status, 20);
  assert.equal(r.get("migration_applied"), "false");
  assert.equal(tenantsState(), "false/false/0");
});
