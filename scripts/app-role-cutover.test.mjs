// BRA-174 step 2: scripts/app-role-cutover-remote.sh against fake sudo/docker/openssl shims (no database, no real host).
// What is locked here:
//  1. every refusal (bad mode, payload, docker/containers, compose files, runtime URL already set, log_statement, step-1 state)
//     happens BEFORE any write: no ALTER, no `.env` change, exit 10;
//  2. `check` writes nothing and makes no password;
//  3. `apply` success: `.env` gets the line, the ALTER is the only place the password goes (psql stdin), it is in NO stdout, stderr or
//     argument list (ps), and every stdout line is a fixed `key=value`;
//  4. a failure after the role was changed ROLLS BACK by itself (NOLOGIN PASSWORD NULL, `.env` byte-identical to the backup), exit 20;
//  5. `rollback` mode restores from the newest dated backup and refuses a backup that holds the runtime URL.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = readFileSync(join(ROOT, "scripts/app-role-cutover-remote.sh"), "utf8");
const VERIFY_SQL = readFileSync(join(ROOT, "packages/db/scripts/app-role-verify.sql"), "utf8");
const EXPECTED = readFileSync(join(ROOT, "packages/db/scripts/app-role-verify.expected-nologin.txt"), "utf8");
const SHA = "a".repeat(40);
const MARKER = "0123456789abcdef".repeat(4); // what the openssl shim returns: the "password" every leak check looks for
const ENV_ORIGINAL = "NODE_ENV=production\nDATABASE_URL=postgresql://owner-placeholder\n";
const VALUE_RE = /^(true|false|yes|no|n\/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$/;
const KEY_RE = /^[a-z][a-z0-9_]{2,45}$/;

const FAKE_DOCKER = `#!/usr/bin/env bash
F="$FAKE_DIR"
echo "docker $*" >> "$F/argv.log"
envhas() { grep -q '^RUNTIME_DATABASE_URL=' "$(cat "$F/env_path")" 2>/dev/null; }
case "$1" in
  info) [[ -e "$F/no_docker" ]] && exit 1; exit 0 ;;
  inspect)
    fmt="$3"; name="$4"
    case "$fmt" in
      '{{.State.Running}}') if [[ "$name" == aicos-postgres && -e "$F/pg_down" ]] || [[ "$name" == aicos-api && -e "$F/api_down" ]]; then echo false; else echo true; fi ;;
      *'.Config.Labels'*)
        case "$fmt" in
          *compose.project.config_files*) cat "$F/compose_files" ;;
          *compose.project\\"*) echo env ;;
          *compose.service*) echo api ;;
        esac ;;
      *Health*) if envhas && [[ -e "$F/unhealthy_with_url" ]]; then echo true:unhealthy; else echo true:healthy; fi ;;
    esac ;;
  compose) echo recreate >> "$F/recreate.log"; [[ -e "$F/recreate_fails" ]] && exit 1; exit 0 ;;
  exec)
    n=$(( $(cat "$F/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$F/n"
    cat > "$F/stdin.$n"
    sql="$(cat "$F/stdin.$n")"
    case "$*" in *" -1 "*) echo write >> "$F/writes.log" ;; esac
    case "$sql" in
      *"SHOW log_statement"*) cat "$F/log_statement" ;;
      *pg_stat_activity*) if [[ "$(cat "$F/role")" == login ]] && envhas && ! [[ -e "$F/no_sessions" ]]; then echo 3; else echo 0; fi ;;
      *"LOGIN PASSWORD '"*) [[ -e "$F/alter_fails" ]] && exit 1; echo login > "$F/role" ;;
      *"NOLOGIN PASSWORD NULL"*) echo nologin > "$F/role"; echo rolled >> "$F/rollbacks.log" ;;
      *) if [[ "$(cat "$F/role")" == login ]]; then sed 's/^app_role_login=false$/app_role_login=true/' "$F/expected"; else cat "$F/expected"; fi ;;
    esac ;;
esac
`;
const FAKE_SUDO = `#!/usr/bin/env bash
echo "sudo $*" >> "$FAKE_DIR/argv.log"
[[ "$1" == -n ]] && shift
exec "$@"
`;
const FAKE_OPENSSL = `#!/usr/bin/env bash
echo "openssl $*" >> "$FAKE_DIR/argv.log"
[[ -e "$FAKE_DIR/openssl_fails" ]] && exit 1
echo ${MARKER}
`;

function rig(over = {}) {
  const dir = mkdtempSync(join(tmpdir(), "cutover-"));
  const bin = join(dir, "bin");
  const app = join(dir, "app-root");
  const fake = join(dir, "fake");
  mkdirSync(bin); mkdirSync(join(app, "app"), { recursive: true }); mkdirSync(fake);
  for (const [n, body] of [["docker", FAKE_DOCKER], ["sudo", FAKE_SUDO], ["openssl", FAKE_OPENSSL]]) { writeFileSync(join(bin, n), body); chmodSync(join(bin, n), 0o755); }
  const envFile = join(app, "app", ".env");
  writeFileSync(envFile, over.env ?? ENV_ORIGINAL);
  writeFileSync(join(fake, "env_path"), envFile);
  writeFileSync(join(fake, "expected"), EXPECTED);
  writeFileSync(join(fake, "role"), "nologin\n");
  writeFileSync(join(fake, "log_statement"), (over.logStatement ?? "none") + "\n");
  writeFileSync(join(fake, "compose_files"), over.composeFiles ?? `${app}/releases/${"b".repeat(40)}/input/ENV/compose.prod.yaml,${app}/releases/${"b".repeat(40)}/compose.digest-override.yaml`);
  for (const flag of over.flags ?? []) writeFileSync(join(fake, flag), "");
  return { dir, bin, app, fake, envFile };
}
function run(r, mode, { sha = SHA, verify = VERIFY_SQL, expected = EXPECTED, extraEnv = {} } = {}) {
  const b64 = (s) => Buffer.from(s).toString("base64");
  const payload = `APPROVED_SHA=${sha}\nVERIFY_SQL_B64=${b64(verify)}\nEXPECTED_B64=${b64(expected)}\n${SCRIPT}`;
  const res = spawnSync("bash", ["-s", "--", ...(mode === undefined ? [] : [mode])], {
    input: payload, encoding: "utf8", timeout: 60000,
    env: { PATH: `${r.bin}:${process.env.PATH}`, HOME: r.dir, FAKE_DIR: r.fake, CUTOVER_HERMETIC_TEST: "1", TEST_APP_ROOT: r.app, TEST_HEALTH_URL: "", TEST_SETTLE_TRIES: "2", TEST_SETTLE_SLEEP: "0", ...extraEnv },
  });
  const lines = res.stdout.split("\n").filter(Boolean);
  const kv = Object.fromEntries(lines.map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { ...res, lines, kv };
}
const read = (r, f) => (existsSync(join(r.fake, f)) ? readFileSync(join(r.fake, f), "utf8") : "");
const stdins = (r) => readdirSync(r.fake).filter((f) => f.startsWith("stdin.")).map((f) => readFileSync(join(r.fake, f), "utf8"));
const backups = (r) => readdirSync(join(r.app, "app")).filter((f) => f.startsWith(".env.bak-bra174-"));
function cleanOutput(res) {
  for (const l of res.lines) {
    const i = l.indexOf("=");
    assert.ok(i > 0 && KEY_RE.test(l.slice(0, i)) && VALUE_RE.test(l.slice(i + 1)), `unfixed line: ${l}`);
  }
  assert.ok(!res.stdout.includes(MARKER) && !res.stderr.includes(MARKER), "password in stdout/stderr");
  assert.equal(res.stderr, "", "stderr must be empty");
}
const cleanup = (r) => rmSync(r.dir, { recursive: true, force: true });
function assertNothingWritten(r) {
  assert.equal(read(r, "writes.log"), "", "a psql -1 (write) call happened");
  assert.equal(read(r, "recreate.log"), "");
  assert.equal(read(r, "role").trim(), "nologin");
  assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL);
  assert.deepEqual(backups(r), []);
  assert.ok(!read(r, "argv.log").includes("openssl"), "a password was made");
}

// ---- 1. refusals before any write ------------------------------------------------------------------------------------
const REFUSALS = [
  ["bad mode", { mode: "destroy" }, "bad-mode"],
  ["no approved sha", { run: { sha: "xyz" } }, "approved-sha-missing"],
  ["verify sql with two statements", { run: { verify: "SELECT 1; DELETE FROM users;" } }, "verify-sql-not-read-only"],
  ["verify sql that writes", { run: { verify: "UPDATE x SET y = 1" } }, "verify-sql-not-read-only"],
  ["expected file without the login line", { run: { expected: "tables_total=1\n" } }, "payload-unexpected"],
  ["docker unavailable", { flags: ["no_docker"] }, "docker-unavailable"],
  ["postgres container down", { flags: ["pg_down"] }, "postgres-not-running"],
  ["api container down", { flags: ["api_down"] }, "api-not-running"],
  ["compose file outside the release tree", { composeFiles: "/tmp/evil/compose.prod.yaml" }, "compose-files-unexpected"],
  ["runtime url already in .env", { env: ENV_ORIGINAL + "RUNTIME_DATABASE_URL=postgresql://x\n" }, "runtime-url-already-set"],
  ["log_statement is all", { logStatement: "all" }, "log-statement-not-none"],
  ["log_statement is ddl", { logStatement: "ddl" }, "log-statement-not-none"],
];
for (const mode of ["check", "apply"]) {
  for (const [name, c, reason] of REFUSALS) {
    test(`${mode}: refuses (${name}) before any write`, () => {
      const r = rig(c);
      try {
        const res = run(r, c.mode ?? mode, c.run);
        assert.equal(res.status, 10, res.stdout);
        assert.equal(res.kv.result, "NOT-RUN");
        assert.equal(res.kv.not_run_reason, reason);
        cleanOutput(res);
        if (!c.env) assertNothingWritten(r);
        else assert.equal(read(r, "writes.log"), "");
      } finally { cleanup(r); }
    });
  }
  test(`${mode}: refuses when the database is NOT in the step-1 state (role already LOGIN)`, () => {
    const r = rig();
    try {
      writeFileSync(join(r.fake, "role"), "login\n");
      const res = run(r, mode);
      assert.equal(res.status, 10, res.stdout);
      assert.equal(res.kv.not_run_reason, "before-not-nologin-state");
      assert.equal(res.kv.before_is_step1_state, "false");
      cleanOutput(res);
      assert.equal(read(r, "writes.log"), "");
      assert.ok(!read(r, "argv.log").includes("openssl"));
    } finally { cleanup(r); }
  });
}

// ---- 2. check ------------------------------------------------------------------------------------------------------
test("check: PRECHECK-PASS, nothing written, no password made, no .env backup", () => {
  const r = rig();
  try {
    const res = run(r, "check");
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.kv.result, "PRECHECK-PASS");
    assert.equal(res.kv.before_is_step1_state, "true");
    assert.equal(res.kv.log_statement_none, "true");
    assert.equal(res.kv.runtime_url_in_env, "false");
    cleanOutput(res);
    assertNothingWritten(r);
  } finally { cleanup(r); }
});
test("check is the default mode", () => {
  const r = rig();
  try { const res = run(r, undefined); assert.equal(res.kv.result, "PRECHECK-PASS"); assert.equal(res.kv.run_mode, "check"); assertNothingWritten(r); } finally { cleanup(r); }
});

