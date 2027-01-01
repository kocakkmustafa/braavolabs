// The `deploy-look` mode of .github/workflows/ops-readonly-probe.yml, run END TO END against a REAL PostgreSQL.
// The WHOLE `run:` block of the measuring step is taken verbatim from the workflow and executed by bash. Only the outside world is
// replaced by small shims on the PATH: `ssh` runs the remote script locally, `sudo` drops its -n, `timeout` runs its command,
// `docker ps|inspect|exec` answer from fixtures (exec ... psql is the real psql with the shipped PGOPTIONS against a throw-away
// cluster on 127.0.0.1), `df`, `stat` and `cat` read fixtures. What is compared is everything the step writes to stdout AND stderr,
// which is what the public log would get, and the job summary file.
// Shown: every row once go-on and once stop, the limits at their edges, and that a broken connection, an empty answer, a time limit
// or any foreign text gives stop and nothing else. Rows are made up. Not shown: the live server, ssh itself, docker itself.
// Skipped, with the reason printed, when no PostgreSQL binaries exist or when run as root. CI sets REQUIRE_REAL_PG=1: there a skip fails.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");
const STEP = workflow.slice(workflow.indexOf("        run: |\n") + "        run: |\n".length).split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
const file = (path) => readFileSync(join(ROOT, path), "utf8");
/** The switch names the look asks for, and those of them that do not know 0: one name per line, sorted. */
const LISTS = ["scripts/deploy-look/switches.txt", "scripts/deploy-look/no-zero.txt"];
const [NAMES_LIST, NO_ZERO] = LISTS.map((f) => file(f).trimEnd().split("\n"));
const ROWS = ["access", "size", "table_rows", "disk_and_dump", "transactions", "indexes", "pairing_role", "default_privileges", "agents_tools", "switches", "postgres_version", "api_override"];
/** The complete public log: the twelve rows, go-on except the named ones. */
const log = (...stopped) => ROWS.map((r) => `${r}=${stopped.includes(r) ? "stop" : "go-on"}\n`).join("");
const ALL_STOP = log(...ROWS);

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
if (skipReason) console.log("# probe-deploy-look real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres deploy-look tests cannot run: " + skipReason);
  });
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port, shims, fx, major;
const pg = (bin) => join(PGBIN, bin);
const conn = (db) => ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db];
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), [...conn(db), "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 200) + " " + r.stderr);
  return r.stdout.trim();
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

const NAMES = "aicos-api\naicos-ui\naicos-postgres\naicos-redis\naicos-backup\n";
const GIB_K = 1048576;
const box = (...entries) => ["PATH=/usr/bin", ...entries].map((e) => JSON.stringify(e) + "\n").join("");
const DUMP = "aicos_prod_20261222T000000Z.sql.gz";
function dump({ name = DUMP, bytes = 5000, hours = 3 } = {}) {
  const f = join(fx, "backups", name);
  writeFileSync(f, Buffer.alloc(bytes));
  const at = Date.now() / 1000 - hours * 3600;
  utimesSync(f, at, at);
}
/** Everything the row checks outside the database read, in its healthy form. */
function healthy() {
  rmSync(fx, { recursive: true, force: true });
  mkdirSync(join(fx, "backups"), { recursive: true });
  writeFileSync(join(fx, "names"), NAMES);
  writeFileSync(join(fx, "env"), "# MODEL_TEXT_MASKING=true is only a comment\nDATABASE_URL=postgres://u:p@h/db\nMODEL_TEXT_MASKING=false\nWATCH_REPLY=\nexport SKILL_STORE=0\nSIGNED_BUNDLES=\"false\"\r\n");
  writeFileSync(join(fx, "aicos-api"), box("EMAIL_TRIGGER=false", "SECRET=true"));
  writeFileSync(join(fx, "aicos-ui"), box("WATCH_REPLY=0", "ARTIFACT_REVIEW="));
  writeFileSync(join(fx, "df-root"), String(50 * GIB_K));
  writeFileSync(join(fx, "df-app"), String(50 * GIB_K));
  dump();
  deployScript('printf "go-on\\n"');
  mkdirSync(join(fx, "checkout/scripts/deploy-look"));
  for (const f of LISTS) writeFileSync(join(fx, "checkout", f), file(f));
}
/** Puts a small stand-in for scripts/deploy-platform.sh into the checkout the step runs in. It answers only to the one read-only call. */
function deployScript(body) {
  mkdirSync(join(fx, "checkout/scripts"), { recursive: true });
  writeFileSync(join(fx, "checkout/scripts/deploy-platform.sh"), `echo "deploy script LEAK" >&2\n[ "$#" = 2 ] && [ "$1" = --look-api-override ] && [ "$2" = /opt/braavolabs ] || exit 1\n${body}\n`);
}
/** Runs the shipped step. Returns the public log (stdout and stderr together), the exit code and the job summary. */
function look({ step = STEP, env = {} } = {}) {
  const run = mkdtempSync(join(tmp, "run-"));
  writeFileSync(join(run, "step.sh"), step);
  writeFileSync(join(run, "summary"), "");
  const r = spawnSync("bash", ["-c", 'exec bash --noprofile --norc -eo pipefail "$1" 2>&1', "x", join(run, "step.sh")], {
    encoding: "utf8", cwd: join(fx, "checkout"),
    env: {
      PATH: `${shims}:${process.env.PATH}`, HOME: run, RUNNER_TEMP: run, GITHUB_STEP_SUMMARY: join(run, "summary"), PROBE_MODE: "deploy-look",
      DEPLOY_HOST: "host.example", DEPLOY_USER: "deployer", LIGHTSAIL_SSH_KEY: "made-up-key", LIGHTSAIL_KNOWN_HOSTS: "made-up-hosts", ...env,
    },
  });
  const left = readdirSync(run).sort();
  return { out: r.stdout, code: r.status, summary: readFileSync(join(run, "summary"), "utf8"), left };
}
function expectLook(expected, options, note) {
  const r = look(options);
  assert.equal(r.out, expected, note);
  assert.equal(r.code, expected.includes("=stop") ? 1 : 0, note);
  assert.equal(r.summary, "", "nothing in the job summary");
  assert.deepEqual(r.left, ["step.sh", "summary"], "key, host list and raw answer are removed");
}
const swap = (from, to) => {
  assert.equal(STEP.split(from).length, 2, `exactly one place: ${from}`);
  return STEP.replace(from, () => to);
};

const SCHEMA = `
create type company_role as enum ('OWNER', 'ADMIN', 'MEMBER');
create table companies (id text primary key, tenant_id text not null);
create table users (id text primary key, tenant_id text not null);
create table company_members (id text primary key, tenant_id text not null, company_id text not null, user_id text not null, role company_role not null);
create table external_runs (id bigint);
create table activity_log (id bigint);
create table agents (id text primary key, tools jsonb not null default '[]');
create table run_steps (id text primary key, agent_id text);
create table tool_calls (id text primary key, run_step_id text not null, tool_name text not null);
insert into companies values ('c1', 't1'), ('c2', 't1'), ('c3', 't2');
insert into users values ('u1', 't1'), ('u2', 't1'), ('u3', 't2'), ('u4', 't3');
insert into company_members values ('m1', 't1', 'c1', 'u1', 'OWNER'), ('m2', 't1', 'c2', 'u1', 'OWNER'), ('m3', 't1', 'c1', 'u2', 'MEMBER'), ('m4', 't1', 'c2', 'u2', 'ADMIN'), ('m5', 't2', 'c3', 'u3', 'OWNER');
insert into agents values ('a1', '["mcp_crm_find"]'), ('a2', '[]'), ('a3', '{"mcp_crm_find": 1}');
insert into run_steps values ('s1', 'a1'), ('s2', 'a2'), ('s3', 'a3'), ('s4', null);
insert into tool_calls values ('x1', 's1', 'mcp_crm_find'), ('x2', 's2', 'mcpx_other'), ('x3', 's2', 'web_fetch'), ('x4', 's4', 'mcp_crm_find');
`;

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-look-realpg-"));
  pgdata = join(tmp, "pgdata");
  fx = join(tmp, "fx");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories= -c max_prepared_transactions=5 -c fsync=off -c autovacuum=off`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  major = Number(sql("show server_version_num", "postgres").slice(0, 2));
  sql("create role aicos login superuser", "postgres");
  sql("create role aicos_app", "postgres");
  sql("create database aicos_template owner aicos", "postgres");
  sql(`${SCHEMA} do $$ declare t text; begin for t in select tablename from pg_tables where schemaname = 'public' loop execute format('alter table %I owner to aicos', t); end loop; end $$;`, "aicos_template");
  sql("alter default privileges for role aicos in schema public grant select, insert, update, delete on tables to aicos_app; alter default privileges for role aicos in schema public grant usage, select on sequences to aicos_app", "aicos_template");

  shims = join(tmp, "shims");
  mkdirSync(shims);
  const put = (name, body) => { writeFileSync(join(shims, name), "#!/bin/bash\n" + body); chmodSync(join(shims, name), 0o755); };
  // Every shim also talks on stderr, as a real tool might: none of it may reach the log.
  put("ssh", `echo "warning: host.example deployer LEAK" >&2\ncase "\${SSH_MODE:-}" in\n  refused) exit 255 ;;\n  cut) bash -s | head -n 4; exit 255 ;;\n  rc) bash -s; exit 255 ;;\n  raw) cat >/dev/null; cat "$RAW_FILE"; exit 0 ;;\nesac\nexec bash -s\n`);
  put("sudo", `echo "sudo LEAK" >&2\n[ "$1" = -n ] || exit 1\nshift\nexec "$@"\n`);
  put("timeout", `echo "timeout LEAK" >&2\n[ "$1" = -k ] || exit 125\nshift 3\ncase " $* " in *"\${SLOW:-no such command}"*) exit 124 ;; esac\nexec "$@"\n`);
  put("docker", `echo "docker LEAK" >&2
