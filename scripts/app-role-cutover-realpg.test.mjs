// BRA-174 step 2 (EKP-01): .github/workflows/ops-app-role-cutover.yml + scripts/app-role-cutover-remote.sh.
//  1. Workflow contract (static) and the public-log filter.
//  2. The remote script against a REAL throw-away PostgreSQL. Host plumbing is faked under a temp root
//     (CUTOVER_HERMETIC_ROOT): sudo, docker and flock are shims; `docker compose up ... api` (re)starts a fake "API" that
//     holds one TCP connection to PostgreSQL with the user and password it reads from RUNTIME_DATABASE_URL in the .env
//     (else the owner). aicos_app must authenticate with scram-sha-256 over TCP, so the API only connects if the
//     password the script generated really is the role's password. The server logs every statement (log_statement=all)
//     and the test proves the password reaches neither stdout nor the server log.
// Skipped without PostgreSQL server binaries or as root; REQUIRE_REAL_PG=1 (CI) turns a skip into a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync,mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const WORKFLOW = read(".github/workflows/ops-app-role-cutover.yml");
const SCRIPT = read("scripts/app-role-cutover-remote.sh");
const SETUP_SQL = read("packages/db/scripts/app-role-setup.sql");
const VERIFY_SQL = read("packages/db/scripts/app-role-verify.sql");
const EXPECTED = read("packages/db/scripts/app-role-verify.expected-nologin.txt");
const MIGRATION = read("packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql");
const ROLLBACK = read("scripts/tenants-delete-policy-rollback.sql");
const FUNCTION_SQL = read("packages/db/prisma/migrations/20260616000000_tenant_rls/migration.sql").match(/CREATE OR REPLACE FUNCTION current_tenant_id\(\)[\s\S]*?\$\$;/)?.[0];
const FILTER = WORKFLOW.match(/grep -E '(\^\([^']*\$)' "\$raw_out"/)?.[1];
const RELEASE = "a".repeat(40);