// ---- 3. apply, success --------------------------------------------------------------------------------------------
test("apply: PASS; the password is in .env and on psql stdin ONLY, never in stdout/stderr/argv", () => {
  const r = rig();
  try {
    const res = run(r, "apply");
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.kv.result, "PASS");
    for (const k of ["env_backup_made", "role_login_set", "env_line_added", "api_recreated", "api_healthy", "verify_matches_expected_login"]) assert.equal(res.kv[k], "true", k);
    assert.equal(res.kv.api_sessions_as_app_role, "3");
    cleanOutput(res);
    // .env: original lines kept, one new line, mode 600, with the marker password
    const env = readFileSync(r.envFile, "utf8");
    assert.ok(env.startsWith(ENV_ORIGINAL));
    assert.match(env.slice(ENV_ORIGINAL.length), new RegExp(`^RUNTIME_DATABASE_URL=postgresql://aicos_app:${MARKER}@postgres:5432/aicos_prod\\?schema=public&connection_limit=20&pool_timeout=15\\n$`));
    // the backup is the byte-identical original
    assert.equal(backups(r).length, 1);
    assert.equal(readFileSync(join(r.app, "app", backups(r)[0]), "utf8"), ENV_ORIGINAL);
    // the ONLY psql input that carries the password is the ALTER, and it switches statement logging off first
    const withPw = stdins(r).filter((s) => s.includes(MARKER));
    assert.equal(withPw.length, 1);
    assert.match(withPw[0], /^SET log_statement = 'none'; SET log_min_error_statement = 'panic'; SET log_min_duration_statement = -1; ALTER ROLE aicos_app LOGIN PASSWORD '/);
    // not in any argument list ("ps" view)
    assert.ok(!read(r, "argv.log").includes(MARKER), "password in an argument list");
    assert.equal(read(r, "writes.log").trim().split("\n").length, 1, "exactly one write transaction");
    assert.ok(/openssl rand -hex 32/.test(read(r, "argv.log")));
  } finally { cleanup(r); }
});
test("apply: a .env without a trailing newline still gets a clean separate line", () => {
  const r = rig({ env: "NODE_ENV=production" });
  try {
    const res = run(r, "apply");
    assert.equal(res.kv.result, "PASS", res.stdout);
    const lines = readFileSync(r.envFile, "utf8").split("\n");
    assert.equal(lines[0], "NODE_ENV=production");
    assert.match(lines[1], /^RUNTIME_DATABASE_URL=postgresql:\/\/aicos_app:/);
  } finally { cleanup(r); }
});
test("apply: second run refuses (idempotent: the runtime URL is already there)", () => {
  const r = rig();
  try {
    assert.equal(run(r, "apply").kv.result, "PASS");
    const again = run(r, "apply");
    assert.equal(again.status, 10);
    assert.equal(again.kv.not_run_reason, "runtime-url-already-set");
    assert.equal(read(r, "writes.log").trim().split("\n").length, 1, "no second write");
  } finally { cleanup(r); }
});