case "$1" in
  ps) cat "${fx}/names" ;;
  inspect) cat "${fx}/$4" ;;
  exec)
    if [ "$2" = -i ]; then
      [ "$3" = -e ] && [ "$5" = aicos-postgres ] && [ "$6" = psql ] || exit 1
      export "$4"; shift 6
      printf '%s\\n' "$PGOPTIONS" >> "${fx}/pgoptions"
      if [ -n "\${PSQL_SAYS+x}" ]; then cat >/dev/null; printf '%s' "$PSQL_SAYS"; exit "\${PSQL_RC:-0}"; fi
      exec "${PGBIN}/psql" -h 127.0.0.1 -p ${port} "$@"
    fi
    [ "$2" = aicos-backup ] && [ "$3" = sh ] && [ "$4" = -c ] || exit 1
    exec sh -c "\${5//\\/backups/${fx.replaceAll("/", "\\/")}/backups}" ;;
  *) exit 1 ;;
esac
`);
  put("cat", `if [ "$1" = /opt/braavolabs/app/.env ]; then exec /bin/cat "${fx}/env"; fi\nexec /bin/cat "$@"\n`);
  put("df", `case "$2" in /) f=df-root ;; /opt/braavolabs) f=df-app ;; *) exit 1 ;; esac\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "/dev/LEAK 999 1 $(/bin/cat "${fx}/$f") 1% /"\n`);
  put("stat", `[ "$1" = -c ] && [ "$2" = "%s %Y" ] || exit 1\nif [ "$(uname)" = Darwin ]; then exec /usr/bin/stat -f "%z %m" "$3"; fi\nexec /usr/bin/stat "$@"\n`);
});
beforeEach(() => {
  if (skipReason) return;
  healthy();
  sql("drop database if exists aicos_prod with (force)", "postgres");
  sql("create database aicos_prod template aicos_template owner aicos", "postgres");
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

// On a server that is neither 16 nor 18 the version row is stop; every other expectation below is for a version that is allowed.
const okVersion = () => (major === 16 || major === 18 ? STEP : swap("in (16, 18)", `in (${major})`));

// ---- the text of the mode (no database needed) ----
const MODE = STEP.slice(STEP.indexOf('elif [[ "$PROBE_MODE" == deploy-look ]]; then'), STEP.indexOf("# backup-health: raw output"));
const REMOTE = MODE.slice(MODE.indexOf("cat <<'REMOTE_LOOK'\n") + "cat <<'REMOTE_LOOK'\n".length,MODE.indexOf("\nREMOTE_LOOK\n"));
const noComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const STATEMENTS = [...REMOTE.matchAll(/^look_db <<'SQL' && (\w+)=(?:go-on|yes)\n([\s\S]*?)\nSQL$/gm)];

test("text: every statement is one select in its own read-only transaction and can only answer go-on or stop", () => {
  assert.deepEqual(STATEMENTS.map((m) => m[1]), ["transactions", "access", "size", "table_rows", "indexes", "role_absent", "default_privileges", "agents_tools", "postgres_version"]);
  assert.equal(REMOTE.split("<<'SQL'").length - 1, STATEMENTS.length);
  for (const [, row, text] of STATEMENTS) {
    assert.match(text, /^begin read only;\n(select case|with given as \()[^;]*then 'go-on' else 'stop' end;\ncommit;$/, row);
    assert.doesNotMatch(text, /\b(insert|update|delete|drop|alter|create|grant|revoke|truncate|copy|set|call|lock|nextval|set_config|pg_terminate_backend|pg_cancel_backend|pg_read_file|dblink)\b/, row);
  }
});

test("text: root runs only six fixed reading commands and the look of the deploy script; no file is written; one print on the server", () => {
  const code = noComments(REMOTE);
  const allowed = [
    "timeout -k 5 20 docker ps --format '{{.Names}}' </dev/null)", "timeout -k 5 20 docker exec -i \\", 'timeout -k 5 20 docker exec "$bk" sh -c \'n=$(ls -1 /backups/aicos_prod_*.sql.gz | sort -r | head -n 1); test -n "$n" && stat -c "%s %Y" "$n"\' </dev/null)',
    'timeout -k 5 20 df -Pk "$place" </dev/null |', 'timeout -k 5 20 cat "$app_root/app/.env" </dev/null |', 'timeout -k 5 20 docker inspect -f \'{{range .Config.Env}}{{json .}}{{"\\n"}}{{end}}\' "$box" </dev/null |',
    'timeout -k 5 90 bash -s -- --look-api-override "$app_root")" || return 1',
  ];
  const calls = [...code.matchAll(/sudo -n (.*)/g)].map((m) => m[1]);
  assert.equal(calls.length, allowed.length);
  for (const [i, call] of calls.entries()) assert.ok(allowed.some((a) => call.startsWith(a)), `call ${i}: ${call}`);
  assert.doesNotMatch(code, /\b(rm|mv|cp|tee|dd|touch|mkdir|mktemp|chmod|chown|curl|wget|ssh|nc|eval|source|echo)\b/);
  const shell = code.replace(/<<'SQL'[\s\S]*?\nSQL$/gm, "").replace(/ awk -v kind[\s\S]*?\}'\n/, "\n").replace("exec 2>/dev/null\n", "");
  assert.doesNotMatch(shell, />/, "no redirection to a file");
  assert.equal((code.match(/^printf /gm) ?? []).length, 1);
  assert.match(code, /^set \+x; set -u; set -o pipefail\nexec 2>\/dev\/null\n/);
});

test("text: the runner prints one file of fixed words, closes stderr, ends before the job summary and uses no input but the mode", () => {
  const runner = noComments(MODE.replace(REMOTE, ""));
  assert.match(runner, /^elif [^\n]*\n\s+exec 2>\/dev\/null\n/);
  assert.equal((runner.match(/\bcat\b/g) ?? []).length, 2, "the look into ssh, the final list into the log");
  const sent = runner.match(/\n\s+\{\n([\s\S]*?)\n\s*\} \| timeout -k 10 300 ssh [^\n]* 'bash -s' > "\$raw_out" \|\| look_rc=\$\?\n/);
  assert.ok(sent, "what is sent goes only into ssh, and its answer only into the private file");
  assert.deepEqual(sent[1].split("\n").map((l) => l.trim()).filter(Boolean), [
    `printf "names='%s'\\nno_zero='%s'\\n" "$look_switches" "$look_no_zero"`, `printf "deploy_b64='%s'\\n" "$(base64 < scripts/deploy-platform.sh | tr -d '\\n')"`, "cat <<'REMOTE_LOOK'", "REMOTE_LOOK",
  ]);
  assert.match(runner, /cat "\$probe_out"\n\s+exit "\$probe_rc"\n/);
  assert.doesNotMatch(runner, /GITHUB_|\btee\b|\becho\b/);
  const prints = [...runner.replace(sent[0], () => "\n").matchAll(/printf (.*)/g)].map((m) => m[1]);
  assert.equal(prints.length, 4);
  const word = prints.filter((p) => p.includes("$check"));
  assert.equal(word.length, 1);
  assert.match(word[0], /^'api_override_check=%s\\n' "\$check" >> "\$probe_out" ;; esac$/);
  for (const p of prints.filter((p) => !word.includes(p))) assert.match(p, /^'%s=(go-on|stop)\\n' "\$label" >> "\$probe_out"/);
  assert.deepEqual([...new Set([...workflow.matchAll(/inputs\.(\w+)/g)].map((m) => m[1]))], ["mode"]);
});

// ---- the switch list against compose, the deploy script and the last live release ----
/** The last live release. When a newer one is live: put its commit here and the names its compose file passes into LIVE_NAMES; its
 *  own switches then leave scripts/deploy-look/switches.txt (one that was turned on there on purpose would otherwise be stop for ever).
 *  By hand, after EVERY live update: no test knows what is live. One below turns red only when the deploy script names a later release
 *  as the one it follows, and that script may itself be behind. */
const LIVE = "ad1952cbcf43c782402ed5fa9409a2fb3406cf8f"; // v0.2.13
const LIVE_NAMES = `
ACCOUNT_CLOSURE AGENT_QUESTION_LIMIT AGENT_QUOTA_ENABLED ALLOWED_ORIGINS ANTHROPIC_API_KEY API_PORT APPLE_ASN_ACCEPTED_ENVIRONMENTS APPLE_BUNDLE_ID APPLE_ISSUER_ID APPLE_KEY_ID
APPLE_PRIVATE_KEY APPLE_SHARED_SECRET APPLE_SIWA_BUNDLE_ID APPLE_WEB_REDIRECT_URI APPLE_WEB_SERVICE_ID APPROVAL_EXPIRY_NOTIFICATIONS APPROVAL_FRAMES APP_URL AUTH_COOKIE_MODE
AWS_ACCESS_KEY_ID AWS_DEFAULT_REGION AWS_SECRET_ACCESS_KEY BACKUP_KEEP_MIN BACKUP_OFFSITE_INTERVAL BACKUP_OFFSITE_TEST_ALARM BACKUP_RETENTION_DAYS BACKUP_S3_BUCKET BACKUP_S3_PREFIX
BACKUP_S3_REGION BING_SITE_VERIFICATION BUDGET_ALERT_DELIVERY BYPASS_BILLING CLAUDE_MODEL CODING_COMPLETION_RECEIPTS COMPUTER_ACTIONS COMPUTER_ASSIGNMENTS COMPUTER_STALL_EVENTS
CONNECTOR_SPEND_TABLE CSP_NONCE_MODE DEPLOY_HEALTH_CORRELATION DESKTOP_NOTIFICATION_ACTIVITY EGRESS_RULES_ENFORCE ENCRYPTION_KEY EXACT_ACTION_APPROVAL EXECUTION_GRANTS EXECUTOR_CONTRACT
EXECUTOR_DISPATCH_KEY EXECUTOR_DISPATCH_KID EXTERNAL_AUTOMATION_HEALTH EXTERNAL_RETRY_STOP GITHUB_CLIENT_ID GITHUB_CLIENT_SECRET GITHUB_MOBILE_CLIENT_ID GITHUB_MOBILE_CLIENT_SECRET
GITHUB_REDIRECT_URI GOAL_REVIEW_DIR GOOGLE_ANDROID_CLIENT_ID GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET GOOGLE_IOS_CLIENT_ID GOOGLE_PLAY_PACKAGE_NAME GOOGLE_PLAY_SERVICE_ACCOUNT_JSON
GOOGLE_PUBSUB_AUDIENCE GOOGLE_PUBSUB_SA_EMAIL GOOGLE_PURCHASE_LINEAGE_ENABLED GOOGLE_REDIRECT_URI GOOGLE_SITE_VERIFICATION GOVERNANCE_SCOPE_STOP GROQ_API_KEY GROQ_TRIAL_MODEL
HEALTH_PROBE_KEY IAP_DELIVERY_MAX_ATTEMPTS IAP_DELIVERY_RELIABILITY_ENABLED IAP_REVERIFY_BATCH IAP_REVERIFY_DRY_RUN IAP_REVERIFY_ENABLED IAP_REVERIFY_INTERVAL_MIN IAP_REVERIFY_SHADOW
IAP_SILENT_RESTORE_ENABLED IMAGE_TAG JOB_ALERTS_ENABLED JOB_STATE_DUAL_WRITE JWT_EXPIRES_IN JWT_REFRESH_EXPIRES_IN JWT_SECRET KNOWLEDGE_SELECTION LICENSE_JWT_SECRET
LICENSE_MACHINE_CHANGES_PER_MONTH LICENSE_TTL_DAYS LINKEDIN_CLIENT_ID LINKEDIN_CLIENT_SECRET LLM_PROVIDER LOG_LEVEL MARKETPLACE_ADMIN_EMAILS MCP_AUTHORITY_READ MCP_RUN_AUTHORITY
MCP_SPEND_PARITY MCP_TOOL_PREFERENCES MEDIA_CALLER_IDENTITY MEMBER_PROVIDER_KEYS MEMORY_CONSENT MEMORY_EDIT_RECOVERY MEMORY_SAVED_EDIT MEMORY_SAVED_READ MILESTONE_EVIDENCE_GATE
N8N_RUN_AUTHORITY NEXT_PUBLIC_SENTRY_DSN NEXT_PUBLIC_UX_AGENTS NEXT_PUBLIC_UX_APPROVALS NEXT_PUBLIC_UX_CODE NEXT_PUBLIC_UX_COMPANY NEXT_PUBLIC_UX_INBOX NEXT_PUBLIC_UX_INTENT
NEXT_PUBLIC_UX_JOBS NEXT_PUBLIC_UX_MODELS NEXT_PUBLIC_UX_WORKSPACE NOTIFICATION_TEST_SEND ORDERED_REVIEW_GATE ORDERED_RULES_READ OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME
OTEL_WORKER_SERVICE_NAME PAIRED_APPROVAL_OUTBOX PAIRED_PHONE_DECISIONS PAIRED_PHONE_STOP PAIRED_PIPELINE_TASKS PAIRED_PRIVATE_PUSH PAIRING_DATABASE_URL PAIRING_PASSWORD_SESSIONS
PENDING_ADVISORY_READ PLAYBOOK_CAPTURE POSTGRES_PASSWORD PROVIDER_SPEND_CAP REDIS_PASSWORD RELAY_SEALED_ENVELOPE REVENUECAT_WEBHOOK_SECRET RLS_BIND_SYSTEM_SCOPE RUNTIME_DATABASE_URL
RUN_BUDGET_SOURCE RUN_COST_ATTRIBUTION RUN_COST_CONSENT RUN_EXECUTION_HOST RUN_LOOP_BUDGET RUN_MAX_AGENT_MESSAGES RUN_MAX_TURNS RUN_RECEIPT_USAGE RUN_TASK_EFFECTS RUN_TOOL_LOOP
RUN_WORKER_CONCURRENCY RUN_WORKER_DRAIN_TIMEOUT_MS SCHEDULE_FAILURE_POLICY SENDGRID_API_KEY SENDGRID_FROM_EMAIL SENTRY_DSN SENTRY_RELEASE SENTRY_TRACES_SAMPLE_RATE SKILL_INSTALL_AUTHORITY
SLACK_APP_ID SLACK_CLIENT_ID SLACK_CLIENT_SECRET SLACK_CUSTOMER_OAUTH SLACK_INSTALL_KEY SLACK_SIGNING_SECRET SOURCE_INTAKE_AUTH STEP_APPROVAL_GATE STRIPE_BUSINESS_PRICE_ID
STRIPE_BUSINESS_YEARLY_PRICE_ID STRIPE_CREATOR_PRICE_ID STRIPE_CREATOR_YEARLY_PRICE_ID STRIPE_ENTERPRISE_PRICE_ID STRIPE_PRO_PRICE_ID STRIPE_PRO_YEARLY_PRICE_ID STRIPE_SECRET_KEY
STRIPE_WEBHOOK_SECRET TEAM_APPROVAL_DEFAULTS TELEGRAM_BOT_ID TELEGRAM_CHANNEL TELEGRAM_WEBHOOK_SECRET TELEMETRY_OPT_IN TENANT_CONTEXT_FAIL_CLOSED TENANT_REPOS_ENABLED TIKTOK_CLIENT_KEY
TIKTOK_CLIENT_SECRET TRIGGER_ORIGIN_GATE TRUST_PROXY_HOPS UI_PORT UI_SENTRY_DSN WATCH_DECISIONS WORK_SESSIONS YANDEX_VERIFICATION`.trim().split(/\s+/);
/** Every other newly passed name, whatever its default is. Each needs a reason why it is no switch. */
const NOT_A_SWITCH = {
  OWNER_DATABASE_URL: "the address of the owner of the schema, not an on/off switch; empty keeps the address of today",
  TELEGRAM_BOT_USERNAME: "the public name of the bot, used only with TELEGRAM_CHANNEL",
  TEAM_SEAT_MONTHLY_USD: "a price that is only shown, used only with TEAM_SEATS",
  TEAM_SINGLE_SEAT_SINCE: "a date, used only with TEAM_SEATS",
  TEAM_SEATS_REVIEW_TENANTS: "workspace ids, used only with TEAM_SEATS",
  EMAIL_PROVIDER: "a name; empty keeps the mail service of today",
  EMAIL_API_KEY: "a key, used only with another EMAIL_PROVIDER",
  ACCOUNT_MAIL_PROVIDER: "a name; empty keeps the mail service of today",
  ACCOUNT_MAIL_GOOGLE_KEY: "a key, used only with ACCOUNT_MAIL_PROVIDER",
  ACCOUNT_MAIL_GOOGLE_USER: "an address, used only with ACCOUNT_MAIL_PROVIDER",
  ACCOUNT_MAIL_GOOGLE_FROM: "an address, used only with ACCOUNT_MAIL_PROVIDER",
  ACCOUNT_MAIL_DAILY_CAP: "a number, used only with ACCOUNT_MAIL_PROVIDER",
  ERASURE_LEDGER_PATH: "the path of a file; empty keeps the deletions in the database only, as today",
  APPLE_SIWA_TEAM_ID: "a public id, used only when an account is deleted",
  APPLE_SIWA_KEY_ID: "the name of the key below",
  APPLE_SIWA_PRIVATE_KEY: "a key, used only to end Sign in with Apple of a deleted account",
  SKILL_REGISTRY_ROTATION: "a public, signed statement; empty until the registry key is changed",
  APPLE_NOTIFY_MAX_AGE_HOURS: "a number; 168 is what the API takes without it",
  APPLE_APP_APPLE_ID: "a public id; empty checks nothing, as today",
};
/** In the list although the default is not false or 0: only empty is off there. The value is the default in compose. */
const EMPTY_ONLY = { MILESTONE_EVIDENCE_DIR: "/dev/null" };
/** The same, off by a word of its own. The API refuses false and 0 for such a name, so the look lets only empty through; the word itself
 *  is stop too: such a name is left out of the .env file until the update is through. */
const OFF_BY_A_WORD = { APPLE_NOTIFY_SOURCE_IP_MODE: "off" };
const OTHER_DEFAULT = { ...EMPTY_ONLY, ...OFF_BY_A_WORD };
/** Every name a compose file takes from the .env file, with its default (undefined: none). $${X} belongs to a shell in a container. */
const passed = (compose) => [...compose.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").matchAll(/(?<!\$)\$(?:\{([A-Z0-9_]+)(?::?-([^{}$]*)|:?\?)?|([A-Z][A-Z0-9_]*))/g)].map((m) => ({ name: m[1] ?? m[3], off: m[2] }));
/** What is wrong with the list: new switches it misses, and names in it that are no new switch. */
function listFaults(list, compose, deploy) {
  const now = passed(compose);
  const read = [...deploy.matchAll(/"\$\(env_file_value ([A-Z0-9_]+)\)"/g)].map((m) => m[1]);
  const fresh = [...now.map((p) => p.name), ...read].filter((n) => !LIVE_NAMES.includes(n));
  return {
    missing: [...new Set(fresh)].filter((n) => !list.includes(n) && !Object.hasOwn(NOT_A_SWITCH, n)),
    extra: list.filter((n) => LIVE_NAMES.includes(n) || Object.hasOwn(NOT_A_SWITCH, n) || !(read.includes(n) || (now.some((p) => p.name === n) && now.filter((p) => p.name === n).every((p) => Object.hasOwn(OTHER_DEFAULT, n) ? p.off === OTHER_DEFAULT[n] : p.off === "false" || p.off === "0")))),
    stale: Object.keys(NOT_A_SWITCH).filter((n) => !fresh.includes(n)),
  };
}

test("text: every on/off switch that compose or the deploy script reads now and the last live release did not is in the list, and nothing else", () => {
  const compose = file("ENV/compose.prod.yaml"), deploy = file("scripts/deploy-platform.sh");
  assert.deepEqual(listFaults(NAMES_LIST, compose, deploy), { missing: [], extra: [], stale: [] }, "missing: a new switch goes into scripts/deploy-look/switches.txt, any other new name into NOT_A_SWITCH with a reason. extra: a name in that file must be new and have the default false or 0; a switch that is off by another word needs its own rule in the look first (see OTHER_DEFAULT)");
  assert.equal(new Set(NAMES_LIST).size, NAMES_LIST.length);
  // The count is taken from the list itself, right before the call: two branches that each add a switch merge without a wrong number.
  assert.ok(REMOTE.includes('\nset -- $names\nlook_env "$#" "$names" api ui && switches=go-on\n'), "the workflow counts its own list");
  const counted = spawnSync("bash", ["-c", `set -u\nnames='${lookNames(file(LISTS[0]))[1].trimEnd()}'\nset -- $names\nprintf '%s' "$#"`], { encoding: "utf8" });
  assert.equal(counted.stdout, String(NAMES_LIST.length), "the shell counts every name of the list");
  assert.doesNotMatch(REMOTE, /\b(names|no_zero)=/, "the only lists are the files");
  // The check itself: it sees a forgotten switch in every form, and a name that is no longer passed.
  for (const n of ["TEAM_SEATS", "SEPARATE_WORKER", "WATCH_APPROVALS"]) assert.deepEqual(listFaults(NAMES_LIST.filter((x) => x !== n), compose, deploy).missing, [n]);
  for (const form of ["${BRAND_NEW:-false}", "${BRAND_NEW:-true}", "${BRAND_NEW-0}", "${BRAND_NEW:-}", "${BRAND_NEW}", "$BRAND_NEW", "${BRAND_NEW:-shadow}", '"${BRAND_NEW:-1}"',
    "${BRAND_NEW:-observe}", "${BRAND_NEW:-legacy}", "${BRAND_NEW:-audit}", "${BRAND_NEW-none}", "${BRAND_NEW:-any other word}", "${BRAND_NEW:-60}", "${BRAND_NEW:-${API_PORT:-observe}}", "${BRAND_NEW:?needed}"]) {
    assert.deepEqual(listFaults(NAMES_LIST, `${compose}\n      OTHER_NAME: ${form}\n`, deploy).missing, ["BRAND_NEW"], form);
  }
  // A name handed over without ${...} would not be seen above, so these two forms are not used.
  assert.doesNotMatch(compose, /^\s+env_file:/m);
  assert.doesNotMatch(compose, /^\s+(- ["']?[A-Z][A-Z0-9_]+["']?|[A-Z][A-Z0-9_]+:)\s*(#.*)?$/m);
  assert.deepEqual(listFaults([...NAMES_LIST, "GONE_SWITCH", "BYPASS_BILLING"], compose, deploy).extra, ["GONE_SWITCH", "BYPASS_BILLING"]);
});

/** The runner's own reader of a list, as shipped: its exit code and what it hands on for this text (null: no file). */
function lookNames(text, awk = "awk") {
  const reader = MODE.match(/^ *look_names\(\) \{\n[\s\S]*?\n *\}\n/m)[0].replace("LC_ALL=C awk", () => `LC_ALL=C ${awk}`);
  const dir = mkdtempSync(join(tmpdir(), "braavo-look-names-"));
  try {
    if (text !== null) writeFileSync(join(dir, "list"), text);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\n${reader}look_names "$1" 2>/dev/null`, "x", join(dir, "list")], { cwd: dir, encoding: "utf8" });
    assert.deepEqual(readdirSync(dir), text === null ? [] : ["list"], "nothing of the list was run");
    return [r.status, r.stdout];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const lines = (...names) => names.join("\n") + "\n";