test("workflow: dispatch only, approved_sha, modes check|apply|rollback, main only, production, shared concurrency", () => {
  assert.match(WORKFLOW, /^on:\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(WORKFLOW, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run|release):/m);
  assert.match(WORKFLOW, /approved_sha:\n\s+description:[^\n]*\n\s+required: true\n\s+type: string/);
  assert.match(WORKFLOW, /default: check\n\s+type: choice\n\s+options:\n\s+- check\n\s+- apply\n\s+- rollback\n/);
  assert.match(WORKFLOW, /max_dump_age_hours:\n\s+description:[^\n]*\n\s+required: true\n\s+default: '12'\n\s+type: choice\n\s+options:\n\s+- '12'\n\s+- '24'\n\s+- '48'\n/);
  assert.match(WORKFLOW, /\[\[ "\$MAX_DUMP_AGE_HOURS" =~ \^\(12\|24\|48\)\$ \]\]/);
  assert.match(WORKFLOW, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(WORKFLOW, /environment: production/);
  assert.match(WORKFLOW, /permissions:\n  contents: read\n/);
  assert.match(WORKFLOW, /concurrency:\n  group: ops-production-db-change\n  cancel-in-progress: false/);
  assert.match(WORKFLOW, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  const runBody = WORKFLOW.split("        run: |\n")[1];
  assert.ok(runBody && !/\$\{\{/.test(runBody));
  for (const u of [...WORKFLOW.matchAll(/^\s+uses: (\S+)/gm)].map((m) => m[1])) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
  const secrets = [...new Set([...WORKFLOW.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(secrets, ["LIGHTSAIL_HOST", "LIGHTSAIL_KNOWN_HOSTS", "LIGHTSAIL_SSH_KEY", "LIGHTSAIL_USER"]);
  assert.equal([...WORKFLOW.matchAll(/^\s+ssh "\$\{ssh_args\[@\]\}"/gm)].length, 1);
  assert.doesNotMatch(WORKFLOW, /CUTOVER_HERMETIC_ROOT|CUTOVER_TEST_ROOT_UID/, "the workflow never sets the test root or its fake root uid");
  assert.doesNotMatch(WORKFLOW, /PASSWORD|RUNTIME_DATABASE_URL=/, "no secret value is built on the runner");
});

test("script: the password is generated on the host and only ever written to the role and the .env", () => {
  assert.match(SCRIPT, /PW="\$\(od -An -N24 -tx1 \/dev\/urandom/);
  const uses = SCRIPT.split("\n").filter((l) => /\$PW|\$\{PW\}/.test(l));
  assert.ok(uses.every((l) => /PW=""|ALTER ROLE aicos_app WITH LOGIN PASSWORD '\$PW'|aicos_app:%s@postgres[^\n]*"\$PW"|\[\[ "\$PW" =~/.test(l)), uses.join("\n"));
  assert.doesNotMatch(SCRIPT, /emit [a-z_]+ "\$PW"|echo[^\n]*\$PW/);
  assert.match(SCRIPT, /SET log_statement = 'none'; SET log_min_error_statement = 'panic';/);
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
if (skipReason) console.log("# app-role-cutover real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1)", () => assert.fail("cannot run: " + skipReason));
}

let tmp, pgdata, port, binDir, root, sock, envFile;
const pg = (bin) => join(PGBIN, bin);
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), ["-h", sock, "-p", String(port), "-U", "aicos", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 100) + " " + r.stderr);
  return r.stdout.trim();
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
const sh = (file, body) => { writeFileSync(join(binDir, file), body); chmodSync(join(binDir, file), 0o755); };
const ENV_BASE = "POSTGRES_PASSWORD=owner-secret\nOTHER_SETTING=keep-me\n";
const apiUser = () => sql("SELECT coalesce(string_agg(DISTINCT usename, ','), '') FROM pg_stat_activity WHERE client_addr IS NOT NULL AND application_name = 'fake-api'");

before(async () => {
  if (skipReason) return;
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "braavo-cutover-"))); // real path: the script refuses symlinked compose paths
  pgdata = join(tmp, "pgdata"); sock = join(tmp, "s"); mkdirSync(sock);
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "aicos", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  // aicos_app must prove its password over TCP; everything else trusts (local test cluster).
  writeFileSync(join(pgdata, "pg_hba.conf"), "local all all trust\nhost all aicos_app 127.0.0.1/32 scram-sha-256\nhost all all 127.0.0.1/32 trust\n");
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=${sock} -c log_statement=all`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  sql("CREATE DATABASE aicos_prod", "postgres");
  sql(FUNCTION_SQL);
  sql(`CREATE TABLE tenants (id text PRIMARY KEY, name text);
       CREATE TABLE users (id text PRIMARY KEY, tenant_id text REFERENCES tenants(id));
       CREATE TABLE runs (id text PRIMARY KEY, tenant_id text);
       CREATE TABLE approvals (id text PRIMARY KEY, run_id text);
       CREATE TABLE notes (id serial PRIMARY KEY, body text);
       CREATE TABLE _prisma_migrations (migration_name text, finished_at timestamptz, rolled_back_at timestamptz);
       INSERT INTO tenants VALUES ('t1', 'a'), ('t2', 'b');`);
  r = spawnSync(pg("psql"), ["-h", sock, "-p", String(port), "-U", "aicos", "-X", "-q", "-v", "ON_ERROR_STOP=1", "-d", "aicos_prod", "-1", "-f", "-"], { input: SETUP_SQL, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);

  root = join(tmp, "root");
  for (const d of ["app", `releases/${RELEASE}/input/ENV`]) mkdirSync(join(root, d), { recursive: true });
  envFile = join(root, "app/.env");
  writeFileSync(envFile, ENV_BASE);
  writeFileSync(join(root, "releases/previous-good.json"), `{"release":"${RELEASE}","previousRelease":"${"b".repeat(40)}"}\n`);
  writeFileSync(join(root, `releases/${RELEASE}/input/ENV/compose.prod.yaml`), "services:\n  api:\n    environment:\n      DATABASE_URL: ${RUNTIME_DATABASE_URL:-postgresql://aicos:x@postgres:5432/aicos_prod}\n");
  writeFileSync(join(root, `releases/${RELEASE}/compose.digest-override.yaml`), "services: {}\n");
  // explicit modes: the script refuses group/other-writable release files and directories, whatever the local umask
  chmodSync(join(root, `releases/${RELEASE}`), 0o755);
  for (const f of ["input/ENV/compose.prod.yaml", "compose.digest-override.yaml"]) chmodSync(join(root, `releases/${RELEASE}/${f}`), 0o644);

  binDir = join(tmp, "bin"); mkdirSync(binDir);
  // the api container's config_files label: $FAKE_ROOT/config-files when a test sets it, else the release's two files
  writeFileSync(join(root, "config-files.default"), releaseFiles());
  sh("sudo", `#!/bin/bash
[ "$1" = "-n" ] && shift
case "$1" in
  chown) exit 0 ;;
  chmod) [ "\${2#--reference=}" != "$2" ] && { chmod 600 "$4"; exit $?; }; exec "$@" ;;
  flock) [ -e "$FAKE_ROOT/lock-busy" ] && exit 1; [ "$3" = -o ] || exit 97
    [ -e "$FAKE_ROOT/change-id-on-lock" ] && { printf '%064x\\n' 7 > "$FAKE_ROOT/api.id"; rm -f "$FAKE_ROOT/change-id-on-lock"; }
    # like the real sudo: it stays alive on a TERM sent to it and ends only when its command (flock) ends; the holder
    # pids are recorded so the tests can prove the whole tree is gone when the run ends (BRA-174 apply 50859595957)
    shift 4; trap ':' TERM; "$@" & child=$!
    printf '%s\\n%s\\n' "$$" "$child" >> "$FAKE_ROOT/holder.pids"
    while kill -0 "$child" 2>/dev/null; do wait "$child"; done; exit 0 ;;
  timeout) shift 4; exec "$@" ;;
esac
exec "$@"
`);
  sh("docker", `#!/bin/bash
config_hash() { { printf '%s\\n' "$2"; cat "$1"; } | cksum | awk '{ printf "%064x\\n", $1 }'; }  # $1 env file, $2 file list
start_api() {  # (re)start the fake API: one TCP connection as the user in RUNTIME_DATABASE_URL (with its password), else owner
  # -9: an api started from the script's signal handler inherits its ignored TERM (bash cannot undo an inherited ignore)
  [ -f "$FAKE_ROOT/api.pid" ] && kill -9 "$(cat "$FAKE_ROOT/api.pid")" 2>/dev/null; sleep 0.5
  url="$(grep -E '^RUNTIME_DATABASE_URL=' "$1" | tail -n 1 | cut -d= -f2-)"
  if [ -n "$url" ]; then user=aicos_app; pass="$(printf '%s' "$url" | sed -E 's#^postgresql://aicos_app:([0-9a-f]+)@.*#\\1#')"; else user=aicos; pass=; fi
  # an IDLE pooled connection, like Prisma's: psql waits on a fifo kept open by sleep; killing psql closes the socket
  fifo="$FAKE_ROOT/api.fifo.$$"; mkfifo "$fifo"
  sleep 900 > "$fifo" 2>/dev/null </dev/null &
  echo $! >> "$FAKE_ROOT/sleep.pids"
  PGPASSWORD="$pass" PGAPPNAME=fake-api nohup "$FAKE_PGBIN/psql" -h 127.0.0.1 -p "$FAKE_PGPORT" -U "$user" -d aicos_prod -X -q < "$fifo" >/dev/null 2>&1 &
  echo $! > "$FAKE_ROOT/api.pid"; sleep 1
  # compose identity: a fresh container id, and its config-hash label = hash of the files and env it was created with
  od -An -N32 -tx1 /dev/urandom | tr -d ' \\n' > "$FAKE_ROOT/api.id"; echo >> "$FAKE_ROOT/api.id"
  config_hash "$1" "$2" > "$FAKE_ROOT/api.hash"
  # the container env: the signing setting is lost when a test asks for it (only on the switched app-role container)
  { echo NODE_ENV=production; [ -e "$FAKE_ROOT/drop-signing" ] && [ "$user" = aicos_app ] || echo SIGNING_SETTING=kept
    echo "DATABASE_URL=postgresql://$user@postgres/aicos_prod"; } > "$FAKE_ROOT/api.env"
}
case "$1" in
  info) exit 0 ;;
  logs) cat "$FAKE_ROOT/api.log" 2>/dev/null; exit 0 ;;
  inspect)
    f="$3"
    case "$f" in
      *State.Running*) echo true ;;
      *.Id*) cat "$FAKE_ROOT/api.id" ;;
      *config-hash*) cat "$FAKE_ROOT/api.hash" ;;
      *State.Health.Status*) if [ -e "$FAKE_ROOT/unhealthy" ]; then echo unhealthy; else echo healthy; fi ;;
      *compose.project.working_dir*) if [ -f "$FAKE_ROOT/working-dir" ]; then cat "$FAKE_ROOT/working-dir"; else echo "$FAKE_ROOT/releases/${RELEASE}/input/ENV"; fi ;;
      *compose.project.environment_file*) echo "$FAKE_ROOT/app/.env" ;;
      *Config.Env*) cat "$FAKE_ROOT/api.env" ;;
      *compose.project.config_files*) if [ -f "$FAKE_ROOT/config-files" ]; then cat "$FAKE_ROOT/config-files"; else cat "$FAKE_ROOT/config-files.default"; fi ;;
      *compose.project*) echo env ;;
      *compose.service*) echo api ;;
      *Networks*) echo "127.0.0.1 " ;;
    esac; exit 0 ;;
  compose)
    all=" $* "; envf=""; files=""; while [ $# -gt 0 ]; do [ "$1" = "--env-file" ] && envf="$2"; [ "$1" = "-f" ] && files="$files\${files:+,}$2"; shift; done
    case "$all" in *" config --hash api "*) echo "api $(config_hash "$envf" "$files")"; exit 0 ;; esac
    printf '%s\\n' "$files" >> "$FAKE_ROOT/compose-calls"
    start_api "$envf" "$files"; exit 0 ;;
  exec)
    shift; opts=""
    while [ "$1" != "aicos-postgres" ] && [ "$1" != "aicos-backup" ]; do
      if [ "$1" = "-e" ]; then shift; case "$1" in PGOPTIONS=*) opts="\${1#PGOPTIONS=}" ;; esac; fi
      shift
    done
    if [ "$1" = "aicos-backup" ]; then
      shift
      if [ "$1" = stat ]; then cat "$FAKE_ROOT/dump-mtime" 2>/dev/null || date -u +%s; else echo /backups/aicos_prod_20261221-010000.sql.gz; fi
      exit 0
    fi
    shift; shift
    PGOPTIONS="$opts" PGDATABASE= exec "$FAKE_PGBIN/psql" -h "$FAKE_SOCK" -p "$FAKE_PGPORT" "$@" ;;