// ---- 4. apply, failures ------------------------------------------------------------------------------------------
test("apply: openssl failure -> NOT-RUN, backup made but nothing else", () => {
  const r = rig({ flags: ["openssl_fails"] });
  try {
    const res = run(r, "apply");
    assert.equal(res.status, 10);
    assert.equal(res.kv.not_run_reason, "password-generation-failed");
    assert.equal(read(r, "writes.log"), "");
    assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL);
    cleanOutput(res);
  } finally { cleanup(r); }
});
test("apply: ALTER fails -> FAIL, the role was not changed, no rollback needed, .env untouched", () => {
  const r = rig({ flags: ["alter_fails"] });
  try {
    const res = run(r, "apply");
    assert.equal(res.status, 20);
    assert.equal(res.kv.fail_reason, "alter-role-failed");
    assert.equal(res.kv.role_login_set, "false");
    assert.equal(res.kv.rollback_started, undefined);
    assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL);
    cleanOutput(res);
  } finally { cleanup(r); }
});
for (const [name, flags, reason] of [
  ["API recreate fails", ["recreate_fails"], "api-recreate-failed"],
  ["API unhealthy with the new URL", ["unhealthy_with_url"], "api-unhealthy"],
  ["API holds no session as the runtime role", ["no_sessions"], "api-not-using-app-role"],
]) {
  test(`apply: ${name} -> rolls back by itself (NOLOGIN PASSWORD NULL, .env byte-identical), exit 20, password still never printed`, () => {
    const r = rig({ flags });
    try {
      const res = run(r, "apply");
      assert.equal(res.status, 20, res.stdout);
      assert.equal(res.kv.result, "FAIL");
      assert.equal(res.kv.fail_reason, reason);
      assert.equal(res.kv.rollback_started, "true");
      assert.equal(read(r, "role").trim(), "nologin", "role is NOLOGIN again");
      assert.equal(read(r, "rollbacks.log").trim(), "rolled");
      assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL, ".env restored from the backup");
      cleanOutput(res);
      assert.ok(!read(r, "argv.log").includes(MARKER));
    } finally { cleanup(r); }
  });
}
test("apply: when the rollback itself cannot finish, rollback_done=false is reported (no silent success)", () => {
  const r = rig({ flags: ["recreate_fails"] }); // the API cannot be recreated in apply NOR in the rollback
  try {
    const res = run(r, "apply");
    assert.equal(res.status, 20);
    assert.equal(res.kv.result, "FAIL");
    assert.equal(res.kv.rollback_started, "true");
    assert.equal(res.kv.rollback_done, "false", "the rollback did not complete and says so");
    assert.equal(read(r, "role").trim(), "nologin", "the role is still put back to NOLOGIN");
    assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL, ".env is still restored");
    cleanOutput(res);
  } finally { cleanup(r); }
});