/** Lists the runner must refuse as a whole. */
const BAD_LISTS = {
  "a double name": lines("ALPHA", "BETA", "BETA"), "an unsorted list": lines("BETA", "ALPHA"), "two names in one line": lines("ALPHA BETA"),
  "an empty line": lines("ALPHA", "", "BETA"), "an empty file": "", "only a line end": "\n", "a comment": lines("# ALPHA", "BETA"), "Windows line ends": "ALPHA\r\nBETA\r\n",
  "a small letter": lines("ALPHa"), "a digit first": lines("1ALPHA"), "a space behind": lines("ALPHA "), "a value": lines("ALPHA=true"), "a conflict mark": lines("<<<<<<< HEAD", "ALPHA"),
  "a quote": lines("ALPHA'; touch ran; '"), "a double quote": lines('ALPHA"'), "a command": lines("ALPHA$(touch ran)"), "backticks": lines("ALPHA`touch ran`"), "a semicolon": lines("ALPHA;touch"),
  "a zero byte": "ALPHA\0;touch ran\n", "a variable": lines("ALPHA$HOME"), "a star": lines("ALPHA*"), "a backslash": lines("ALPHA\\"), "a pipe": lines("ALPHA|BETA"), "no ASCII": lines("ALPHA\u00c4"), "bad in the last line": lines("ALPHA", "BETA", "GAMMA&"),
};

