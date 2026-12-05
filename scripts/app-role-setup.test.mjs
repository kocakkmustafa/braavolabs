// BRA-174 step 1: ops-app-role-setup.yml + scripts/app-role-setup-remote.sh, without a database.
//  1. The workflow's contract (static): dispatch only, approved_sha required, main only, production environment, pinned
//     actions, a fixed set of secrets, one SSH stdin stream, no other write command.
//  2. The public-log FILTER: its key list equals exactly the keys the verify SQL and the remote script can write (a key added
//     on either side without the other fails here), and hostile lines (secrets, DSNs, free text) do not pass it.
//  3. The remote script against fake sudo/docker shims: every refusal happens BEFORE any write (no `psql -1` call), a failed
//     setup reports setup_applied=false, a verify output that differs from the expected file is a FAIL, and EVERY line the
//     script prints passes the workflow's filter.
// The same script against a REAL PostgreSQL is in app-role-setup-realpg.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const WORKFLOW = read(".github/workflows/ops-app-role-setup.yml");
const SCRIPT = read("scripts/app-role-setup-remote.sh");
const SETUP_SQL = read("packages/db/scripts/app-role-setup.sql");
const VERIFY_SQL = read("packages/db/scripts/app-role-verify.sql");
const EXPECTED = read("packages/db/scripts/app-role-verify.expected-nologin.txt");