esac
exit 98
`);
  // the API starts on the owner connection, as in production today
  startApi();
});
after(() => {
  if (skipReason || !tmp) return;
  try { spawnSync("kill", [readFileSync(join(root, "api.pid"), "utf8").trim()]); } catch { /* none */ }
  try { for (const p of readFileSync(join(root, "sleep.pids"), "utf8").split("\n").filter(Boolean)) spawnSync("kill", [p]); } catch { /* none */ }
  for (const p of holderPids()) spawnSync("kill", ["-9", p]);
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true });
});

function fakeEnv() {
  return { PATH: `${binDir}:/usr/bin:/bin`, HOME: tmp, FAKE_PGBIN: PGBIN, FAKE_PGPORT: String(port), FAKE_SOCK: sock, FAKE_ROOT: root, CUTOVER_HERMETIC_ROOT: root };
}
const releaseFiles = () => `${root}/releases/${RELEASE}/input/ENV/compose.prod.yaml,${root}/releases/${RELEASE}/compose.digest-override.yaml`;
// (re)creates the fake api through the docker shim, as compose would, from these files (its labels follow them)
const startApi = (files = releaseFiles()) => spawnSync(join(binDir, "docker"), ["compose", "--env-file", envFile, ...files.split(",").flatMap((f) => ["-f", f]), "up"], { env: fakeEnv(), encoding: "utf8" });
const composeCalls = () => (existsSync(join(root, "compose-calls")) ? readFileSync(join(root, "compose-calls"), "utf8").split("\n").filter(Boolean) : []);
const b64 = (s) => Buffer.from(s).toString("base64");
// deploy-lock holder processes (the sudo shim and its command) started so far, and whether one is still running
const holderPids = () => (root && existsSync(join(root, "holder.pids")) ? readFileSync(join(root, "holder.pids"), "utf8").split("\n").filter((p) => /^\d+$/.test(p)) : []);
const alive = (pid) => { const st = spawnSync("ps", ["-o", "stat=", "-p", pid], { encoding: "utf8" }).stdout.trim(); return st !== "" && !st.startsWith("Z"); };
function run(mode, extraEnv = {}, maxDumpAgeH) {
  const r = spawnSync("bash", ["-s", "--", mode, ...(maxDumpAgeH === undefined ? [] : [maxDumpAgeH])], {
    input: `VERIFY_SQL_B64=${b64(VERIFY_SQL)}\nEXPECTED_B64=${b64(EXPECTED)}\n` + SCRIPT, encoding: "utf8", timeout: 120_000, env: { ...fakeEnv(), ...extraEnv },
  });
  const lines = r.stdout.split("\n").filter(Boolean);
  const kept = spawnSync("grep", ["-E", FILTER], { input: r.stdout, encoding: "utf8" }).stdout;
  if (process.env.CUTOVER_DEBUG_FILE) appendFileSync(process.env.CUTOVER_DEBUG_FILE, `--- ${mode} ---\n${r.stdout}${r.stderr}`);
  assert.equal(kept, r.stdout, "every printed line passes the public filter:\n" + r.stdout);
  return { ...r, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
}
const role = () => sql("SELECT rolcanlogin || '/' || (rolpassword IS NOT NULL) FROM pg_authid WHERE rolname = 'aicos_app'", "postgres");
const envPassword = () => (readFileSync(envFile, "utf8").match(/^RUNTIME_DATABASE_URL=postgresql:\/\/aicos_app:([0-9a-f]+)@postgres:5432\/aicos_prod\?schema=public&connection_limit=20&pool_timeout=15$/m) ?? [])[1];

test("real PG: apply is refused before BRA-359 is live, nothing written", SKIP, () => {
  const r = run("apply");
  assert.equal(r.status, 10, r.stdout);
  assert.equal(r.get("before_state"), "before");
  assert.equal(r.get("not_run_reason"), "bra-359-not-live");
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
});

test("real PG: check -> apply -> check -> rollback; password never printed or logged; API really authenticates", SKIP, () => {
  sql(MIGRATION.replace("SET LOCAL lock_timeout = '5s';", ""));
  let r = run("check");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_state"), "before");
  assert.equal(r.get("before_api_conn_owner"), "1");
  assert.equal(apiUser(), "aicos");

  r = run("apply");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("after_api_conn_app"), "1");
  assert.equal(r.get("after_api_conn_owner"), "0");
  assert.equal(r.get("after_app_role_login"), "true");
  assert.equal(r.get("api_log_errors_since_switch"), "0");
  const pw = envPassword();
  assert.match(pw ?? "", /^[0-9a-f]{48}$/, "RUNTIME_DATABASE_URL written with the pool settings");
  assert.ok(readFileSync(envFile, "utf8").startsWith(ENV_BASE), "the other .env lines are kept");
  assert.equal(apiUser(), "aicos_app", "the API authenticated with the generated password (scram over TCP)");
  assert.equal(role(), "true/true");
  assert.ok(!r.stdout.includes(pw) && !r.stderr.includes(pw), "password not in the output");
  assert.ok(!readFileSync(join(tmp, "pg.log"), "utf8").includes(pw), "password not in the server log (log_statement=all)");
  const copies = readdirSync(join(root, "app")).filter((f) => f.startsWith(".env.before-bra174-"));
  assert.equal(copies.length, 1);
  assert.equal(readFileSync(join(root, "app", copies[0]), "utf8"), ENV_BASE, "the saved copy holds no new secret");

  r = run("check");
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_state"), "applied");
  assert.equal(r.get("api_log_errors_30m"), "0");

  r = run("apply");
  assert.equal(r.status, 10);
  assert.equal(r.get("not_run_reason"), "state-not-before");

  r = run("rollback");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("after_api_conn_owner"), "1");
  assert.equal(r.get("after_api_conn_app"), "0");
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(apiUser(), "aicos");
});

test("real PG: an unhealthy API after the switch is rolled back in the same run", SKIP, () => {
  writeFileSync(join(root, "unhealthy"), "");
  try {
    const r = run("apply");
    assert.equal(r.status, 20, r.stdout);
    assert.equal(r.get("apply_failed_step"), "api-not-healthy");
    assert.equal(r.get("rolled_env_restored"), "true");
    assert.equal(r.get("rolled_role_nologin"), "true");
  } finally { rmSync(join(root, "unhealthy")); }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(apiUser(), "aicos");
});

test("real PG: 42501 lines after the switch roll it back", SKIP, () => {
  writeFileSync(join(root, "api.log"), '{"level":"error","code":"42501","msg":"permission denied for table x"}\n');
  try {
    const r = run("apply");
    assert.equal(r.status, 20, r.stdout);
    assert.equal(r.get("api_log_errors_since_switch"), "1");
    assert.equal(r.get("apply_failed_step"), "api-log-errors");
    assert.equal(r.get("auto_rolled_back"), "true");
  } finally { rmSync(join(root, "api.log")); }
  assert.equal(role(), "false/false");
  assert.equal(apiUser(), "aicos");
});

test("real PG: busy deploy lock, stale dump, BRA-359 rolled back each stop before any write", SKIP, () => {
  const copiesBefore = readdirSync(join(root, "app")).filter((f) => f.startsWith(".env.before-bra174-")).length;
  writeFileSync(join(root, "lock-busy"), "");
  let r = run("apply");
  rmSync(join(root, "lock-busy"));
  assert.equal(r.get("not_run_reason"), "deploy-lock-busy");
  writeFileSync(join(root, "dump-mtime"), String(Math.floor(Date.now() / 1000) - 13 * 3600));
  r = run("apply");
  rmSync(join(root, "dump-mtime"));
  assert.equal(r.get("not_run_reason"), "dump-not-fresh");
  assert.equal(r.get("max_dump_age_hours"), "12", "default limit 12 h");
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(readdirSync(join(root, "app")).filter((f) => f.startsWith(".env.before-bra174-")).length, copiesBefore, "no new copy");
  writeFileSync(join(root, "dump-mtime"), String(Math.floor(Date.now() / 1000) - 30 * 3600));
  r = run("apply", {}, "24");
  assert.equal(r.get("not_run_reason"), "dump-not-fresh", "30 h is older than an explicit 24 h limit");
  assert.equal(r.get("max_dump_age_hours"), "24");
  for (const bad of ["0", "49", "100", "12a", "-1", "007"]) {
    r = run("apply", {}, bad);
    assert.equal(r.status, 10, bad);
    assert.equal(r.get("not_run_reason"), "bad-max-dump-age", JSON.stringify(bad));
  }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  // a 13 h old dump passes with max_dump_age_hours=24: the switch runs (and is rolled back by mode rollback)
  writeFileSync(join(root, "dump-mtime"), String(Math.floor(Date.now() / 1000) - 13 * 3600));
  r = run("apply", {}, "24");
  rmSync(join(root, "dump-mtime"));
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("newest_dump_age_hours"), "13");
  assert.equal(apiUser(), "aicos_app");
  r = run("rollback");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(apiUser(), "aicos");
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  sql(ROLLBACK.replace("SET LOCAL lock_timeout = '5s';", ""));
  r = run("apply");
  assert.equal(r.get("not_run_reason"), "bra-359-not-live");
});

test("real PG: a SEPARATE_WORKER host is refused (this tool switches the api only)", SKIP, () => {
  appendFileSync(envFile, "SEPARATE_WORKER=true\n");
  startApi();
  try {
    const r = run("check");
    assert.equal(r.status, 10);
    assert.equal(r.get("not_run_reason"), "separate-worker-unsupported");
  } finally { writeFileSync(envFile, ENV_BASE); startApi(); }
});

test("real PG: a third root-owned override (signing) is kept: api recreated with all files in order, only the count printed", SKIP, () => {
  sql(MIGRATION.replace("SET LOCAL lock_timeout = '5s';", ""));
  assert.equal(sql("SELECT count(*) FROM pg_stat_activity WHERE client_addr IS NOT NULL AND application_name = 'fake-api'"), "1", "one fake API connection before the run");
  const signing = join(root, "app/compose.signing-override.yaml");
  writeFileSync(signing, "services:\n  api:\n    environment:\n      RELEASE_SIGNING_ENABLED: \"true\"\n");
  chmodSync(signing, 0o600);
  const label = `${releaseFiles()},${signing}`;
  writeFileSync(join(root, "config-files"), label);
  startApi(label);
  try {
    let r = run("check");
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.get("api_compose_files"), "3");
    assert.ok(!r.stdout.includes(root) && !r.stdout.includes("signing"), "no path in the output");
    const callsBefore = composeCalls().length;
    r = run("apply");
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.get("result"), "PASS");
    assert.equal(r.get("api_compose_files"), "3");
    assert.equal(r.get("api_env_preserved"), "true");
    assert.equal(apiUser(), "aicos_app");
    assert.deepEqual(composeCalls().slice(callsBefore), [label], "recreated with the same three files, in order");
    r = run("rollback");
    assert.equal(r.status, 0, r.stdout);
    assert.deepEqual(composeCalls().slice(-1), [label], "rollback keeps the override too");
    assert.equal(apiUser(), "aicos");
    assert.equal(role(), "false/false");
    assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  } finally { rmSync(join(root, "config-files"), { force: true }); rmSync(signing, { force: true }); startApi(); }
  sql(ROLLBACK.replace("SET LOCAL lock_timeout = '5s';", ""));
});

test("real PG: unsafe config_files labels are refused before any write", SKIP, () => {
  const extra = join(root, "app/compose.extra.yaml");
  const cases = [
    ["wrong order", () => { writeFileSync(extra, "services: {}\n"); return `${root}/releases/${RELEASE}/compose.digest-override.yaml,${root}/releases/${RELEASE}/input/ENV/compose.prod.yaml`; }, "api-config-files-differ"],
    ["one file only", () => `${root}/releases/${RELEASE}/input/ENV/compose.prod.yaml`, "api-config-files-count"],
    ["empty entry", () => `${releaseFiles()},`, "api-config-files-unreadable"],
    ["outside the root", () => `${releaseFiles()},${tmp}/outside.yaml`, "api-config-file-path", "3"],
    ["dot-dot", () => `${releaseFiles()},${root}/app/../app/compose.extra.yaml`, "api-config-file-path", "3"],
    ["missing file", () => `${releaseFiles()},${root}/app/compose.missing.yaml`, "api-config-file-not-root-owned", "3"],
    ["world-writable", () => { writeFileSync(extra, "services: {}\n"); chmodSync(extra, 0o666); return `${releaseFiles()},${extra}`; }, "api-config-file-not-root-owned", "3"],
    ["symlink", () => { rmSync(extra, { force: true }); writeFileSync(join(root, "app/real.yaml"), "services: {}\n"); chmodSync(join(root, "app/real.yaml"), 0o600); symlinkSync(join(root, "app/real.yaml"), extra); return `${releaseFiles()},${extra}`; }, "api-config-file-not-root-owned", "3"],
    ["newline in the label", () => `${releaseFiles()}\n${root}/app/compose.extra.yaml`, "api-config-files-unreadable"],
    ["group-writable", () => { rmSync(extra, { force: true }); writeFileSync(extra, "services: {}\n"); chmodSync(extra, 0o620); return `${releaseFiles()},${extra}`; }, "api-config-file-not-root-owned", "3"],
    ["symlinked directory", () => { rmSync(extra, { force: true }); writeFileSync(extra, "services: {}\n"); chmodSync(extra, 0o600); if (!existsSync(join(root, "app2"))) symlinkSync(join(root, "app"), join(root, "app2")); return `${releaseFiles()},${root}/app2/compose.extra.yaml`; }, "api-config-file-not-real-path", "3"],
    ["nine files", () => `${releaseFiles()},${Array.from({ length: 7 }, (_, i) => `${root}/app/c${i}.yaml`).join(",")}`, "api-config-files-count"],
    ["duplicate", () => `${releaseFiles()},${root}/releases/${RELEASE}/compose.digest-override.yaml`, "api-config-file-duplicate", "3"],
    ["override sets DATABASE_URL", () => { rmSync(extra, { force: true }); writeFileSync(extra, "services:\n  api:\n    environment:\n      DATABASE_URL: postgresql://aicos:x@postgres/aicos_prod\n"); chmodSync(extra, 0o600); return `${releaseFiles()},${extra}`; }, "api-override-sets-database-url", "3"],
  ];
  try {
    for (const [name, label, reason, index] of cases) {
      writeFileSync(join(root, "config-files"), label());
      const callsBefore = composeCalls().length;
      const r = run("apply");
      assert.equal(r.status, 10, name + "\n" + r.stdout);
      assert.equal(r.get("not_run_reason"), reason, name);
      assert.equal(r.get("api_config_file_index"), index, name + ": only the failing index is printed");
      assert.ok(!r.stdout.includes(root), name + ": no path in the output");
      assert.equal(composeCalls().length, callsBefore, name + ": no recreate");
      assert.equal(role(), "false/false", name);
      assert.equal(readFileSync(envFile, "utf8"), ENV_BASE, name);
    }
  } finally {
    for (const f of ["config-files", "app/compose.extra.yaml", "app/real.yaml", "app2"]) rmSync(join(root, f), { force: true });
  }
});

// Production: "root" is uid 0 and the release files are written by the ssh deploy user. Here the test user plays the
// deploy user and CUTOVER_TEST_ROOT_UID names a different uid as "root", so the two owners are told apart.
test("real PG: release files owned by the deploy user pass; host overrides still need root; unsafe release files and directory refused", SKIP, () => {
  const fakeRoot = { CUTOVER_TEST_ROOT_UID: String(process.getuid() === 1 ? 2 : 1) };
  const relCompose = join(root, `releases/${RELEASE}/input/ENV/compose.prod.yaml`);
  const extra = join(root, "app/compose.signing-override.yaml");
  try {
    let r = run("check", fakeRoot);
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.get("result"), "PRECHECK-PASS");
    assert.equal(r.get("api_compose_files"), "2");
    assert.equal(r.get("api_config_file_index"), undefined);
    writeFileSync(extra, "services: {}\n"); chmodSync(extra, 0o600);
    writeFileSync(join(root, "config-files"), `${releaseFiles()},${extra}`);
    r = run("check", fakeRoot);
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "api-config-file-not-root-owned");
    assert.equal(r.get("api_config_file_index"), "3");
    assert.ok(!r.stdout.includes(root), "no path in the output");
    rmSync(join(root, "config-files"), { force: true });
    chmodSync(relCompose, 0o664);
    r = run("check", fakeRoot);
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "api-config-file-not-owner-safe");
    assert.equal(r.get("api_config_file_index"), "1");
    chmodSync(relCompose, 0o644);
    const relOverride = join(root, `releases/${RELEASE}/compose.digest-override.yaml`);
    const realOverride = join(root, "app/digest-real.yaml");
    writeFileSync(realOverride, readFileSync(relOverride)); rmSync(relOverride); symlinkSync(realOverride, relOverride);
    r = run("check", fakeRoot);
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "api-config-file-not-owner-safe", "a symlinked release file is refused");
    assert.equal(r.get("api_config_file_index"), "2");
    rmSync(relOverride); writeFileSync(relOverride, "services: {}\n"); chmodSync(relOverride, 0o644); rmSync(realOverride);
    for (const mode of [0o757, 0o775]) {
      chmodSync(join(root, `releases/${RELEASE}`), mode);
      r = run("check", fakeRoot);
      assert.equal(r.status, 10, r.stdout);
      assert.equal(r.get("not_run_reason"), "release-dir-owner", mode.toString(8));
    }
    chmodSync(join(root, `releases/${RELEASE}`), 0o755);
    r = run("check", { CUTOVER_TEST_ROOT_UID: "x1" });
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.stdout, "result=NOT-RUN\n");
    r = run("check", { CUTOVER_HERMETIC_ROOT: "/tmp/../opt/braavolabs" });
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.stdout, "result=NOT-RUN\n", "a test root with .. is refused");
  } finally {
    chmodSync(relCompose, 0o644); chmodSync(join(root, `releases/${RELEASE}`), 0o755);
    const digest = join(root, `releases/${RELEASE}/compose.digest-override.yaml`);
    if (lstatSync(digest, { throwIfNoEntry: false })?.isSymbolicLink()) { rmSync(digest); writeFileSync(digest, "services: {}\n"); chmodSync(digest, 0o644); }
    for (const f of ["config-files", "app/compose.signing-override.yaml", "app/digest-real.yaml"]) rmSync(join(root, f), { force: true });
  }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
});

// Production: the signing override lives beside its key in the root account's home (/root), outside /opt/braavolabs.
// Here "<tmp>/root-home" plays /root. Only entries 3+ may live there, and only root-only (no group/other bit at all).
test("real PG: a host override in the root account's secrets directory is accepted only root-only and only as entry 3+", SKIP, () => {
  const dir = join(tmp, "root-home/registry");
  const ovr = join(dir, "compose.signing-override.yaml");
  mkdirSync(dir, { recursive: true }); chmodSync(dir, 0o700); chmodSync(join(tmp, "root-home"), 0o700);
  writeFileSync(ovr, "services:\n  api:\n    environment:\n      RELEASE_SIGNING_ENABLED: \"true\"\n"); chmodSync(ovr, 0o600);
  const label = `${releaseFiles()},${ovr}`;
  writeFileSync(join(root, "config-files"), label);
  startApi(label);
  const refused = (name, reason, index) => {
    const r = run("check");
    assert.equal(r.status, 10, name + "\n" + r.stdout);
    assert.equal(r.get("not_run_reason"), reason, name);
    assert.equal(r.get("api_config_file_index"), index, name);
    assert.ok(!r.stdout.includes(tmp), name + ": no path in the output");
  };
  try {
    let r = run("check");
    assert.equal(r.status, 0, r.stdout);
    assert.equal(r.get("result"), "PRECHECK-PASS");
    assert.equal(r.get("api_compose_files"), "3");
    assert.ok(!r.stdout.includes(tmp), "no path in the output");
    chmodSync(ovr, 0o640); refused("group-readable override", "api-config-file-not-root-only", "3"); chmodSync(ovr, 0o600);
    chmodSync(dir, 0o711); refused("group/other-searchable directory", "api-config-file-not-root-only", "3"); chmodSync(dir, 0o700);
    chmodSync(join(tmp, "root-home"), 0o755); refused("searchable secrets root above the directory", "api-config-file-not-root-only", "3"); chmodSync(join(tmp, "root-home"), 0o700);
    // a different uid plays root: the override (owned by the test user = deploy user) is then not root's
    r = run("check", { CUTOVER_TEST_ROOT_UID: String(process.getuid() === 1 ? 2 : 1) });
    assert.equal(r.get("not_run_reason"), "api-config-file-not-root-only", "an override not owned by root is refused");
    assert.equal(r.get("api_config_file_index"), "3");
    writeFileSync(ovr, "services:\n  api:\n    environment:\n      DATABASE_URL: postgresql://aicos:x@postgres/aicos_prod\n"); chmodSync(ovr, 0o600);
    refused("override sets DATABASE_URL", "api-override-sets-database-url", "3");
    writeFileSync(join(root, "config-files"), `${releaseFiles()},${join(dir, "compose.other.json")}`);
    refused("not a yaml name", "api-config-file-path", "3");
    writeFileSync(join(root, "config-files"), `${releaseFiles()},${join(tmp, "root-home2/x.yaml")}`);
    refused("a sibling of the secrets root", "api-config-file-path", "3");
    writeFileSync(join(root, "config-files"), `${root}/releases/${RELEASE}/input/ENV/compose.prod.yaml,${ovr}`);
    r = run("check");
    assert.equal(r.get("not_run_reason"), "api-config-files-differ", "entries 1–2 never come from the secrets root");
    writeFileSync(join(root, "config-files"), `${root}/releases/${RELEASE}/input/ENV/compose.prod.yaml,${ovr},${ovr}`);
    r = run("check");
    assert.equal(r.get("not_run_reason"), "api-config-files-differ", "entry 2 must be the release's digest override");
  } finally {
    rmSync(join(root, "config-files"), { force: true }); rmSync(join(tmp, "root-home"), { recursive: true, force: true }); startApi();
  }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
});

test("real PG: a different compose working_dir is refused before any write", SKIP, () => {
  writeFileSync(join(root, "working-dir"), `${root}/app/ENV`);
  try {
    const r = run("check");
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "api-working-dir-differs");
  } finally { rmSync(join(root, "working-dir")); }
});

test("real PG: a recreate that loses another env setting (signing) is rolled back in the same run", SKIP, () => {
  sql(MIGRATION.replace("SET LOCAL lock_timeout = '5s';", ""));
  writeFileSync(join(root, "drop-signing"), "");
  try {
    const r = run("apply");
    assert.equal(r.status, 20, r.stdout);
    assert.equal(r.get("api_healthy"), "true");
    assert.equal(r.get("api_env_preserved"), "false");
    assert.equal(r.get("apply_failed_step"), "api-env-changed");
    assert.equal(r.get("rolled_env_preserved"), "true");
    assert.equal(r.get("auto_rolled_back"), "true");
  } finally { rmSync(join(root, "drop-signing")); }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(apiUser(), "aicos");
  sql(ROLLBACK.replace("SET LOCAL lock_timeout = '5s';", ""));
});

test("real PG: a host .env changed since the api was created is refused before any write (config-hash)", SKIP, () => {
  appendFileSync(envFile, "OTHER_SETTING=changed-by-hand\n");
  try {
    const r = run("apply");
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("not_run_reason"), "api-config-drift");
    assert.equal(role(), "false/false");
    const back = run("rollback"); // the way back is not blocked by drift: it only reports it
    assert.equal(back.get("api_config_current"), "false");
    assert.equal(back.get("not_run_reason"), "state-is-before");
  } finally { writeFileSync(envFile, ENV_BASE); }
  const r = run("check");
  assert.equal(r.get("api_config_current"), "true");
});

test("real PG: an api container replaced before the lock is taken stops the run before any write", SKIP, () => {
  const copiesBefore = readdirSync(join(root, "app")).filter((f) => f.startsWith(".env.before-bra174-")).length;
  writeFileSync(join(root, "change-id-on-lock"), "");
  try {
    const r = run("apply");
    assert.equal(r.status, 10, r.stdout);
    assert.equal(r.get("deploy_lock_held"), "true");
    assert.equal(r.get("not_run_reason"), "api-changed-before-lock");
  } finally { rmSync(join(root, "change-id-on-lock"), { force: true }); startApi(); }
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(readdirSync(join(root, "app")).filter((f) => f.startsWith(".env.before-bra174-")).length, copiesBefore, "no new copy");
});

test("real PG: SIGTERM after the role change (outer timeout) still rolls back to the owner connection", SKIP, async () => {
  sql(MIGRATION.replace("SET LOCAL lock_timeout = '5s';", ""));
  writeFileSync(join(root, "unhealthy"), ""); // keeps the run in the health wait after the switch
  const { spawn } = await import("node:child_process");
  rmSync(join(root, "holder.pids"), { force: true });
  const child = spawn("bash", ["-s", "--", "apply"], { env: fakeEnv(), stdio: ["pipe", "pipe", "pipe"] });
  let out = ""; child.stdout.on("data", (d) => (out += d));
  child.stdin.end(`VERIFY_SQL_B64=${b64(VERIFY_SQL)}\nEXPECTED_B64=${b64(EXPECTED)}\n` + SCRIPT);
  const t0 = Date.now();
  while (!out.includes("env_written=true") && Date.now() - t0 < 60_000) await new Promise((r) => setTimeout(r, 200));
  assert.ok(out.includes("env_written=true"), out);
  rmSync(join(root, "unhealthy"));
  child.kill("SIGTERM");
  // bounded: the old release_lock waited forever on the holder here (sudo ignores the TERM it is sent)
  const code = await new Promise((r) => { const t = setTimeout(() => { child.kill("SIGKILL"); r("hung"); }, 60_000); child.on("close", (c) => { clearTimeout(t); r(c); }); });
  assert.equal(code, 66, out);
  assert.match(out, /result=FAIL\n$/, "the result is the last line, printed before the lock is freed");
  assert.deepEqual(holderPids().filter(alive), [], "no deploy-lock holder left running");
  assert.match(out, /apply_failed_step=signal\n/);
  assert.match(out, /auto_rolled_back=true\n/);
  assert.match(out, /result=FAIL\n/);
  assert.equal(role(), "false/false");
  assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
  assert.equal(apiUser(), "aicos");
  assert.equal(readdirSync(join(root, "app")).filter((f) => f.includes(".bra174.")).length, 0, "no temp .env left");
  sql(ROLLBACK.replace("SET LOCAL lock_timeout = '5s';", ""));
});

test("real PG: the deploy lock is freed at once on every write-mode exit, the result printed first (sudo ignores TERM)", SKIP, () => {
  // Regression for BRA-174 apply 50859595957 / 50819316146: release_lock killed only the sudo pid of the background
  // `sudo flock -o ... sleep 1800` and waited for it without a bound; sudo ignores that TERM, so every write-mode exit
  // hung until the workflow's ssh timeout, whose signal then rolled back a cutover that had already passed.
  // SIGKILL on timeout: with the old script a TERM would only start the (again hanging) signal handler.
  const timed = (mode, limitMs = 150_000) => {
    rmSync(join(root, "holder.pids"), { force: true }); // only this run's holders (old pids may be reused)
    const t0 = Date.now();
    const r = spawnSync("bash", ["-s", "--", mode], {
      input: `VERIFY_SQL_B64=${b64(VERIFY_SQL)}\nEXPECTED_B64=${b64(EXPECTED)}\n` + SCRIPT, encoding: "utf8", timeout: limitMs, killSignal: "SIGKILL", env: fakeEnv(),
    });
    const lines = r.stdout.split("\n").filter(Boolean);
    return { ...r, lines, ms: Date.now() - t0, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1) };
  };
  const ended = (r, result, code) => {
    assert.notEqual(r.status, null, `${result} run hung (killed after ${r.ms} ms):\n${r.stdout}`);
    assert.equal(r.status, code, r.stdout);
    assert.equal(r.lines.at(-1), `result=${result}`, "the result is the last line, printed before the lock is freed");
    assert.ok(r.ms < 90_000, `ended in ${r.ms} ms (the old release hung for the holder's 1800 s)`);
    assert.deepEqual(holderPids().filter(alive), [], "no deploy-lock holder (sudo, flock or sleep) left running");
  };
  sql(MIGRATION.replace("SET LOCAL lock_timeout = '5s';", ""));
  try {
    // NOT-RUN after the lock was taken (stale dump)
    writeFileSync(join(root, "dump-mtime"), String(Math.floor(Date.now() / 1000) - 13 * 3600));
    let r;
    try { r = timed("apply"); } finally { rmSync(join(root, "dump-mtime")); }
    assert.equal(r.get("deploy_lock_held"), "true");
    assert.equal(r.get("not_run_reason"), "dump-not-fresh");
    ended(r, "NOT-RUN", 10);
    // PASS: switched, and still switched after the run ended (no signal-driven rollback)
    r = timed("apply");
    ended(r, "PASS", 0);
    assert.equal(r.get("auto_rolled_back"), undefined);
    assert.equal(role(), "true/true");
    assert.equal(apiUser(), "aicos_app");
    // rollback mode PASS
    r = timed("rollback");
    ended(r, "PASS", 0);
    assert.equal(role(), "false/false");
    assert.equal(apiUser(), "aicos");
    // FAIL with the in-run rollback
    writeFileSync(join(root, "unhealthy"), "");
    try { r = timed("apply"); } finally { rmSync(join(root, "unhealthy")); }
    assert.equal(r.get("apply_failed_step"), "api-not-healthy", r.stdout);
    assert.equal(r.get("rolled_env_restored"), "true");
    assert.equal(r.get("rolled_role_nologin"), "true");
    ended(r, "FAIL", 20);
    assert.equal(role(), "false/false");
    assert.equal(readFileSync(envFile, "utf8"), ENV_BASE);
    assert.equal(apiUser(), "aicos");
  } finally {
    for (const p of holderPids()) spawnSync("kill", ["-9", p]);
    if (role() !== "false/false") timed("rollback");
    sql(ROLLBACK.replace("SET LOCAL lock_timeout = '5s';", ""));
  }
});