test("text: both name files hold one plain name per line, sorted, none twice; the reader hands on exactly them", () => {
  for (const [i, list] of [NAMES_LIST, NO_ZERO].entries()) {
    assert.equal(file(LISTS[i]), lines(...[...new Set(list)].sort()), `${LISTS[i]}: one name per line, sorted (LC_ALL=C sort -u), a line end at the end`);
    for (const awk of ["awk", "mawk", "gawk"].filter((a) => which(a))) assert.deepEqual(lookNames(file(LISTS[i]), awk), [0, list.join(" ") + "\n"], `${LISTS[i]} ${awk}`);
  }
  assert.deepEqual(NO_ZERO.filter((n) => !NAMES_LIST.includes(n)), []);
});

test("text: a list with a double, unsorted or unplain line is refused as a whole, and nothing in it is run", () => {
  for (const awk of ["awk", "mawk", "gawk"].filter((a) => which(a))) {
    for (const [note, text] of Object.entries(BAD_LISTS)) assert.deepEqual(lookNames(text, awk), [1, ""], `${awk}: ${note}`);
    const [code, said] = lookNames(null, awk); // the number differs between the awks
    assert.ok(code > 0 && said === "", `${awk}: no file`);
    assert.deepEqual(lookNames("ALPHA\nALPHA_B\nBETA2\nINF\nNAN\n", awk), [0, "ALPHA ALPHA_B BETA2 INF NAN\n"], awk);
  }
});

