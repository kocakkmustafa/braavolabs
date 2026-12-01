import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");

// The env-inventory filter runs on the server; extract the exact awk program
// from the workflow so the test exercises what ships.
function envAwk() {
  const m = workflow.match(/\| awk '([\s\S]*?)'\n\s+REMOTE_ENV/);
  assert.ok(m, "awk program present in env-inventory mode");
  return m[1];
}
const run = (input) => {
  const r = spawnSync("awk", [envAwk()], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
// Public log invariant: every output line is exactly NAME=on|off|unset for a fixed allowlisted name.
const NAMES = ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "JOB_STATE_DUAL_WRITE", "AUTH_COOKIE_MODE",
  "TENANT_CONTEXT_FAIL_CLOSED", "RUNTIME_DATABASE_URL", "SENTRY_DSN", "SENDGRID_API_KEY", "BACKUP_S3_BUCKET",
  "TENANT_REPOS_ENABLED", "AGENT_QUOTA_ENABLED", "WORKTREE_PLAN_ENABLED", "IAP_DELIVERY_RELIABILITY_ENABLED",
  "GOOGLE_PURCHASE_LINEAGE_ENABLED", "OUTBOUND_EMAIL_ENABLED", "OUTREACH_SEQUENCES_ENABLED", "VOICE_AGENT_ENABLED",
  "DEPLOY_MERGE_TOOLS_ENABLED"];
const SAFE = new RegExp(`^(${NAMES.join("|")})=(on|off|unset)$`);

test("env-inventory emits only allowlisted names as on/off/unset", () => {
  const out = run([
    "EXACT_ACTION_APPROVAL=true", "STEP_APPROVAL_GATE=", "AUTH_COOKIE_MODE=false",
    "RUNTIME_DATABASE_URL=postgresql://aicos_app:PASSW0RD@dbhost:5432/x", "SENTRY_DSN=https://k@o.ingest/1",
  ].join("\n") + "\n");
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, NAMES.length);
  for (const l of lines) assert.match(l, SAFE);
  assert.match(out, /^EXACT_ACTION_APPROVAL=on$/m);
  assert.match(out, /^STEP_APPROVAL_GATE=off$/m);
  assert.match(out, /^AUTH_COOKIE_MODE=off$/m);
  assert.match(out, /^RUNTIME_DATABASE_URL=on$/m);
  assert.match(out, /^SENTRY_DSN=on$/m);
  assert.match(out, /^TENANT_CONTEXT_FAIL_CLOSED=unset$/m);
  for (const bad of ["aicos_app", "PASSW0RD", "dbhost", "https://", "k@o"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("env-inventory hostile input never changes the output shape or leaks", () => {
  const hostile = [
    "-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "abcDEF123==", "-----END PRIVATE KEY-----",
    "FOO_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----", "{\"private_key\": \"xyz\"}", "JWT_SECRET=s3cr3t",
    "A_DATABASE_URL=host=db password=pw user=u", "EXACT_ACTION_APPROVAL=true\r", "AUTH_COOKIE_MODE=tr", "ue",
    "=novalue", "lower=value", "SENDGRID_API_KEY=SG.verysecret",
  ];
  const out = run(hostile.join("\n") + "\n");
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, NAMES.length);
  for (const l of lines) assert.match(l, SAFE);
  for (const bad of ["PRIVATE", "MIIEv", "abcDEF", "password", "xyz", "s3cr3t", "verysecret", "SG."]) {
    assert.ok(!out.includes(bad), `leaked: ${bad}`);
  }
  assert.match(out, /^SENDGRID_API_KEY=on$/m);
  assert.match(out, /^EXACT_ACTION_APPROVAL=on$/m);
  assert.match(out, /^AUTH_COOKIE_MODE=off$/m);
});

test("env-inventory distinguishes 'no data' (inspect failed) from real unset", () => {
  assert.equal(run(""), "env: no data\n");
});

test("env-inventory mode writes no container name or stderr into the public log", () => {
  const m = workflow.match(/<<'REMOTE_ENV'[\s\S]*?\n\s+REMOTE_ENV/);
  assert.ok(m);
  assert.doesNotMatch(m[0], /echo "== container|db_user/);
  assert.match(m[0], /docker inspect[^\n]*2>\/dev\/null/);
  assert.match(m[0], /docker ps[^\n]*2>\/dev\/null/);
});

test("probe workflow stays read-only: no write/restart/deploy commands, set +x, main only, dispatch only", () => {
  assert.doesNotMatch(workflow, /docker (restart|stop|start|kill|rm|run|exec|compose|pull|prune)|systemctl|reboot|shutdown|rm -rf|kill /);
  assert.doesNotMatch(workflow, /printenv/);
  assert.match(workflow, /set \+x/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|schedule):/m);
  assert.match(workflow, /permissions:\n  contents: read/);
});