// ---- 1. workflow contract -------------------------------------------------------------------------------------------
test("workflow: dispatch only, approved_sha required, mode check|apply, main only, production environment", () => {
  assert.match(WORKFLOW, /^on:\n  workflow_dispatch:\n/m);
  assert.doesNotMatch(WORKFLOW, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run|release):/m);
  assert.match(WORKFLOW, /approved_sha:\n\s+description:[^\n]*\n\s+required: true\n\s+type: string/);
  assert.match(WORKFLOW, /mode:\n[\s\S]*?required: true\n\s+default: check\n\s+type: choice\n\s+options:\n\s+- check\n\s+- apply\n/);
  assert.match(WORKFLOW, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(WORKFLOW, /environment: production/);
  assert.match(WORKFLOW, /permissions:\n  contents: read\n/);
  assert.match(WORKFLOW, /concurrency:\n  group: ops-app-role-setup\n  cancel-in-progress: false/);
  assert.match(WORKFLOW, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  assert.match(WORKFLOW, /\[\[ "\$\(git rev-parse HEAD\)" == "\$APPROVED_SHA" \]\]/);
});

test("workflow: every action is pinned to a full commit SHA", () => {
  const uses = [...WORKFLOW.matchAll(/^\s+uses: (\S+)/gm)].map((m) => m[1]);
  assert.ok(uses.length >= 1);
  for (const u of uses) assert.match(u, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, u);
});

test("workflow: only the four SSH secrets, set +x, the SQL goes over SSH stdin, no other write path", () => {
  const secrets = [...new Set([...WORKFLOW.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(secrets, ["LIGHTSAIL_HOST", "LIGHTSAIL_KNOWN_HOSTS", "LIGHTSAIL_SSH_KEY", "LIGHTSAIL_USER"]);
  assert.match(WORKFLOW, /\n\s+set \+x\n/);
  assert.doesNotMatch(WORKFLOW, /set -x|xtrace/);
  assert.match(WORKFLOW, /bash -s -- '"\$SETUP_MODE" < "\$payload_file" > "\$raw_out" 2>\/dev\/null/);
  assert.match(WORKFLOW, /printf 'SETUP_SQL_B64=%s\\n' "\$\(base64 -w0 "\$setup_sql"\)"/);
  assert.match(WORKFLOW, /cat "\$remote_sh"/);
  // exactly one ssh invocation, and nothing that restarts, deploys or writes elsewhere
  assert.equal([...WORKFLOW.matchAll(/^\s+ssh "\$\{ssh_args\[@\]\}"/gm)].length, 1);
  assert.doesNotMatch(WORKFLOW, /docker (compose|restart|run|rm|stop)|systemctl|scp |rsync|git push|gh (api|pr|workflow)/);
  // the three payload files and the script are the checked-out ones, named once each
  for (const p of ["packages/db/scripts/app-role-setup.sql", "packages/db/scripts/app-role-verify.sql", "packages/db/scripts/app-role-verify.expected-nologin.txt", "scripts/app-role-setup-remote.sh"]) {
    assert.ok(WORKFLOW.includes(p), p);
  }
  // temp files are removed and the key is 0600
  assert.match(WORKFLOW, /trap 'rm -f -- "\$identity_file" "\$known_hosts_file" "\$payload_file" "\$raw_out" "\$setup_out"' EXIT/);
  assert.match(WORKFLOW, /chmod 0600 "\$identity_file" "\$known_hosts_file"/);
});

// ---- 2. the public-log filter ---------------------------------------------------------------------------------------
const filterRegex = () => WORKFLOW.match(/grep -E '(\^\([^']*\$)' "\$raw_out"/)[1];
// BRA-174 review (Düşük-2): the value set is per KEY, not one wide pattern for every key. Word values are only allowed where a word is the
// contract (result, run_mode, the three reason keys, apply_would_fail yes|no); every other key may only be true | false | n/a | absent | a number.
const WORD_KEYS = { result: "(PASS|PRECHECK-PASS|NOT-RUN|FAIL)", run_mode: "(check|apply)", apply_would_fail: "(yes|no)" };
const REASON_KEYS = ["not_run_reason", "fail_reason", "apply_would_fail_reason"];
const REASON_VALUE = "[a-z][a-z-]{2,39}";
const PLAIN_VALUE = "(true|false|n/a|absent|[0-9]{1,6})";
function filterKeys() {
  const re = filterRegex();
  const m = re.match(/^\^\(result=(\([^)]*\))\|run_mode=(\([^)]*\))\|\(([a-z_|]+)\)=(\[a-z\]\[a-z-\]\{2,39\})\|apply_would_fail=(\([^)]*\))\|\(([a-z_|]+)\|\(before\|after\)_\(([a-z_|]+)\)\)=(\(true\|false\|n\/a\|absent\|\[0-9\]\{1,6\}\))\)\$$/);
  assert.ok(m, "filter shape: result|run_mode|reason keys|apply_would_fail|(plain keys|(before|after)_(verify keys))=plain value");
  assert.equal(m[1], WORD_KEYS.result);
  assert.equal(m[2], WORD_KEYS.run_mode);
  assert.deepEqual(m[3].split("|"), REASON_KEYS);
  assert.equal(m[4], REASON_VALUE);
  assert.equal(m[5], WORD_KEYS.apply_would_fail);
  assert.equal(m[8], PLAIN_VALUE);
  const own = [...Object.keys(WORD_KEYS), ...REASON_KEYS, ...m[6].split("|")];
  const verify = m[7].split("|");
  return { own, plain: m[6].split("|"), verify, all: [...own, ...verify.flatMap((k) => [`before_${k}`, `after_${k}`])] };
}
const sqlKeys = () => [...new Set([...VERIFY_SQL.matchAll(/'([a-z_]+)=/g)].map((m) => m[1]))];
function scriptKeys() {
  const own = new Set();
  for (const m of SCRIPT.matchAll(/\bemit ([a-z][a-z_]+) /g)) own.add(m[1]);
  for (const m of SCRIPT.matchAll(/'(guard_[a-z_]+)=/g)) own.add(m[1]);
  const loop = SCRIPT.match(/for k in ((?:tables_[a-z_]+ ?)+); do/);
  assert.ok(loop, "the unchanged-loop exists");
  for (const k of loop[1].trim().split(" ")) own.add(`${k}_unchanged`);
  own.add("before_verify_lines");
  own.add("after_verify_lines");
  own.add("before_expected_matched");
  own.add("after_expected_matched");
  return own;
}

test("filter: the verify keys in the workflow equal the keys app-role-verify.sql prints", () => {
  assert.deepEqual([...filterKeys().verify].sort(), [...sqlKeys()].sort());
  assert.equal(sqlKeys().length, 28);
});

test("filter: the script's own keys in the workflow equal what the script can emit", () => {
  const have = new Set(filterKeys().own);
  const want = scriptKeys();
  // `emit "${prefix}_${key}"` / `"${prefix}_verify_lines"` are covered by the before_/after_ rows
  for (const k of want) if (!/^(before|after)_/.test(k) || /_(matched|lines)$/.test(k)) assert.ok(have.has(k), `workflow filter lacks script key ${k}`);
  for (const k of have) assert.ok(want.has(k), `workflow filter has key the script never emits: ${k}`);
});

test("filter: hostile lines never pass; plain ones do", () => {
  const re = filterRegex();
  const grep = (text) => spawnSync("grep", ["-E", re], { input: text, encoding: "utf8" }).stdout;
  const good = ["result=PASS", "result=PRECHECK-PASS", "result=NOT-RUN", "result=FAIL", "run_mode=apply", "run_mode=check", "apply_would_fail=yes", "apply_would_fail=no", "apply_would_fail_reason=role-has-login", "fail_reason=apply-would-fail", "before_app_role_login=false", "after_tables_total=68", "not_run_reason=docker-unavailable", "after_app_role_ledger_access=absent", "guard_tables_not_owned=0"].join("\n") + "\n";
  assert.equal(grep(good), good);
  const bad = [
    "app_role_login=false",                            // unprefixed verify key
    "before_app_role_login=postgres://u:p@host/db",    // a DSN as a value
    "before_app_role_login=true extra",                // trailing text
    "before_app_role_login= true",
    "before_app_role_password=abc",                    // a key that does not exist
    "password=abc",
    "result=pass but with spaces",
    "result=PASS\\nresult=FAIL",
    "result=" + "A".repeat(40),                        // too long for a result word
    "after_tables_total=1234567",                      // more than six digits
    "BEFORE_app_role_login=false",
    "x before_app_role_login=false",
    "ERROR: role \"aicos_app\" already exists",
    "aicos_app LOGIN PASSWORD 'secret'",
    "before_app_role_login=aicos",                     // a plain word is not a verify value (review Düşük-2)
    "before_app_role_login=PASS",
    "guard_tables_not_owned=aicos",
    "after_tables_total=true extra",
    "apply_would_fail=maybe",
    "apply_would_fail_reason=Role-Has-Login",
    "run_mode=restart",
    "result=aicos",
    "result=PRECHECK",
    "payload_ok=yes",
    "setup_applied=aicos",
    "docker_ok=postgres",
  ].join("\n") + "\n";
  assert.equal(grep(bad), "");
});

// ---- 3. remote script with fake sudo/docker ------------------------------------------------------------------------
const b64 = (s) => Buffer.from(s).toString("base64");
const EXPECTED_LINES = EXPECTED.split("\n").filter(Boolean);
const EXTRA = ["tables_total=68", "tables_rls_enabled=51", "tables_rls_forced=0", "tables_without_rls=17", "current_user_is_superuser=true"];
const GUARD_OK = ["guard_tables_not_owned=0", "guard_session_is_runtime_role=false", "guard_database_is_live=true", "guard_session_superuser=true", "guard_public_tables=68"].join("\n");
const VERIFY_BEFORE = [...EXPECTED_LINES.map((l) => (l === "app_role_exists=true" ? "app_role_exists=false" : l)), ...EXTRA].join("\n");
const VERIFY_AFTER = [...EXPECTED_LINES, ...EXTRA].join("\n");

function sandbox(env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "app-role-setup-"));
  const bin = join(dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "sudo"), '#!/bin/sh\n[ "$1" = "-n" ] && shift\nexec "$@"\n');
  writeFileSync(join(bin, "docker"), `#!/bin/bash
D="$FAKE_DIR"
echo "$*" >> "$D/calls.log"
case "$1" in
  info) exit "\${FAKE_INFO_RC:-0}" ;;
  inspect) echo "\${FAKE_RUNNING:-true}"; exit 0 ;;
  exec)
    sql="$(cat)"
    case "$sql" in
      *guard_tables_not_owned*) printf '%s\\n' "$FAKE_GUARD"; exit "\${FAKE_GUARD_RC:-0}" ;;
      *app_role_exists=*)
        if [ -f "$D/setup-ran" ]; then printf '%s\\n' "$FAKE_VERIFY_AFTER"; else printf '%s\\n' "$FAKE_VERIFY_BEFORE"; fi
        exit "\${FAKE_VERIFY_RC:-0}" ;;
      *"CREATE ROLE"*)
        [ "\${FAKE_SETUP_RC:-0}" = 0 ] && : > "$D/setup-ran"
        exit "\${FAKE_SETUP_RC:-0}" ;;
    esac
    exit 99 ;;
esac
exit 98
`);
  chmodSync(join(bin, "sudo"), 0o755);
  chmodSync(join(bin, "docker"), 0o755);
  writeFileSync(join(dir, "calls.log"), "");
  const run = (mode, { setup = SETUP_SQL, verify = VERIFY_SQL, expected = EXPECTED, payload = true, extraEnv = {} } = {}) => {
    const prefix = payload
      ? `SETUP_SQL_B64=${b64(setup)}\nVERIFY_SQL_B64=${b64(verify)}\nEXPECTED_B64=${b64(expected)}\n`
      : "";
    const r = spawnSync("bash", ["-s", "--", mode], {
      input: prefix + SCRIPT, encoding: "utf8", timeout: 60_000,
      env: {
        PATH: `${bin}:/usr/bin:/bin`, HOME: dir, FAKE_DIR: dir,
        FAKE_GUARD: GUARD_OK, FAKE_VERIFY_BEFORE: VERIFY_BEFORE, FAKE_VERIFY_AFTER: VERIFY_AFTER,
        ...env, ...extraEnv,
      },
    });
    const calls = readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);
    const lines = r.stdout.split("\n").filter(Boolean);
    return { ...r, calls, lines, get: (k) => lines.find((l) => l.startsWith(k + "="))?.slice(k.length + 1), writes: calls.filter((c) => c.startsWith("exec") && / -1 /.test(c)).length };
  };
  return { dir, run, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
// every printed line must pass the workflow's filter
function assertAllLinesPublic(r) {
  const re = filterRegex();
  const kept = spawnSync("grep", ["-E", re], { input: r.stdout, encoding: "utf8" }).stdout;
  assert.equal(kept, r.stdout, "a line the script printed would be dropped by the workflow filter (or is not public-safe)");
  assert.equal(r.stderr, "", "stderr is empty (psql/docker stderr is discarded)");
}
const withSandbox = (fn) => () => { const s = sandbox(); try { fn(s); } finally { s.cleanup(); } };

test("script: check on a database without the role passes and WRITES NOTHING (no psql -1 call)", withSandbox((s) => {
  const r = s.run("check");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PRECHECK-PASS");
  assert.equal(r.get("before_app_role_exists"), "false");
  assert.equal(r.get("before_verify_lines"), "28");
  assert.equal(r.writes, 0);
  assert.equal(r.get("setup_applied"), undefined);
  assertAllLinesPublic(r);
}));

test("script: apply passes only with the after-reading equal to the expected file, and one -1 (single transaction) write", withSandbox((s) => {
  const r = s.run("apply");
  assert.equal(r.status, 0, r.stdout);
  assert.equal(r.get("result"), "PASS");
  assert.equal(r.get("setup_applied"), "true");
  assert.equal(r.get("verify_matches_expected"), "true");
  assert.equal(r.get("after_expected_matched"), String(EXPECTED_LINES.length));
  assert.equal(r.get("tables_total_unchanged"), "true");
  assert.equal(r.get("tables_rls_enabled_unchanged"), "true");
  assert.equal(r.get("tables_rls_forced_unchanged"), "true");
  assert.equal(r.writes, 1);
  assert.ok(r.calls.every((c) => !/aicos_app\s+LOGIN|PASSWORD/i.test(c)));
  assertAllLinesPublic(r);
}));

// BRA-174 review (Orta-1): a BEFORE reading that the setup SQL cannot repair must not pass the check and must not be written over.
// The setup SQL never sets NOLOGIN, never revokes PUBLIC's CREATE on the schema, never drops the role's settings or its owned objects, and the
// verify reading cannot say who granted a membership. Each of these ends the check in FAIL and the apply in NOT RUN, before any write.
const WOULD_FAIL = [
  ["role already has LOGIN", "app_role_login=false", "app_role_login=true", "role-has-login"],
  ["PUBLIC can create in the schema", "public_can_create_in_schema=false", "public_can_create_in_schema=true", "public-can-create-schema"],
  ["role has a membership", "app_role_memberships=0", "app_role_memberships=1", "role-has-memberships"],
  ["role has settings", "app_role_guc_settings=0", "app_role_guc_settings=2", "role-has-settings"],
  ["role owns objects", "app_role_owned_objects=0", "app_role_owned_objects=3", "role-owns-objects"],
];
// a role that exists and is otherwise at the expected state, so only the one key differs
const BEFORE_EXISTING = VERIFY_AFTER;
test("script: check says apply_would_fail=yes + a reason label and FAILS (exit 20) when apply could not reach the expected state", () => {
  for (const [name, from, to, reason] of WOULD_FAIL) {
    const s = sandbox();
    try {
      const r = s.run("check", { extraEnv: { FAKE_VERIFY_BEFORE: BEFORE_EXISTING.replace(from, to) } });
      assert.equal(r.status, 20, `${name}: ${r.stdout}`);
      assert.equal(r.get("result"), "FAIL", name);
      assert.equal(r.get("fail_reason"), "apply-would-fail", name);
      assert.equal(r.get("apply_would_fail"), "yes", name);
      assert.ok(r.lines.includes(`apply_would_fail_reason=${reason}`), `${name}: ${r.stdout}`);
      assert.equal(r.writes, 0, name);
      assertAllLinesPublic(r);
    } finally { s.cleanup(); }
  }
});
test("script: apply refuses the same states BEFORE any write (NOT RUN, exit 10, no -1 call)", () => {
  for (const [name, from, to, reason] of WOULD_FAIL) {
    const s = sandbox();
    try {
      const r = s.run("apply", { extraEnv: { FAKE_VERIFY_BEFORE: BEFORE_EXISTING.replace(from, to) } });
      assert.equal(r.status, 10, `${name}: ${r.stdout}`);
      assert.equal(r.get("result"), "NOT-RUN", name);
      assert.equal(r.get("not_run_reason"), "apply-would-fail", name);
      assert.equal(r.get("apply_would_fail"), "yes", name);
      assert.ok(r.lines.includes(`apply_would_fail_reason=${reason}`), name);
      assert.equal(r.writes, 0, `${name}: a write call happened`);
      assert.equal(r.get("setup_applied"), undefined, name);
      assertAllLinesPublic(r);
    } finally { s.cleanup(); }
  }
});
test("script: several blockers print every reason; a clean before-reading (no role, or a finished setup) says apply_would_fail=no", () => {
  const s = sandbox();
  try {
    const both = BEFORE_EXISTING.replace("app_role_login=false", "app_role_login=true").replace("public_can_create_in_schema=false", "public_can_create_in_schema=true");
    const r = s.run("check", { extraEnv: { FAKE_VERIFY_BEFORE: both } });
    assert.deepEqual(r.lines.filter((l) => l.startsWith("apply_would_fail_reason=")), ["apply_would_fail_reason=role-has-login", "apply_would_fail_reason=public-can-create-schema"]);
  } finally { s.cleanup(); }
  for (const before of [VERIFY_BEFORE, VERIFY_AFTER]) {
    const t = sandbox();
    try {
      const r = t.run("check", { extraEnv: { FAKE_VERIFY_BEFORE: before } });
      assert.equal(r.status, 0, r.stdout);
      assert.equal(r.get("apply_would_fail"), "no");
      assert.equal(r.get("result"), "PRECHECK-PASS");
      assert.ok(!r.lines.some((l) => l.startsWith("apply_would_fail_reason=")));
      assertAllLinesPublic(r);
    } finally { t.cleanup(); }
  }
});
test("payload SQL: no string literal holds '--' (the script scans whole comment lines out only, but a test keeps the files plain)", () => {
  for (const [name, text] of [["app-role-setup.sql", SETUP_SQL], ["app-role-verify.sql", VERIFY_SQL]]) {
    const code = text.split("\n").filter((l) => !/^\s*--/.test(l)).join("\n");
    for (const lit of code.matchAll(/'(?:[^']|'')*'/g)) assert.ok(!lit[0].includes("--"), `${name}: a string literal contains --: ${lit[0].slice(0, 60)}`);
  }
});

test("script: refusals happen before any write (NOT RUN, exit 10, no -1 call)", () => {
  const cases = [
    ["bad mode", (s) => s.run("restart"), "bad-mode"],
    ["payload missing", (s) => s.run("apply", { payload: false }), "payload-missing"],
    ["setup sql sets a password", (s) => s.run("apply", { setup: SETUP_SQL + "\nALTER ROLE aicos_app PASSWORD 'x';\n" }), "setup-sql-not-clean"],
    ["setup sql enables login", (s) => s.run("apply", { setup: SETUP_SQL + "\nALTER ROLE aicos_app LOGIN;\n" }), "setup-sql-not-clean"],
    ["setup sql drops", (s) => s.run("apply", { setup: SETUP_SQL + "\nDROP TABLE tenants;\n" }), "setup-sql-not-clean"],
    ["setup sql hides PASSWORD behind a '--' inside a string (review Düşük-3)", (s) => s.run("apply", { setup: SETUP_SQL + "\nSELECT '--'; ALTER ROLE aicos_app PASSWORD 'x';\n" }), "setup-sql-not-clean"],
    ["setup sql hides LOGIN after a string with '--' on one line", (s) => s.run("apply", { setup: SETUP_SQL + "\nALTER ROLE aicos_app SET application_name = '--' LOGIN;\n" }), "setup-sql-not-clean"],
    ["verify sql writes", (s) => s.run("apply", { verify: VERIFY_SQL + "\nDELETE FROM tenants;\n" }), "verify-sql-not-read-only"],
    ["docker unavailable", (s) => s.run("apply", { extraEnv: { FAKE_INFO_RC: "1" } }), "docker-unavailable"],
    ["container not running", (s) => s.run("apply", { extraEnv: { FAKE_RUNNING: "false" } }), "container-not-running"],
    ["tables not owned by the session user", (s) => s.run("apply", { extraEnv: { FAKE_GUARD: GUARD_OK.replace("guard_tables_not_owned=0", "guard_tables_not_owned=3") } }), "tables-not-owned-by-session-user"],
    ["session is the runtime role", (s) => s.run("apply", { extraEnv: { FAKE_GUARD: GUARD_OK.replace("guard_session_is_runtime_role=false", "guard_session_is_runtime_role=true") } }), "session-is-runtime-role"],
    ["wrong database", (s) => s.run("apply", { extraEnv: { FAKE_GUARD: GUARD_OK.replace("guard_database_is_live=true", "guard_database_is_live=false") } }), "wrong-database"],
    ["guard output malformed", (s) => s.run("apply", { extraEnv: { FAKE_GUARD: GUARD_OK + "\nguard_x=postgres://u:p@h/d" } }), "guard-output-malformed"],
    ["guard query fails", (s) => s.run("apply", { extraEnv: { FAKE_GUARD_RC: "1" } }), "guard-query-failed"],
    ["verify query fails", (s) => s.run("apply", { extraEnv: { FAKE_VERIFY_RC: "1" } }), "verify-query-failed"],
    ["verify output malformed (a DSN as a value)", (s) => s.run("apply", { extraEnv: { FAKE_VERIFY_BEFORE: VERIFY_BEFORE + "\napp_role_login=postgres://u:p@h/d" } }), "verify-output-malformed"],
    ["verify output carries free text", (s) => s.run("apply", { extraEnv: { FAKE_VERIFY_BEFORE: VERIFY_BEFORE + "\nERROR: something with a name" } }), "verify-output-malformed"],
  ];
  for (const [name, go, reason] of cases) {
    const s = sandbox();
    try {
      const r = go(s);
      assert.equal(r.status, 10, `${name}: ${r.stdout}`);
      assert.equal(r.get("result"), "NOT-RUN", name);
      assert.equal(r.get("not_run_reason"), reason, name);
      assert.equal(r.writes, 0, `${name}: a write call happened before the refusal`);
      assertAllLinesPublic(r);
    } finally { s.cleanup(); }
  }
});

test("script: a failed setup reports setup_applied=false and FAIL (exit 20), nothing else is claimed", withSandbox((s) => {
  const r = s.run("apply", { extraEnv: { FAKE_SETUP_RC: "3" } });
  assert.equal(r.status, 20);
  assert.equal(r.get("result"), "FAIL");
  assert.equal(r.get("setup_applied"), "false");
  assert.equal(r.get("fail_reason"), "setup-sql-failed");
  assert.equal(r.get("verify_matches_expected"), undefined);
  assertAllLinesPublic(r);
}));

test("script: an after-reading that differs from the expected file is a FAIL (a LOGIN role, an extra privilege, public CREATE)", () => {
  for (const [name, from, to] of [
    ["login", "app_role_login=false", "app_role_login=true"],
    ["extra privileges", "app_role_tables_extra_privs=0", "app_role_tables_extra_privs=2"],
    ["public create", "public_can_create_in_schema=false", "public_can_create_in_schema=true"],
    ["ledger access", "app_role_ledger_access=false", "app_role_ledger_access=true"],
  ]) {
    const s = sandbox();
    try {
      const r = s.run("apply", { extraEnv: { FAKE_VERIFY_AFTER: VERIFY_AFTER.replace(from, to) } });
      assert.equal(r.status, 20, name);
      assert.equal(r.get("result"), "FAIL", name);
      assert.equal(r.get("verify_matches_expected"), "false", name);
      assert.equal(r.get("fail_reason"), "verify-differs-from-expected", name);
      assert.equal(r.get("setup_applied"), "true", name);
      assertAllLinesPublic(r);
    } finally { s.cleanup(); }
  }
});

test("script: a moved table count or RLS flag after the setup is a FAIL", () => {
  for (const [name, from, to] of [
    ["tables", "tables_total=68", "tables_total=67"],
    ["rls enabled", "tables_rls_enabled=51", "tables_rls_enabled=50"],
    ["rls forced", "tables_rls_forced=0", "tables_rls_forced=1"],
  ]) {
    const s = sandbox();
    try {
      const r = s.run("apply", { extraEnv: { FAKE_VERIFY_AFTER: VERIFY_AFTER.replace(from, to) } });
      assert.equal(r.status, 20, name);
      assert.equal(r.get("fail_reason"), "tables-or-rls-changed", name);
      assertAllLinesPublic(r);
    } finally { s.cleanup(); }
  }
});

test("script: static safety (no xtrace, umask 077, the write is -1 with ON_ERROR_STOP, SQL only through stdin pipes)", () => {
  assert.match(SCRIPT, /^set \+x$/m);
  assert.doesNotMatch(SCRIPT, /^\s*set -[a-z]*x|xtrace/m);
  assert.match(SCRIPT, /^umask 077$/m);
  assert.match(SCRIPT, /-v ON_ERROR_STOP=1 "\$@" -f - 2>\/dev\/null 3>&-/);
  assert.match(SCRIPT, /run_sql "\$SETUP_SQL" "\$RW_OPTS" -1 >\/dev\/null/);
  // the decoded SQL is only ever handed to run_sql / the clean checks, never echoed
  const printers = [...SCRIPT.matchAll(/(printf|echo)[^\n]*\$\{?(SETUP_SQL|VERIFY_SQL|EXPECTED)\b[^\n]*/g)].map((m) => m[0]);
  for (const p of printers) assert.match(p, /\| (sed|grep|sudo)|\| base64|printf '%s\\n' "\$sql" \||: "\$/, p);
  // the only write statement path is the apply branch: exactly one -1 call site
  assert.equal([...SCRIPT.matchAll(/run_sql [^\n]* -1 /g)].length, 1);
  const code = SCRIPT.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(code, /docker (restart|rm|stop|run|compose)|DROP |--password|PGPASSWORD/);
});