test("text: LIVE_NAMES is what the compose file of the last live release passes", () => {
  const r = spawnSync("git", ["show", `${LIVE}:ENV/compose.prod.yaml`], { cwd: ROOT, encoding: "utf8" });
  assert.equal(r.status, 0, `the live commit ${LIVE} is not in this clone, so nothing can be compared: the CI job needs fetch-depth: 0`);
  assert.deepEqual([...LIVE_NAMES].sort(), [...new Set(passed(r.stdout).map((p) => p.name))].sort());
});

test("text: the look compares with no release older than the one the deploy script follows", () => {
  const followed = [...file("scripts/deploy-platform.sh").matchAll(/^readonly REVIEWED_\w*PREVIOUS_RELEASE='([0-9a-f]{40})'$/gm)].map((m) => m[1]);
  assert.ok(followed.length >= 6, "the releases the deploy script follows were not found");
  for (const commit of followed) {
    const r = spawnSync("git", ["merge-base", "--is-ancestor", commit, LIVE], { cwd: ROOT, encoding: "utf8" });
    assert.equal(r.status, 0, `the deploy script follows ${commit}, which is later than LIVE: move LIVE, LIVE_NAMES and scripts/deploy-look/ ${r.stderr}`);
  }
});

test("text: 0 counts as off only where the API and the deploy script accept it", () => {
  const refused = [...file("packages/api/src/config/env.ts").matchAll(/^\s+([A-Z0-9_]+): z\.enum\(\[([^\]]*)\]\)/gm)].filter((m) => !m[2].includes('"0"')).map((m) => m[1]);
  assert.deepEqual([...NO_ZERO].sort(), [...NAMES_LIST.filter((n) => refused.includes(n)), "SEPARATE_WORKER"].sort());
  assert.match(file("scripts/deploy-platform.sh"), /value="\$\(env_file_value SEPARATE_WORKER\)"\n\s+case "\$value" in\n\s+''\|false\) return 0 ;;/);
});

test("text: the .env filter answers the same in every awk of this machine (awk, mawk, gawk)", (t) => {
  const filter = `names='${NAMES_LIST.join(" ")}'\nno_zero='${NO_ZERO.join(" ")}'\n` + REMOTE.slice(REMOTE.indexOf("all_off() {"), REMOTE.indexOf("# look_env COUNT")) + `\nall_off "$1" ${NAMES_LIST.length} "$names"\n`;
  const long = `JSON='{"key": "${"abc\\n".repeat(2000)}"}'`;
  const cases = [
    ["file", "A=1\nMODEL_TEXT_MASKING=false\nWATCH_REPLY=\"0\"\r\nRUN_BUDGET_SOURCE=''\n", 0], ["file", `${long}\nA=1\n`, 0], ["file", "\ufeffMODEL_TEXT_MASKING=false\n", 0], ["file", "", 1],
    ["file", "\ufeffMODEL_TEXT_MASKING=true\n", 1], ["file", "RUN_SINGLE_OWNER=0\n", 1], ["file", "APPLE_NOTIFY_SOURCE_IP_MODE=false\n", 1], ["file", "APPLE_NOTIFY_SOURCE_IP_MODE=\n", 0], ["file", "A='x\ny'\n", 1], ["file", 'A="x\\\\"\n# " WATCH_REPLY=true\n', 1], ["file", "A=\u00a0\"x\ny\"\n", 1],
    ["box", '"MODEL_TEXT_MASKING=0"\n"WATCH_REPLY="\n"PATH=/bin"\n', 0], ["box", '"MODEL_TEXT_MASKING=true"\n', 1], ["box", '"SEPARATE_WORKER=0"\n', 1],
  ];
  const awks = ["awk", "mawk", "gawk"].filter((a) => which(a));
  t.diagnostic("checked with: " + awks.join(", "));
  assert.ok(awks.includes("awk"));
  for (const awk of awks) for (const [kind, input, code] of cases) {
    const r = spawnSync("bash", ["-c", "set -u -o pipefail; export LC_ALL=C\n" + filter.replace(" awk -v kind", ` ${awk} -v kind`), "x", kind], { input, encoding: "utf8" });
    assert.deepEqual([r.status, r.stdout, r.stderr], [code, "", ""], `${awk} ${kind} ${JSON.stringify(input.slice(0, 60))}`);
  }
  // The count comes from the list, so an empty list would agree with itself: it is refused on its own.
  const none = spawnSync("bash", ["-c", "set -u -o pipefail; export LC_ALL=C\n" + filter.replace(/\nall_off "\$1" .*\n$/, '\nall_off file 0 ""\n')], { input: "A=1\n", encoding: "utf8" });
  assert.deepEqual([none.status, none.stdout, none.stderr], [1, "", ""], "an empty list is no go-on");
});

test("text: the tables and columns it reads are those of the schema", () => {
  const models = readFileSync(join(ROOT, "packages/db/prisma/schema.prisma"), "utf8").split(/\n(?=model )/).map((m) => m.split("\n}")[0]);
  const want = { companies: ["tenant_id"], users: ["tenant_id"], company_members: ["tenant_id", "company_id", "user_id"], external_runs: [], activity_log: [], tool_calls: ["run_step_id", "tool_name"], run_steps: ["agent_id"], agents: [] };
  assert.deepEqual([...new Set([...REMOTE.matchAll(/public\.(\w+)/g)].map((m) => m[1]))].sort(), Object.keys(want).sort());
  for (const [table, columns] of Object.entries(want)) {
    const model = models.find((m) => m.includes(`@@map("${table}")`));
    assert.ok(model, table);
    for (const c of columns) assert.ok(model.includes(`@map("${c}")`), `${table}.${c}`);
  }
});

// ---- the mode as shipped ----
test("a healthy server: twelve rows go-on, exit 0, nothing else in the log or the summary", T, () => {
  expectLook(log(), { step: okVersion() });
  const options = readFileSync(join(fx, "pgoptions"), "utf8").trim().split("\n");
  assert.equal(options.length, 9, "nine database rows, nine separate calls");
  for (const o of options) for (const need of ["default_transaction_read_only=on", "statement_timeout=10000", "lock_timeout=2000", "idle_in_transaction_session_timeout=5000", "row_security=off"]) assert.ok(o.includes(need), need);
});

test("postgres_version: the shipped list is 16 and 18, any other server is stop", T, () => {
  expectLook(major === 16 || major === 18 ? log() : log("postgres_version"));
  expectLook(log("postgres_version"), { step: swap("in (16, 18)", "in (15, 17, 19)".replace(String(major), "14")) });
});

test("access: each of the three questions alone gives stop; an empty database is stop", T, () => {
  const step = okVersion();
  const cases = {
    "a company without an owner": "update company_members set role = 'ADMIN' where id = 'm5'",
    "an owner row that carries another account": "update company_members set tenant_id = 't9' where id = 'm5'",
    "a person misses one of two companies": "delete from company_members where id = 'm4'",
    "a person is left without any company": "delete from company_members where user_id = 'u2'",
    "no company at all": "delete from companies; delete from company_members",
    "nobody at all": "delete from users; delete from company_members; delete from companies",
    "the table is missing": "drop table company_members",
    "row security would filter the answer": "alter table companies enable row level security; alter table companies force row level security; alter role aicos nosuperuser; grant pg_read_all_stats to aicos",
  };
  try {
    for (const [note, change] of Object.entries(cases)) {
      sql("drop database aicos_prod with (force)", "postgres");
      sql("create database aicos_prod template aicos_template owner aicos", "postgres");
      sql(change);
      expectLook(log("access"), { step }, note);
    }
  } finally {
    sql("alter role aicos superuser; revoke pg_read_all_stats from aicos", "postgres");
  }
});

