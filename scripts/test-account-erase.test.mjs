// BRA-108 (3a): static contract tests for scripts/test-account-erase-remote.sh and
// .github/workflows/ops-test-account-erase.yml. Nothing here touches a server or a database; the behaviour
// against a real PostgreSQL is in scripts/test-account-erase-realpg.test.mjs.
// Pinned here: the two output-label lists are equal, the workflow's approval/SSH contract, the constants that
// define "a security read-back test account", that only `docker ps|exec` exist, that the plan SQL cannot write,
// that the only writes are the tombstone insert and the tenant delete, and that the table lists the script
// counts/relies on match packages/db/prisma/schema.prisma (a new tenant table must be reviewed here).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/test-account-erase-remote.sh");
const script = readFileSync(SCRIPT, "utf8");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-test-account-erase.yml"), "utf8");
const schema = readFileSync(join(ROOT, "packages/db/prisma/schema.prisma"), "utf8");
const code = script.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n"); // without comment lines

test("remote script is valid bash", () => {
  const r = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

// ---- labels: what the script can print == what the workflow lets through ------------------------------
function scriptLabels() {
  const labels = new Set();
  for (const m of code.matchAll(/(?:emit|finish)?\s*emit "([^"$]+)"/g)) labels.add(m[1]);
  for (const m of code.matchAll(/\\echo L\|([^|]+)\|/g)) labels.add(m[1]);
  labels.delete("gate"); // internal: never emitted (emit_lines skips it)
  return labels;
}
function workflowLabels() {
  const m = workflow.match(/grep -E '\^\(([^)]+)\): \[A-Za-z0-9\._-\]\{1,40\}\$'/);
  assert.ok(m, "workflow filter line not found");
  return new Set(m[1].split("|"));
}
test("labels the script can print equal the workflow's public-log filter", () => {
  const a = [...scriptLabels()].sort();
  const b = [...workflowLabels()].sort();
  assert.deepEqual(a, b);
  assert.ok(a.length >= 25, "unexpectedly few labels: " + a.length);
  for (const l of a) assert.match(l, /^[a-z0-9][a-z0-9 <>=()-]{1,46}$/, "label shape: " + l);
});
test("emit() validates both sides and emit_lines skips the internal gate line", () => {
  assert.match(script, /label_re='\^\[a-z0-9\]\[a-z0-9 <>=\(\)-\]\{1,46\}\$'/);
  assert.match(script, /value_re='\^\[A-Za-z0-9\._-\]\{1,40\}\$'/);
  assert.match(script, /\[\[ "\$label" == gate \]\] && continue/);
  // Everything printed goes through emit(): no other write to stdout/fd 3.
  const printfs = code.split("\n").filter((l) => /\bprintf\b|(?<!\\)\becho\b/.test(l));
  for (const l of printfs) assert.match(l, />&3|names=|name_count=|printf '%s\\n' "\$names" \| grep -c|printf '%s' "\$s"/, "unexpected output: " + l);
});

// ---- workflow contract ---------------------------------------------------------------------------------------
test("workflow: dispatch only, main only, production environment, read-only token, exact-SHA approval", () => {
  assert.match(workflow, /^on:\n {2}workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|pull_request_target|schedule|workflow_run):/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /permissions:\n {2}contents: read/);
  assert.match(workflow, /group: ops-test-account-erase\n {2}cancel-in-progress: false/);
  assert.match(workflow, /\[\[ "\$APPROVED_SHA" =~ \^\[0-9a-f\]\{40\}\$ \]\]/);
  assert.match(workflow, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  assert.match(workflow, /\[\[ "\$\(git rev-parse HEAD\)" == "\$APPROVED_SHA" \]\]/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /actions\/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4/);
});
test("workflow: apply needs count 3 and a 12-hex fingerprint; plan takes none", () => {
  assert.match(workflow, /\[\[ "\$APPROVED_COUNT" == 3 \]\] \|\| \{ echo "apply needs approved_count 3: NOT RUN"; exit 64; \}/);
  assert.match(workflow, /\[\[ "\$APPROVED_FINGERPRINT" =~ \^\[0-9a-f\]\{12\}\$ \]\]/);
  assert.match(workflow, /remote_args="apply \$APPROVED_COUNT \$APPROVED_FINGERPRINT"/);
  assert.match(workflow, /\[\[ -z "\$APPROVED_COUNT" && -z "\$APPROVED_FINGERPRINT" \]\]/);
  assert.match(workflow, /remote_args="plan"/);
});
test("workflow: strict SSH, key only in a 0600 temp file, script piped on stdin, stderr dropped, no tracing", () => {
  assert.match(workflow, /StrictHostKeyChecking=yes/);
  assert.match(workflow, /chmod 0600 "\$identity_file" "\$known_hosts_file"/);
  assert.match(workflow, /rm -f -- "\$identity_file" "\$known_hosts_file" "\$raw_out" "\$erase_out"/);
  assert.match(workflow, /'timeout -k 60 900 bash -s -- '"\$remote_args" < scripts\/test-account-erase-remote\.sh > "\$raw_out" 2>\/dev\/null/);
  assert.doesNotMatch(workflow, /set -x|set -o xtrace|ACTIONS_STEP_DEBUG/);
  // Only the four deployment secrets are referenced; nothing else is read or echoed.
  const secrets = [...workflow.matchAll(/secrets\.([A-Z_]+)/g)].map((m) => m[1]).sort();
  assert.deepEqual(secrets, ["LIGHTSAIL_HOST", "LIGHTSAIL_KNOWN_HOSTS", "LIGHTSAIL_SSH_KEY", "LIGHTSAIL_USER"]);
  assert.doesNotMatch(workflow, /echo[^\n]*(LIGHTSAIL_SSH_KEY|LIGHTSAIL_KNOWN_HOSTS)/);
  assert.match(workflow, /grep -Eqx 'result: APPLY-PASS'/);
  assert.match(workflow, /grep -Eqx 'result: PLAN-PASS'/);
  assert.match(workflow, /\[\[ "\$remote_rc" == 0 \]\] \|\| \{ echo "remote exit code: \$remote_rc"; exit 1; \}/);
});

// ---- constants: what a "security read-back test account" is ------------------------------------------------------
test("script constants pin the account pattern, the window, the count and the retention", () => {
  assert.match(script, /^readonly EXPECTED_COUNT=3$/m);
  assert.match(script, /^readonly EMAIL_RE='\^bra-sec-readback-\[0-9\]\{10\}@example\\\.invalid\$'$/m);
  // Plain (zone-less) timestamps: the columns are `timestamp(3) without time zone` holding UTC.
  assert.match(script, /^readonly WINDOW_FROM='2026-12-01 12:55:00'$/m);
  assert.match(script, /^readonly WINDOW_TO='2026-12-01 13:05:00'$/m);
  assert.doesNotMatch(code, /timestamptz/);
  assert.match(script, /-c TimeZone=UTC -c default_transaction_read_only=on/);
  assert.match(script, /pgrun '-c TimeZone=UTC -c statement_timeout=60000/);
  assert.match(script, /^readonly SUFFIX_SKEW_SECONDS=120$/m);
  assert.match(script, /^readonly TOMBSTONE_DAYS=37$/m);
  assert.match(script, /\(\( 10#\$APPROVED_COUNT == EXPECTED_COUNT \)\) \|\| not_run "approved-count"/);
  assert.match(script, /^readonly FP_RE='\^\[0-9a-f\]\{12\}\$'$/m);
});
test("candidate query carries every eligibility condition", () => {
  const cand = script.slice(script.indexOf('CAND_SQL="'), script.indexOf("direct_rows_sql()"));
  for (const frag of [
    "u.email ~ '${EMAIL_RE}'",
    "u.created_at >= timestamp '${WINDOW_FROM}' AND u.created_at < timestamp '${WINDOW_TO}'",
    "t.created_at >= timestamp '${WINDOW_FROM}' AND t.created_at < timestamp '${WINDOW_TO}'",
    "FROM entitlement_events v WHERE v.tenant_id = t.id",
    "abs(substring(u.email from '[0-9]{10}')::bigint - extract(epoch from u.created_at)) <= ${SUFFIX_SKEW_SECONDS}",
    "u.role = 'OWNER'",
    "(SELECT count(*) FROM users x WHERE x.tenant_id = t.id) = 1",
    "coalesce(u.apple_id, '') = ''", "coalesce(u.google_id, '') = ''", "coalesce(u.github_id, '') = ''", "coalesce(u.oidc_subject, '') = ''",
    "coalesce(t.stripe_customer_id, '') = ''", "coalesce(t.stripe_subscription_id, '') = ''",
    "t.plan IN ('FREE', 'MANUAL_REVIEW')",
    "FROM mobile_subscriptions m WHERE m.tenant_id = t.id", "FROM google_purchase_aliases g WHERE g.tenant_id = t.id", "FROM pipeline_licenses p WHERE p.tenant_id = t.id",
    "FROM referrals r WHERE r.referred_tenant_id = t.id OR r.referrer_tenant_id = t.id",
    "FROM skill_publishers s WHERE s.user_id = u.id",
  ]) assert.ok(cand.includes(frag), "missing condition: " + frag);
});
test("gate order: candidate count, near miss, B set, then count and fingerprint; apply recomputes inside its transaction", () => {
  const apply = script.slice(script.indexOf('APPLY_SQL="'), script.indexOf("# ---- 3. run"));
  const order = ["'candidate-count'", "'near-miss'", "'b-set-nonzero'", "'count-mismatch'", "'fingerprint-mismatch'"].map((k) => apply.indexOf(k));
  assert.ok(order.every((i) => i > 0) && order.every((v, i) => i === 0 || v > order[i - 1]), "gate order: " + order);
  assert.ok(apply.indexOf("BEGIN;") < apply.indexOf("LOCK TABLE tenants, users IN SHARE ROW EXCLUSIVE MODE") && apply.indexOf("LOCK TABLE") < apply.indexOf("CREATE TEMP TABLE cand"));
  assert.ok(apply.indexOf("INSERT INTO erasure_tombstones") < apply.indexOf("DELETE FROM tenants"), "tombstones before the delete");
  assert.match(apply, /\\if :all_ok\n\s+COMMIT;[\s\S]*?\\else\n\s+ROLLBACK;/);
  assert.match(apply, /:removed_n = \$\{EXPECTED_COUNT\} AND :t_left = 0 AND :u_left = 0 AND :direct_left = 0/);
  assert.match(apply, /:users_other_after = :users_other AND :tenants_other_after = :tenants_other AND :tomb_n = \$\{EXPECTED_COUNT\} \* 2/);
});

// ---- what can be executed -------------------------------------------------------------------------------------------
test("only docker ps and docker exec exist; no -v/--privileged/rm/stop/restart/kill/run/pull/prune", () => {
  const verbs = [...code.matchAll(/\b(?:dk|docker)\s+([a-z-]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(verbs)].sort(), ["exec", "ps"]);
  assert.doesNotMatch(code, /docker\s+(rm|stop|restart|kill|run|pull|prune|compose|build|cp|rmi|volume|network|system)\b/);
  assert.doesNotMatch(code, /--privileged|systemctl|\brm -rf\b|\bkill\b|\bcurl\b|\bwget\b|\bssh\b|\bscp\b|\bgit\b/);
  assert.match(script, /psql -X -q -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod/);
  assert.match(script, /dk\(\) \{ sudo -n docker "\$@" 2>\/dev\/null <\/dev\/null 3>&-; \}/);
});
test("SQL write surface: INSERT only into erasure_tombstones, DELETE only from tenants, CREATE only the temp table; no DDL/UPDATE/TRUNCATE/COPY/GRANT/DROP", () => {
  const ins = [...code.matchAll(/\bINSERT\s+INTO\s+(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(ins, ["erasure_tombstones"]);
  const del = [...code.matchAll(/\bDELETE\s+FROM\s+(\w+)/g)].map((m) => m[1]);
  assert.deepEqual(del, ["tenants"]);
  const create = [...code.matchAll(/\bCREATE\s+((?:[A-Z]+\s+)+\w+)/g)].map((m) => m[1]);
  assert.deepEqual(create, ["TEMP TABLE cand"]);
  // DROP appears once, as `ON COMMIT DROP` of the temp table; DO only as `DO NOTHING`.
  // The tombstone upsert is the same statement the application uses (erasure-tombstones.ts): extend the expiry only.
  const UPSERT = "ON CONFLICT (subject_kind, subject_hash) DO UPDATE SET expires_at = GREATEST(erasure_tombstones.expires_at, EXCLUDED.expires_at);";
  assert.equal(code.split(UPSERT).length - 1, 1, "exactly one tombstone upsert");
  assert.doesNotMatch(code.replace("ON COMMIT DROP", "").replace(UPSERT, ""), /\b(UPDATE|TRUNCATE|DROP|ALTER|GRANT|REVOKE|COPY|VACUUM|REINDEX|CLUSTER|DO)\b/);
  assert.equal(code.split("ON COMMIT DROP").length - 1, 1);
  assert.equal(code.split("ON CONFLICT").length - 1, 1);
  assert.match(code, /\\echo L\|apply committed\|yes/);
});
test("plan SQL is one READ ONLY transaction that always rolls back and contains no write verb", () => {
  const plan = script.slice(script.indexOf('PLAN_SQL="'), script.indexOf('APPLY_SQL="'));
  assert.match(plan, /BEGIN READ ONLY;/);
  assert.match(plan, /ROLLBACK;"\s*$/);
  assert.doesNotMatch(plan, /\b(INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|COPY|GRANT|LOCK|COMMIT)\b/);
  assert.match(script, /default_transaction_read_only=on/);
  // PGOPTIONS go through `docker exec -e`; no password, no URL with credentials.
  assert.doesNotMatch(script, /PGPASSWORD|postgres(ql)?:\/\//);
});
test("one run at a time, deploy guard on apply, exit codes, no tracing", () => {
  assert.match(script, /^set \+x$/m);
  assert.match(script, /^umask 077$/m);
  assert.match(script, /flock -n 9 \|\| not_run "lock"/);
  assert.match(script, /\[\[ "\$MODE" == apply \]\] && assert_no_deploy/);
  assert.match(script, /pgrep -f 'deploy-platform\\\.sh'/);
  assert.match(script, /not_run\(\) \{[\s\S]*?exit 10/);
  assert.match(script, /fail\(\) \{[\s\S]*?exit 20/);
  assert.doesNotMatch(code, /set -x|xtrace|\bset -v\b/);
  assert.match(script, /\(\( name_count == 1 \)\) \|\| not_run "postgres-container"/);
});

// ---- the tables the script relies on versus the Prisma schema ------------------------------------------------------
function parseSchema() {
  const models = {};
  for (const m of schema.matchAll(/^model (\w+) \{([\s\S]*?)^\}/gm)) {
    const body = m[2];
    const table = body.match(/@@map\("([^"]+)"\)/)?.[1] ?? m[1];
    const cols = {};
    let tenantRel = null;
    for (const line of body.split("\n")) {
      const t = line.trim().split(/\s+/);
      if (!t[0] || t[0].startsWith("@") || t[0].startsWith("//") || t[0].startsWith("/")) continue;
      const col = line.match(/@map\("([^"]+)"\)/)?.[1] ?? t[0];
      cols[col] = t[1];
      if (/^Tenant\??$/.test(t[1]) && /@relation/.test(line)) {
        tenantRel = { onDelete: /onDelete: (\w+)/.exec(line)?.[1] ?? "default", field: /fields: \[(\w+)\]/.exec(line)?.[1] };
      }
    }
    models[table] = { cols, tenantRel, model: m[1], body };
  }
  return models;
}
const models = parseSchema();
const directTables = () => {
  const m = script.match(/readonly -a DIRECT_TABLES=\(([^)]+)\)/);
  assert.ok(m, "DIRECT_TABLES not found");
  return m[1].split(/\s+/).filter(Boolean);
};

test("DIRECT_TABLES == every model with a Tenant relation onDelete Cascade (except users), each with tenant_id", () => {
  const cascade = Object.entries(models).filter(([, v]) => v.tenantRel?.onDelete === "Cascade").map(([k]) => k);
  assert.ok(cascade.includes("users"));
  const expected = cascade.filter((t) => t !== "users").sort();
  assert.deepEqual([...directTables()].sort(), expected);
  for (const t of directTables()) assert.ok("tenant_id" in models[t].cols, t + " has no tenant_id column");
  // No tenant relation of another kind (SetNull/Restrict/NoAction) exists: it would keep rows or block the delete.
  const other = Object.entries(models).filter(([, v]) => v.tenantRel && v.tenantRel.onDelete !== "Cascade").map(([k, v]) => k + ":" + v.tenantRel.onDelete);
  assert.deepEqual(other, []);
});
test("tables with a tenant column but no direct relation are all reviewed (cascade through a parent, or counted in the B set)", () => {
  // Cascade through a parent that is itself deleted with the tenant: verified in the schema (see comments).
  const viaParent = { push_sessions: "user", runs: "pipeline", approvals: "run", voice_calls: "voiceAgent", job_receipts: "run" };
  // Counted by the script (must be 0 for the candidates, else NOT RUN).
  const bSet = ["template_ratings", "template_installs", "tenant_connectors", "web_research_sessions"];
  const plain = Object.entries(models).filter(([k, v]) => "tenant_id" in v.cols && !v.tenantRel).map(([k]) => k).sort();
  assert.deepEqual(plain, [...Object.keys(viaParent), ...bSet].sort(), "a new tenant table must be reviewed: cascade via a parent, or added to the script's B set");
  for (const t of bSet) assert.match(script, new RegExp(`FROM ${t} WHERE tenant_id IN`), t + " is not counted");
  // The user's traces in another tenant: counted only outside the candidates' own tenants.
  for (const frag of [
    "FROM company_members WHERE user_id IN (SELECT user_id FROM cand) AND tenant_id NOT IN (${CAND_TENANTS})",
    "FROM approvals WHERE decided_by IN (SELECT user_id FROM cand) AND (tenant_id IS NULL OR tenant_id NOT IN (${CAND_TENANTS}))",
    "FROM job_messages WHERE author_user_id IN (SELECT user_id FROM cand) AND tenant_id NOT IN (${CAND_TENANTS})",
    ":b_fmem + :b_fapp + :b_fmsg",
  ]) assert.ok(script.includes(frag), "missing foreign-trace count: " + frag);
  // Publisher / user / referral links the script counts.
  assert.ok("publisher_tenant_id" in models.company_templates.cols && "publisher_tenant_id" in models.connectors.cols);
  assert.ok("referrer_tenant_id" in models.referrals.cols && "referred_tenant_id" in models.referrals.cols);
  assert.ok("user_id" in models.skill_publishers.cols);
  for (const [t, parent] of Object.entries(viaParent)) {
    const re = new RegExp(`^\\s*${parent}\\s+\\w+\\??\\s+@relation\\([^)]*onDelete: Cascade`, "m");
    assert.match(models[t].body, re, `${t}: no cascade relation to ${parent}`);
  }
});
test("every column the script reads exists in the schema, with the enum names the SQL compares", () => {
  const need = {
    users: ["id", "tenant_id", "email", "role", "created_at", "apple_id", "google_id", "github_id", "oidc_subject"],
    tenants: ["id", "plan", "stripe_customer_id", "stripe_subscription_id", "created_at"],
    referrals: ["referrer_tenant_id", "referred_tenant_id"],
    skill_publishers: ["user_id"],
    skill_reports: ["reporter_user_id"],
    skill_versions: ["reviewed_by"],
    push_token_fences: ["session_id"],
    company_members: ["user_id", "tenant_id"],
    approvals: ["decided_by", "tenant_id"],
    job_messages: ["author_user_id", "tenant_id"],
    push_sessions: ["id", "user_id"],
    entitlement_events: ["tenant_id"],
    company_templates: ["publisher_tenant_id"],
    connectors: ["publisher_tenant_id"],
    erasure_tombstones: ["subject_kind", "subject_hash", "erased_at", "expires_at"],
  };
  for (const [t, cols] of Object.entries(need)) {
    assert.ok(models[t], "table missing in schema: " + t);
    for (const c of cols) assert.ok(c in models[t].cols, `column missing: ${t}.${c}`);
  }
  assert.match(schema, /enum UserRole \{[^}]*\bOWNER\b/);
  const plan = schema.match(/enum Plan \{([^}]*)\}/)[1];
  assert.match(plan, /\bFREE\b/);
  assert.match(plan, /\bMANUAL_REVIEW\b/);
  // The columns the script names in its SQL are all in `need` (no table/column used silently).
  const used = new Set([...code.matchAll(/FROM (\w+) (?:\w+ )?WHERE/g)].map((m) => m[1]));
  for (const t of used) assert.ok(models[t] || t === "cand" || t === "users" || t === "tenants", "script reads unknown table " + t);
});
test("the script does not delete or write outside the manifest: tombstone shape matches the schema's documented hashing", () => {
  assert.match(schema, /Holds only sha256\(id\) of erased users\/tenants/);
  assert.match(script, /encode\(sha256\(convert_to\(user_id, 'UTF8'\)\), 'hex'\)/);
  assert.match(script, /encode\(sha256\(convert_to\(tenant_id, 'UTF8'\)\), 'hex'\)/);
  assert.match(script, /'user', encode/);
  assert.match(script, /'tenant', encode/);
});
test("the compared timestamps are zone-less UTC columns in the schema (no @db.Timestamptz): the script compares plain timestamps", () => {
  for (const [table, col] of [["users", "created_at"], ["tenants", "created_at"], ["erasure_tombstones", "erased_at"], ["erasure_tombstones", "expires_at"]]) {
    const line = models[table].body.split("\n").find((l) => new RegExp(`@map\\("${col}"\\)`).test(l));
    assert.ok(line, `${table}.${col} not found`);
    assert.match(line, /\bDateTime\b/);
    assert.doesNotMatch(line, /@db\.Timestamptz/i, `${table}.${col} must stay a zone-less timestamp`);
  }
});
