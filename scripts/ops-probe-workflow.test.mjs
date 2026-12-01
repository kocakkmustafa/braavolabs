import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");
const envTs = readFileSync(join(ROOT, "packages/api/src/config/env.ts"), "utf8");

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
const allowlist = () => {
  const m = envAwk().match(/split\("([^"]+)"/);
  assert.ok(m, "allowlist present");
  return m[1].split(" ");
};
const SECRET_SHAPED = ["RUNTIME_DATABASE_URL", "SENTRY_DSN", "SENDGRID_API_KEY", "BACKUP_S3_BUCKET"];
// Flags read straight from process.env (not in env.ts) per source.
const PROCESS_ENV_FLAGS = ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "JOB_STATE_DUAL_WRITE"];

// Public log invariant: every output line is exactly NAME=state for an allowlisted name.
const lineRe = () => {
  const names = allowlist();
  const secrets = names.filter((n) => SECRET_SHAPED.includes(n));
  const flags = names.filter((n) => !SECRET_SHAPED.includes(n));
  return [new RegExp(`^(${flags.join("|")})=(true|false|other|unset)$`), new RegExp(`^(${secrets.join("|")})=(set|empty|unset)$`)];
};
const assertShape = (out) => {
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, allowlist().length);
  const res = lineRe();
  for (const l of lines) assert.ok(res.some((re) => re.test(l)), `unsafe output line: ${l}`);
};

// Every boolean-like flag in env.ts: definition (comments stripped) tests "true"/"false", or *_ENABLED.
function envTsBooleanFlags() {
  const text = envTs.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const re = /^ {2}([A-Z][A-Z0-9_]*):([\s\S]*?)(?=^ {2}[A-Z][A-Z0-9_]*:|^\}\))/gm;
  const found = [];
  for (const m of text.matchAll(re)) {
    if (/===\s*"true"|!==\s*"false"/.test(m[2]) || /_ENABLED$/.test(m[1])) found.push(m[1]);
  }
  return found;
}

test("allowlist covers every boolean flag found in env.ts and the process.env flags", () => {
  const names = new Set(allowlist());
  const flags = envTsBooleanFlags();
  assert.ok(flags.length >= 12, `expected to find the env.ts flags, got ${flags.length}`);
  for (const f of [...flags, ...PROCESS_ENV_FLAGS]) assert.ok(names.has(f), `flag missing from allowlist: ${f}`);
  for (const f of ["BYPASS_BILLING", "OFFLINE_MODE", "TENANT_CONTEXT_FAIL_CLOSED", "AUTH_COOKIE_MODE"]) assert.ok(flags.includes(f), `parser missed ${f}`);
});

test("env-inventory reports raw flag state and set/empty/unset for URL/DSN/KEY/BUCKET", () => {
  const out = run([
    "EXACT_ACTION_APPROVAL=true", "STEP_APPROVAL_GATE=", "AUTH_COOKIE_MODE=false", "BYPASS_BILLING=yes",
    "RUNTIME_DATABASE_URL=postgresql://aicos_app:PASSW0RD@dbhost:5432/x", "SENTRY_DSN=", "SENDGRID_API_KEY=SG.verysecret",
  ].join("\n") + "\n");
  assertShape(out);
  assert.match(out, /^EXACT_ACTION_APPROVAL=true$/m);
  assert.match(out, /^STEP_APPROVAL_GATE=other$/m);
  assert.match(out, /^AUTH_COOKIE_MODE=false$/m);
  assert.match(out, /^BYPASS_BILLING=other$/m);
  assert.match(out, /^RUNTIME_DATABASE_URL=set$/m);
  assert.match(out, /^SENTRY_DSN=empty$/m);
  assert.match(out, /^SENDGRID_API_KEY=set$/m);
  assert.match(out, /^TENANT_CONTEXT_FAIL_CLOSED=unset$/m);
  assert.match(out, /^OFFLINE_MODE=unset$/m);
  for (const bad of ["aicos_app", "PASSW0RD", "dbhost", "SG.", "verysecret"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("env-inventory hostile input never changes the output shape or leaks", () => {
  const hostile = [
    "-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "abcDEF123==", "-----END PRIVATE KEY-----",
    "FOO_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----", "{\"private_key\": \"xyz\"}", "JWT_SECRET=s3cr3t",
    "A_DATABASE_URL=host=db password=pw user=u", "EXACT_ACTION_APPROVAL=true\r", "AUTH_COOKIE_MODE=tr", "ue",
    "=novalue", "lower=value", "SENDGRID_API_KEY=SG.verysecret", "OFFLINE_MODE=TRUE secret",
  ];
  const out = run(hostile.join("\n") + "\n");
  assertShape(out);
  for (const bad of ["PRIVATE", "MIIEv", "abcDEF", "password", "xyz", "s3cr3t", "verysecret", "SG.", "TRUE"]) {
    assert.ok(!out.includes(bad), `leaked: ${bad}`);
  }
  assert.match(out, /^SENDGRID_API_KEY=set$/m);
  assert.match(out, /^EXACT_ACTION_APPROVAL=true$/m);
  assert.match(out, /^AUTH_COOKIE_MODE=other$/m);
  assert.match(out, /^OFFLINE_MODE=other$/m);
});

test("env-inventory distinguishes 'no data' (inspect failed) from real unset", () => {
  assert.equal(run(""), "env: no data\n");
});

test("env-inventory refuses an ambiguous container match and writes no container name or stderr", () => {
  const m = workflow.match(/<<'REMOTE_ENV'[\s\S]*?\n\s+REMOTE_ENV/);
  assert.ok(m);
  assert.doesNotMatch(m[0], /head -1|echo "== container|db_user/);
  assert.match(m[0], /api container: ambiguous/);
  assert.match(m[0], /docker inspect[^\n]*2>\/dev\/null/);
  assert.match(m[0], /docker ps[^\n]*2>\/dev\/null/);
  // The only echo lines allowed in this mode are the fixed sentinels.
  const echoes = (m[0].match(/echo "[^"]*"/g) ?? []).sort();
  assert.deepEqual(echoes, ['echo "api container: ambiguous"', 'echo "api container: not found"']);
});

test("workflow header describes the real behaviour (memory prints container names; env prints raw states)", () => {
  const header = workflow.split("\non:")[0].split("\n").map((l) => l.replace(/^#\s?/, "")).join("\n");
  assert.match(header, /memory[\s\S]*DOES print\s+container names/);
  assert.match(header, /true \| false \| other \| unset/);
  assert.match(header, /set \| empty \| unset/);
  assert.match(header, /ambiguous/);
  assert.doesNotMatch(header, /on\/off/);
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