test("size: at the limit go-on, one byte over stop", T, () => {
  const step = okVersion();
  assert.ok(step.includes("<= 1600::bigint * 1048576"));
  const now = Number(sql("select pg_database_size('aicos_prod')", "postgres"));
  expectLook(log("size"), { step: step.replace("1600::bigint * 1048576", String(now - 1048576)) });
  expectLook(log(), { step: step.replace("1600::bigint * 1048576", String(now + 1048576)) });
});

for (const table of ["external_runs", "activity_log"]) {
  test(`table_rows: 999,999 rows of ${table} go-on, one million stop`, T, () => {
    sql(`insert into ${table} select generate_series(1, 999999)`);
    expectLook(log(), { step: okVersion() });
    sql(`insert into ${table} values (0)`);
    expectLook(log("table_rows"), { step: okVersion() });
  });
}

test("transactions: open for more than 3 s, prepared, or a role that cannot see others: stop; after the end go-on", T, async () => {
  const step = okVersion();
  const other = spawn(pg("psql"), conn("aicos_prod"), { stdio: ["pipe", "pipe", "ignore"] });
  // Ended in every case: a psql that stays behind after a failed comparison keeps this file, and with it the CI job, open for ever.
  try {
    other.stdin.write("begin;\nselect 'open';\n");
    await new Promise((done) => other.stdout.once("data", done));
    await new Promise((done) => setTimeout(done, 3500));
    expectLook(log("transactions"), { step }, "open");
  } finally {
    const ended = new Promise((done) => other.once("close", done));
    other.stdin.end("rollback;\n");
    await ended;
  }
  expectLook(log(), { step }, "ended");
  sql("begin; insert into users values ('u9', 't9'); prepare transaction 'p1'");
  try { expectLook(log("transactions"), { step }, "prepared"); } finally { sql("rollback prepared 'p1'"); }
  sql("alter role aicos nosuperuser", "postgres");
  try { expectLook(log("transactions"), { step }, "blind role"); } finally { sql("alter role aicos superuser", "postgres"); }
});

test("indexes: one invalid index is stop", T, () => {
  sql("insert into external_runs values (1), (1)");
  const r = spawnSync(pg("psql"), [...conn("aicos_prod"), "-c", "create unique index concurrently broken on external_runs (id)"], { encoding: "utf8" });
  assert.notEqual(r.status, 0, "the build fails and leaves an invalid index");
  expectLook(log("indexes"), { step: okVersion() });
});

test("pairing_role: the role exists: stop", T, () => {
  sql("create role aicos_pairing", "postgres");
  try { expectLook(log("pairing_role"), { step: okVersion() }); } finally { sql("drop role aicos_pairing", "postgres"); }
});

test("default_privileges: one missing right, or rights of another creator or for another role, is stop", T, () => {
  const step = okVersion();
  const base = "alter default privileges for role aicos in schema public";
  sql(`${base} revoke delete on tables from aicos_app`);
  expectLook(log("default_privileges"), { step }, "tables");
  sql(`${base} grant delete on tables to aicos_app; ${base} revoke usage on sequences from aicos_app`);
  expectLook(log("default_privileges"), { step }, "sequences");
  sql(`${base} revoke all on tables from aicos_app; ${base} revoke all on sequences from aicos_app; ${base} grant all on tables to public; ${base} grant all on sequences to public`);
  sql("alter default privileges for role postgres in schema public grant all on tables to aicos_app; alter default privileges for role postgres in schema public grant all on sequences to aicos_app");
  expectLook(log("default_privileges"), { step }, "other creator");
});

test("agents_tools: a recorded connector call by an agent that does not name the tool is stop", T, () => {
  const step = okVersion();
  for (const [note, change] of Object.entries({
    "not listed": "insert into tool_calls values ('y', 's2', 'mcp_crm_find')",
    "another tool listed": "insert into tool_calls values ('y', 's1', 'mcp_crm_delete')",
    "a list that is not an array": "insert into tool_calls values ('y', 's3', 'mcp_crm_find')",
    "a list the new version refuses for its length": "update agents set tools = (select jsonb_agg('t' || g) || '[\"mcp_crm_find\"]' from generate_series(1, 200) g) where id = 'a1'",
  })) {
    sql("delete from tool_calls where id = 'y'");
    sql(change);
    expectLook(log("agents_tools"), { step }, note);
  }
});

test("disk_and_dump: age, size and free disk at their edges; a missing dump, container or answer is stop", T, () => {
  const step = okVersion();
  const stop = (note, change) => { healthy(); change(); expectLook(log("disk_and_dump"), { step }, note); };
  const go = (note, change) => { healthy(); change(); expectLook(log(), { step }, note); };
  go("23.9 hours", () => dump({ hours: 23.9 }));
  stop("24 hours", () => dump({ hours: 24 }));
  stop("a time in the future", () => dump({ hours: -1 }));
  stop("the newest name counts, not an older good one", () => dump({ name: "aicos_prod_20261223T000000Z.sql.gz", hours: 30 }));
  stop("1024 bytes", () => dump({ bytes: 1024 }));
  stop("no dump", () => rmSync(join(fx, "backups", DUMP)));
  go("exactly 1 GiB free", () => writeFileSync(join(fx, "df-root"), String(GIB_K)));
  stop("under 1 GiB on /", () => writeFileSync(join(fx, "df-root"), String(GIB_K - 1)));
  stop("under 1 GiB on the release folder", () => writeFileSync(join(fx, "df-app"), String(GIB_K - 1)));
  stop("no number from df", () => writeFileSync(join(fx, "df-app"), "-"));
  stop("two backup containers", () => writeFileSync(join(fx, "names"), NAMES + "old-backup\n"));
  // three times the dump: 400 MiB need 1200 MiB (the file is not written, only its size is claimed)
  const big = step.replace('stat -c "%s %Y" "$n"', 'echo "419430400 $(date +%s)"');
  assert.notEqual(big, step);
  healthy(); writeFileSync(join(fx, "df-app"), String(1200 * 1024));
  expectLook(log(), { step: big }, "exactly three dumps");
  writeFileSync(join(fx, "df-app"), String(1200 * 1024 - 1));
  expectLook(log("disk_and_dump"), { step: big }, "less than three dumps");
});

test("switches: on, or anything but a plain off, in the .env file or in a container is stop", T, () => {
  const step = okVersion();
  const env = readFileSync(join(fx, "env"), "utf8");
  for (const line of ["MODEL_TEXT_MASKING=true", "TEAM_SEATS=true", "SEPARATE_WORKER=true","HOSTED_USAGE_METER=1", "WATCH_REPLY=\"true\"", "export  WATCH_REPLY = true", "WATCH_REPLY: true", "\u00a0WATCH_REPLY=true",
    "WATCH_REPLY=${OTHER}", "WATCH_REPLY=TRUE", "WATCH_REPLY=falsetrue", "WATCH_REPLY", "A=1; WATCH_REPLY=true", "WATCH_REPLY=false\nWATCH_REPLY=true",
    "SIGN_OUT_EVERYWHERE=true", "WATCH_REPLY=false 0"]) {
    writeFileSync(join(fx, "env"), `${env}${line}\n`);
    expectLook(log("switches"), { step }, line);
  }
  for (const line of ["XWATCH_REPLY=true", "WATCH_REPLY_X=true", "  # WATCH_REPLY=true", "WATCH_REPLY='false'", "WATCH_REPLY = 0"]) {
    writeFileSync(join(fx, "env"), `${env}${line}\n`);
    expectLook(log(), { step }, line);
  }
  // What the last live release passed already is no news: such a switch may have been turned on there on purpose.
  writeFileSync(join(fx, "env"), `${env}WATCH_DECISIONS=true\nEXACT_ACTION_APPROVAL=true\nMARKETPLACE_ADMIN_EMAILS=a@example.test\n`);
  expectLook(log(), { step }, "a switch of the last live release");
  writeFileSync(join(fx, "env"), `\ufeffWATCH_REPLY=true\n${env}`);
  expectLook(log("switches"), { step }, "behind a byte order mark");
  // Without a readable .env file or without exactly one api container the pairing address is not known either.
  for (const [note, change] of Object.entries({
    "empty .env": () => writeFileSync(join(fx, "env"), ""),
    "no .env": () => rmSync(join(fx, "env")),
    "two api containers": () => writeFileSync(join(fx, "names"), NAMES + "new-api-1\n"),
  })) {
    healthy(); change();
    expectLook(log("pairing_role", "switches"), { step }, note);
  }
  for (const [note, change] of Object.entries({
    "on in the api container": () => writeFileSync(join(fx, "aicos-api"), box("EMAIL_TRIGGER=true")),
    "on in the ui container": () => writeFileSync(join(fx, "aicos-ui"), box("WATCH_REPLY=1")),
    "a value with a line break": () => writeFileSync(join(fx, "aicos-api"), box("EMAIL_TRIGGER=false\n")),
    "no answer about the ui container": () => rmSync(join(fx, "aicos-ui")),
    "0 in the api container for a switch that does not know 0": () => writeFileSync(join(fx, "aicos-api"), box("RUN_SINGLE_OWNER=0")),
  })) {
    healthy(); change();
    expectLook(log("switches"), { step }, note);
  }
});