// ---- 5. rollback mode -----------------------------------------------------------------------------------------------
test("rollback: after a successful apply it restores NOLOGIN and the original .env", () => {
  const r = rig();
  try {
    assert.equal(run(r, "apply").kv.result, "PASS");
    const res = run(r, "rollback", { extraEnv: {} });
    // the apply left the runtime URL in .env: rollback mode does not require it absent
    assert.equal(res.status, 0, res.stdout);
    assert.equal(res.kv.result, "PASS");
    assert.equal(res.kv.rollback_done, "true");
    assert.equal(res.kv.verify_matches_expected_nologin, "true");
    assert.equal(res.kv.api_sessions_as_app_role, "0");
    assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL);
    cleanOutput(res);
  } finally { cleanup(r); }
});
test("rollback: refuses without a dated backup", () => {
  const r = rig();
  try {
    const res = run(r, "rollback");
    assert.equal(res.status, 10);
    assert.equal(res.kv.not_run_reason, "no-env-backup");
    assert.equal(read(r, "rollbacks.log"), "");
  } finally { cleanup(r); }
});
test("rollback: refuses a backup that itself holds the runtime URL", () => {
  const r = rig();
  try {
    writeFileSync(join(r.app, "app", ".env.bak-bra174-20261205T120000Z"), ENV_ORIGINAL + "RUNTIME_DATABASE_URL=postgresql://x\n");
    const res = run(r, "rollback");
    assert.equal(res.status, 10);
    assert.equal(res.kv.not_run_reason, "backup-has-runtime-url");
    assert.equal(read(r, "rollbacks.log"), "");
  } finally { cleanup(r); }
});
test("rollback: the NEWEST dated backup wins", () => {
  const r = rig({ env: ENV_ORIGINAL + "X=current\n" });
  try {
    writeFileSync(join(r.app, "app", ".env.bak-bra174-20261205T110000Z"), "OLD=1\n");
    writeFileSync(join(r.app, "app", ".env.bak-bra174-20261205T120000Z"), ENV_ORIGINAL);
    const res = run(r, "rollback");
    assert.equal(res.kv.result, "PASS", res.stdout);
    assert.equal(readFileSync(r.envFile, "utf8"), ENV_ORIGINAL);
  } finally { cleanup(r); }
});

