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
  const m = workflow.match(/awk -F= '([\s\S]*?)'\n/);
  assert.ok(m, "awk program present in env-inventory mode");
  return m[1];
}
const run = (input) => {
  const r = spawnSync("awk", ["-F=", envAwk()], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test("env-inventory prints allowlisted flag values only", () => {
  const out = run("EXACT_ACTION_APPROVAL=true\nSTEP_APPROVAL_GATE=\nAUTH_COOKIE_MODE=false\nNODE_ENV=production\n");
  assert.equal(out, "EXACT_ACTION_APPROVAL=true\nSTEP_APPROVAL_GATE=\nAUTH_COOKIE_MODE=false\nNODE_ENV=production\n");
});

test("env-inventory never prints a non-allowlisted value (secrets, tokens, DSNs, '=' inside values)", () => {
  const secrets = ["s3cr3t-value", "tok_ABC123", "https://key@o1.ingest.example/1", "PASSW0RD", "a=b=c"];
  const out = run([
    "JWT_SECRET=s3cr3t-value", "STRIPE_SECRET_KEY=tok_ABC123", "SENTRY_DSN=https://key@o1.ingest.example/1",
    "OTHER=a=b=c", "DATABASE_URL=postgresql://aicos_app:PASSW0RD@postgres:5432/x?schema=public",
    "RUNTIME_DATABASE_URL=postgresql://aicos:PASSW0RD@postgres:5432/x",
  ].join("\n") + "\n");
  for (const s of secrets) assert.ok(!out.includes(s), `leaked: ${s}`);
  assert.match(out, /^JWT_SECRET \(set\)$/m);
  assert.match(out, /^DATABASE_URL \(set; db_user=aicos_app\)$/m);
  assert.match(out, /^RUNTIME_DATABASE_URL \(set; db_user=aicos\)$/m);
});

test("probe workflow stays read-only: no write/restart/deploy commands, set +x, main only, dispatch only", () => {
  assert.doesNotMatch(workflow, /docker (restart|stop|start|kill|rm|run|exec|compose|pull|prune)|systemctl|reboot|shutdown|rm -rf|kill /);
  assert.doesNotMatch(workflow, /Config\.Env\}\}[^\n]*(?<!range )(?<!\.)\bprintenv\b/);
  assert.match(workflow, /set \+x/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|schedule):/m);
  assert.match(workflow, /permissions:\n  contents: read/);
});