test("switches: a name file that is missing or not in order is stop, and nothing of it is run or printed", T, () => {
  const step = okVersion();
  for (const f of LISTS) {
    // One of each kind end to end; every other form goes through the same reader in the text test above.
    for (const note of ["a double name", "an unsorted list", "a quote", "a command", "bad in the last line"]) {
      const text = BAD_LISTS[note];
      healthy();
      writeFileSync(join(fx, "checkout", f), text);
      expectLook(log("switches"), { step }, `${f}: ${note}`);
      assert.deepEqual(readdirSync(join(fx, "checkout")), ["scripts"], `${f}: ${note}`);
    }
    healthy();
    rmSync(join(fx, "checkout", f));
    expectLook(log("switches"), { step }, `${f}: missing`);
  }
  // The names really come from the file: a switch that is on is seen exactly while its name stands there.
  healthy();
  writeFileSync(join(fx, "aicos-api"), box("WATCH_REPLY=true"));
  expectLook(log("switches"), { step }, "in the list");
  writeFileSync(join(fx, "checkout", LISTS[0]), lines(...NAMES_LIST.filter((n) => n !== "WATCH_REPLY")));
  expectLook(log(), { step }, "not in the list");
});

test("switches: 0 is stop where the API or the deploy script refuses it, empty and false are go-on", T, () => {
  const step = okVersion();
  const env = readFileSync(join(fx, "env"), "utf8");
  assert.ok(NO_ZERO.length >= 10, "the exact list is compared with the API and the deploy script in the text test above");
  for (const n of NO_ZERO) for (const line of [`${n}=0`, `${n}="0"`]) {
    writeFileSync(join(fx, "env"), `${env}${line}\n`);
    expectLook(log("switches"), { step }, line);
  }
  const takesFalse = NO_ZERO.filter((n) => !Object.hasOwn(OFF_BY_A_WORD, n)); // the others: the test of the switches off by a word, below
  writeFileSync(join(fx, "env"), env + takesFalse.map((n) => `${n}=false\n${n}=\n${n}="false"\nexport ${n} = ''\n`).join(""));
  writeFileSync(join(fx, "aicos-api"), box(...takesFalse.map((n) => `${n}=false`), `${takesFalse[0]}=`));
  expectLook(log(), { step }, "empty and false");
});

test("switches: a filled list of administrators or a set folder of goal reviews or stage evidence is stop, empty is go-on", T, () => {
  const step = okVersion();
  // The rule of the look for names where only empty is off. Two of the three were passed by the last live release already and are no
  // longer in the shipped list; the rule still knows them.
  writeFileSync(join(fx, "checkout", LISTS[0]), lines(...[...NAMES_LIST, "GOAL_REVIEW_DIR", "MARKETPLACE_ADMIN_EMAILS"].sort()));
  const env = readFileSync(join(fx, "env"), "utf8");
  for (const line of ["MARKETPLACE_ADMIN_EMAILS=leak@example.test", 'MARKETPLACE_ADMIN_EMAILS="a@example.test, b@example.test"', "MARKETPLACE_ADMIN_EMAILS=false", "MARKETPLACE_ADMIN_EMAILS=0",
    "GOAL_REVIEW_DIR=/srv/reviews", "GOAL_REVIEW_DIR=false", "MILESTONE_EVIDENCE_DIR=/srv/stages", "MILESTONE_EVIDENCE_DIR=0"]) {
    writeFileSync(join(fx, "env"), `${env}${line}\n`);
    expectLook(log("switches"), { step }, line);
  }
  writeFileSync(join(fx, "env"), `${env}MARKETPLACE_ADMIN_EMAILS=\nMARKETPLACE_ADMIN_EMAILS=""\nGOAL_REVIEW_DIR=\nMILESTONE_EVIDENCE_DIR=\n`);
  writeFileSync(join(fx, "aicos-api"), box("MARKETPLACE_ADMIN_EMAILS="));
  expectLook(log(), { step }, "empty");
  writeFileSync(join(fx, "aicos-api"), box("MARKETPLACE_ADMIN_EMAILS=leak@example.test"));
  expectLook(log("switches"), { step }, "in the api container");
});

test("switches: a switch that is off by a word of its own is go-on only when it is left out", T, () => {
  const step = okVersion();
  const env = readFileSync(join(fx, "env"), "utf8");
  for (const n of Object.keys(OFF_BY_A_WORD)) {
    for (const value of [OFF_BY_A_WORD[n], "log", "enforce", "0", "true", "false", '"false"']) {
      writeFileSync(join(fx, "env"), `${env}${n}=${value}\n`);
      expectLook(log("switches"), { step }, `${n}=${value}`);
    }
    writeFileSync(join(fx, "env"), `${env}${n}=\n`);
    expectLook(log(), { step }, `${n} empty`);
    writeFileSync(join(fx, "aicos-api"), box(`${n}=false`));
    expectLook(log("switches"), { step }, `${n}=false in the api container`);
    writeFileSync(join(fx, "aicos-api"), box(`${n}=`));
    expectLook(log(), { step }, `${n} empty in the api container`);
  }
});

test("switches: a quoted .env value that does not end on its own line is stop, whatever its name; one-line values are not", T, () => {
  const step = okVersion();
  const env = readFileSync(join(fx, "env"), "utf8");
  // What the rule is for: here line three looks like a comment and ends the value of A, then the switch is on.
  for (const text of ['WATCH_REPLY="false', "WATCH_REPLY=\"false'", 'A="x\n# " WATCH_REPLY=true', "A='x\ny'", 'export A = "x\ny"', 'A: "x\ny"', 'A="x\\"\ny"', 'A="x\\\\"\n# " WATCH_REPLY=true', 'A="x" B="y\nz"', 'A="', 'A=\u00a0"x\ny"', 'A=\f"x\ny"', '#c\n A="x']) {
    writeFileSync(join(fx, "env"), `${env}${text}\n`);
    expectLook(log("pairing_role", "switches"), { step }, JSON.stringify(text));
  }
  const fine = ['A="x y"', "A='x'", 'KEY="-----BEGIN KEY-----\\nabc=\\n-----END KEY-----\\n"', "JSON='{\"a\": \"b\\n\", \"c\": 1}'", 'JSON="{\\"a\\": 1}"', 'A="x" # a note with "quotes', "A=it's", 'A=5" wide', 'A="it\'s"', "A="];
  writeFileSync(join(fx, "env"), `${env}${fine.join("\n")}\n`);
  expectLook(log(), { step }, "values on one line");
});

test("pairing_role: a pairing address that is set while the role does not exist is stop", T, () => {
  const step = okVersion();
  const env = readFileSync(join(fx, "env"), "utf8");
  for (const line of ["PAIRING_DATABASE_URL=postgresql://aicos_pairing:LEAK@h/db", "PAIRING_DATABASE_URL=false", "PAIRING_DATABASE_URL=0", 'export PAIRING_DATABASE_URL="postgres://LEAK"', "PAIRING_DATABASE_URL: x"]) {
    writeFileSync(join(fx, "env"), `${env}${line}\n`);
    expectLook(log("pairing_role"), { step }, line);
  }
  writeFileSync(join(fx, "env"), `${env}# PAIRING_DATABASE_URL=postgres://x\nPAIRING_DATABASE_URL=\nPAIRING_DATABASE_URL=""\n`);
  writeFileSync(join(fx, "aicos-api"), box("PAIRING_DATABASE_URL="));
  expectLook(log(), { step }, "empty");
  writeFileSync(join(fx, "aicos-api"), box("PAIRING_DATABASE_URL=postgres://LEAK"));
  expectLook(log("pairing_role"), { step }, "in the api container");
});

const DB_ROWS = ["access", "size", "table_rows", "transactions", "indexes", "pairing_role", "default_privileges", "agents_tools", "postgres_version"];

test("time limits: a statement over its limit and a command over its limit are stop, the other rows still answer", T, () => {
  sql("drop table external_runs; create view external_runs as select pg_sleep(60)::text as id; alter view external_runs owner to aicos");
  expectLook(log("table_rows"), { step: okVersion() }, "statement limit of the server");
  sql("drop view external_runs; create table external_runs (id bigint); alter table external_runs owner to aicos");
  expectLook(log(...DB_ROWS), { step: okVersion(), env: { SLOW: "psql" } }, "docker exec limit");
  expectLook(log("disk_and_dump"), { step: okVersion(), env: { SLOW: "df -Pk" } }, "df limit");
  expectLook(log(...DB_ROWS, "disk_and_dump", "switches"), { step: okVersion(), env: { SLOW: "docker ps" } }, "container list limit");
  expectLook(ALL_STOP, { step: okVersion(), env: { SLOW: "ssh -p" } }, "limit of the whole look");
});