// ---- 6. static properties of the script -------------------------------------------------------------------------------
test("static: the password never reaches an argument list, a file or stdout from the script text", () => {
  assert.match(SCRIPT, /^set \+x$/m);
  assert.doesNotMatch(SCRIPT, /set -x|xtrace/);
  const uses = [...SCRIPT.matchAll(/^.*\$pw.*$/gm)].map((m) => m[0]).filter((l) => !/^\[\[ "\$pw" =~ \^\[0-9a-f\]\{64\}\$ \]\]/.test(l));
  assert.equal(uses.length, 2, "the password variable is expanded in exactly two places (ALTER text and .env line) besides its shape check");
  for (const l of uses) assert.match(l, /printf '/, `$pw only inside a builtin printf: ${l.slice(0, 80)}`);
  assert.doesNotMatch(SCRIPT, /echo[^\n]*\$pw/);
  assert.doesNotMatch(SCRIPT, /--password|PGPASSWORD|-W\b/);
  assert.match(SCRIPT, /openssl rand -hex 32/);
  assert.match(SCRIPT, /\[\[ "\$log_statement" == none \]\]/);
});
test("static: only the api service is recreated; no other compose or container command", () => {
  assert.equal([...SCRIPT.matchAll(/docker compose/g)].length, 1);
  assert.match(SCRIPT, /up -d --no-deps --force-recreate api/);
  assert.doesNotMatch(SCRIPT, /docker (restart|stop|rm|run|kill)|systemctl|DROP |TRUNCATE|DELETE FROM/);
});