test("broken connection: refused, cut in the middle or an unclean end stops every row", T, () => {
  for (const mode of ["refused", "cut", "rc"]) expectLook(ALL_STOP, { step: okVersion(), env: { SSH_MODE: mode } }, mode);
});

test("an empty or foreign answer of psql, docker or the database is stop and never printed", T, () => {
  const step = okVersion();
  for (const says of ["", "go-on extra", "GO-ON", "stop", "go-on\ngo-on", "ERROR: relation LEAK", "42"]) {
    expectLook(log(...DB_ROWS), { step, env: { PSQL_SAYS: says } }, JSON.stringify(says));
  }
  expectLook(log(...DB_ROWS), { step, env: { PSQL_SAYS: "go-on", PSQL_RC: "2" } }, "right word, failed command");
  writeFileSync(join(fx, "names"), "");
  expectLook(log(...DB_ROWS, "disk_and_dump", "switches"), { step }, "no container");
  healthy();
  writeFileSync(join(fx, "names"), NAMES + "other-postgres\n");
  expectLook(log(...DB_ROWS), { step }, "two databases");
  healthy();
  sql("drop database aicos_prod with (force)", "postgres");
  expectLook(log(...DB_ROWS), { step }, "no database");
});

test("the runner prints no text it did not write itself: any other answer makes all twelve rows stop", T, () => {
  const good = log();
  const raws = {
    "nothing": "", "one line break": "\n", "a line more": good + "LEAK=5\n", "a line before": "Welcome LEAK\n" + good, "a line less": good.replace("size=go-on\n", ""),
    "twice": good + good, "a row twice": good + "size=go-on\n", "another order": log().split("\n").reverse().join("\n"), "no last line break": good.slice(0, -1),
    "a number": good.replace("size=go-on", "size=1234"), "text after the word": good.replace("size=go-on", "size=go-on 812 MB"), "carriage returns": good.replaceAll("\n", "\r\n"),
    "a workflow command": good + "::notice::LEAK\n", "a zero byte": good.replace("size=go-on", "size=go\0-on"), "other word": good.replace("size=go-on", "size=yes"),
  };
  const file = join(tmp, "raw-answer");
  for (const [note, raw] of Object.entries(raws)) {
    writeFileSync(file, raw);
    expectLook(ALL_STOP, { env: { SSH_MODE: "raw", RAW_FILE: file } }, note);
  }
  writeFileSync(file, good);
  expectLook(good, { env: { SSH_MODE: "raw", RAW_FILE: file } }, "control: the exact answer passes");
  // The words behind a stop of api_override: words of the list, each in one row, at the end, and only there.
  const owner = log("api_override") + "api_override_check=owner\n";
  writeFileSync(file, owner);
  expectLook(owner, { env: { SSH_MODE: "raw", RAW_FILE: file } }, "control: a listed word passes");
  writeFileSync(file, owner + "api_override_check=shape-json\napi_override_check=shape\n");
  expectLook(owner + "api_override_check=shape-json\napi_override_check=shape\n", { env: { SSH_MODE: "raw", RAW_FILE: file } }, "control: several listed words pass");
  for (const [note, raw] of Object.entries({
    "a word that is not listed": owner.replace("=owner", "=leak"), "a path": owner.replace("=owner", "=/root/LEAK"), "text behind the word": owner.replace("=owner", "=owner LEAK"),
    "a listed word and one that is not": owner + "api_override_check=leak\n", "two words in a row": owner.replace("=owner", "=owner parent"), "twice": owner + "api_override_check=owner\n", "a word behind go-on": log() + "api_override_check=owner\n",
    "a word behind another stop": log("size") + "api_override_check=owner\n", "no word": log("api_override") + "api_override_check=\n",
    "the word first": "api_override_check=owner\n" + log("api_override"),
  })) {
    writeFileSync(file, raw);
    expectLook(ALL_STOP, { env: { SSH_MODE: "raw", RAW_FILE: file } }, note);
  }
  writeFileSync(file, log("access", "switches"));
  expectLook(log("access", "switches"), { env: { SSH_MODE: "raw", RAW_FILE: file } }, "control: stops pass row by row");
});

test("api_override: only the one word of the deploy script is go-on; any other answer, a failure or the time limit is stop", T, () => {
  const step = okVersion();
  for (const [note, body] of Object.entries({
    "stop": 'printf "stop\\n"', "nothing": ":", "a reason behind it": 'printf "go-on LEAK\\n"', "a line more": 'printf "go-on\\nLEAK\\n"', "a line before": 'printf "LEAK\\ngo-on\\n"',
    "capitals": 'printf "GO-ON\\n"', "the right word, but failed": 'printf "go-on\\n"; exit 1', "a script that does not parse": 'printf "go-on\\n"; if',
    "a workflow command": 'printf "::notice::LEAK\\n"',
    "a path behind stop": 'printf "stop /root/LEAK\\n"', "nothing behind stop": 'printf "stop \\n"', "two spaces": 'printf "stop owner  parent\\n"', "capitals behind stop": 'printf "stop LEAK\\n"',
    "a line behind the word": 'printf "stop owner\\nLEAK\\n"',
  })) {
    deployScript(body);
    expectLook(log("api_override"), { step }, note);
  }
  deployScript('printf "stop shape-json\\n"');
  expectLook(log("api_override") + "api_override_check=shape-json\n", { step }, "the check that stopped is named");
  deployScript('printf "stop owner shape-top dollar\\n"');
  expectLook(log("api_override") + "api_override_check=owner\napi_override_check=shape-top\napi_override_check=dollar\n", { step }, "every check that stopped is named");
  deployScript('printf "stop owner leak\\n"');
  expectLook(ALL_STOP, { step }, "a word that is not listed never passes");
  const script = join(fx, "checkout/scripts/deploy-platform.sh");
  writeFileSync(script, "");
  expectLook(log("api_override"), { step }, "an empty script");
  rmSync(script);
  expectLook(log("api_override"), { step }, "no script in the checkout");
  healthy();
  expectLook(log("api_override"), { step, env: { SLOW: "--look-api-override" } }, "limit of this row");
  // The real script of this checkout, sent and started the same way. There is no /opt/braavolabs here, so its own answer is stop and
  // only its row changes. Its go-on with a running release is shown in scripts/deploy-platform.test.mjs.
  assert.equal(existsSync("/opt/braavolabs"), false, "this machine is not a server");
  const real = file("scripts/deploy-platform.sh");
  writeFileSync(script, real);
  expectLook(log("api_override") + "api_override_check=env-file\n", { step }, "the real script without a server");
  // The whole real script arrives and starts: only its inner function is replaced, right before the entry at its end.
  const entry = "\nelif test \"${1:-}\" = --look-api-override; then\n";
  assert.equal(real.split(entry).length, 2);
  writeFileSync(script, real.replace("\nfile_mode() {\n", () => "\nlook_api_override() { test \"$1\" = /opt/braavolabs; }\nfile_mode() {\n"));
  assert.notEqual(readFileSync(script, "utf8"), real);
  expectLook(log(), { step }, "the real script with a yes inside");
  const direct = spawnSync("bash", ["-s", "--", "--look-api-override", "/opt/braavolabs"], { input: real, encoding: "utf8" });
  assert.deepEqual([direct.status, direct.stdout, direct.stderr], [0, "stop env-file\n", ""], "a clean answer, not a failure");
});

test("text: the words the look may print are exactly the checks the deploy script can name", () => {
  const script = file("scripts/deploy-platform.sh");
  const named = [...script.matchAll(/\b(?:override_refused|look_check) ([a-z][a-z-]*)|\bno\("([a-z-]+)"\)|\{ print "([a-z-]+)"; bad = 1 \}|\$\{(?:words|look_words):- ?([a-z]+)\}/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? m[4]);
  const listed = STEP.match(/^ *checks=" ([a-z -]+) "$/m)[1].split(" ");
  assert.equal(new Set(listed).size, listed.length);
  assert.deepEqual([...listed].sort(), [...new Set(named)].sort());
});

test("the look writes nothing: a statement that tries to write is refused by the session", T, () => {
  const write = swap("select case when pg_database_size", "insert into public.users values ('w', 'w'); select case when pg_database_size");
  expectLook(log("size"), { step: major === 16 || major === 18 ? write : write.replace("in (16, 18)", `in (${major})`) });
  assert.equal(sql("select count(*) from users where id = 'w'"), "0");
});
