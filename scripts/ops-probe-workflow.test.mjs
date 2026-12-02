import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";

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
  assert.doesNotMatch(workflow, /docker (restart|stop|start|kill|rm|run|compose|pull|prune)|systemctl|reboot|shutdown|rm -rf|kill /);
  // docker exec appears exactly three times: BRA-159 rls psql, BRA-162 backup-health backup container (ls/stat/gzip -t) and its read-only psql.
  assert.equal((workflow.match(/docker exec/g) ?? []).length, 3);
  assert.match(workflow, /docker exec -i \\\n\s+-e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000[^']*' \\\n\s+"\$names" psql -X -q -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod 2>\/dev\/null <<'SQL'/);
  assert.doesNotMatch(workflow, /printenv/);
  assert.match(workflow, /set \+x/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|schedule):/m);
  assert.match(workflow, /permissions:\n  contents: read/);
});

// ---- BRA-159 rls-readout ----
const rlsSql = () => {
  const m = workflow.match(/<<'SQL'\n([\s\S]*?)\n\s+SQL\n/);
  assert.ok(m, "SQL block present");
  return m[1].split("\n").map((l) => l.trim()).filter(Boolean);
};

test("rls-readout SQL is a fixed read-only list: begin read only, selects, commit; no write/DDL/session changes", () => {
  const lines = rlsSql();
  assert.equal(lines[0], "begin read only;");
  assert.equal(lines.at(-1), "commit;");
  for (const l of lines.slice(1, -1)) {
    assert.match(l, /^select '/, `non-select statement: ${l}`);
    assert.ok(l.endsWith(";"));
  }
  const all = lines.join("\n");
  assert.doesNotMatch(all, /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|vacuum|reindex|call|do|set|reset|lock|listen|notify|prepare|execute)\b/i);
  assert.doesNotMatch(all, /pg_read_file|pg_ls_dir|lo_import|dblink|pg_stat_activity|current_setting|\bpassword\b|rolpassword|pg_authid|pg_shadow|conninfo|inet_server|inet_client/i);
});

test("rls-readout never selects role names, table names or connection strings", () => {
  const all = rlsSql().join("\n");
  // Only label-prefixed aggregates/booleans, plus the migration list that stays in a private file.
  for (const l of rlsSql().slice(1, -1)) assert.match(l, /^select '(probe_role_|app_role_|tables_|runs_null_tenant=|approvals_null_tenant=|MIG\|)/);
  assert.doesNotMatch(all, /rolname\s*\|\||relname\s*\|\||tablename|usename|current_user\s*\|\||inet_|pg_get_userbyid\(c\.relowner\)\s*\|\|/i);
});

// Run the runner-side filter exactly as shipped, against a hostile raw file.
function runRlsFilter(raw, migrations) {
  const m = workflow.match(/( {12}labels="[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "runner-side filter present");
  const dir = mkdtempSync(join(tmpdir(), "rls-readout-"));
  try {
    for (const [name, content] of Object.entries(migrations)) {
      mkdirSync(join(dir, "packages/db/prisma/migrations", name), { recursive: true });
      writeFileSync(join(dir, "packages/db/prisma/migrations", name, "migration.sql"), content);
    }
    mkdirSync(join(dir, "packages/db/prisma/migrations"), { recursive: true });
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("rls-readout public output is bound to fixed labels; hostile raw lines and names never appear", () => {
  const raw = [
    "probe_role_superuser=false", "probe_role_bypassrls=secret_role_name", "app_role_exists=true", "app_role_login=true",
    "tables_total=67", "tables_owned_by_connection_role=67", "tables_rls_enabled=60", "tables_rls_forced=0",
    "runs_null_tenant=3", "approvals_null_tenant=0", "postgres://u:pw@host/db", "rolname=aicos_app",
    `MIG|a_one|${sha("A")}`, `MIG|b_two|${"0".repeat(64)}`, `MIG|zzz_gone|${sha("Z")}`,
    `MIG|../../etc/passwd|${sha("P")}`, "MIG|c d|nothex", "garbage line",
  ].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", b_two: "B", c_three: "C" });
  const lines = out.split("\n").filter(Boolean);
  for (const l of lines) assert.match(l, /^[a-z_]+=(true|false|[0-9]+|unavailable)$/, `unsafe line: ${l}`);
  const get = (k) => lines.find((l) => l.startsWith(`${k}=`));
  assert.equal(get("probe_role_superuser"), "probe_role_superuser=false");
  assert.equal(get("probe_role_bypassrls"), "probe_role_bypassrls=unavailable");
  assert.equal(get("app_role_superuser"), "app_role_superuser=unavailable");
  assert.equal(get("migration_checksum_match"), "migration_checksum_match=1");
  assert.equal(get("migration_checksum_mismatch"), "migration_checksum_mismatch=1");
  assert.equal(get("migration_applied_not_in_repo"), "migration_applied_not_in_repo=1");
  assert.equal(get("migration_repo_not_applied"), "migration_repo_not_applied=1");
  for (const bad of ["secret_role_name", "postgres://", "aicos_app", "a_one", "b_two", "zzz_gone", "passwd", "pw@"]) {
    assert.ok(!out.includes(bad), `leaked: ${bad}`);
  }
});

test("rls-readout passes only the fixed container sentinels through and reads nothing else", () => {
  assert.equal(runRlsFilter("postgres container: ambiguous\n", {}), "postgres container: ambiguous\n");
  assert.equal(runRlsFilter("postgres container: not found\n", {}), "postgres container: not found\n");
});

test("rls-readout writes raw output only to a private temp file and removes it", () => {
  assert.match(workflow, /<<'REMOTE_RLS' > "\$raw_out"/);
  assert.match(workflow, /rm -f -- "\$identity_file" "\$known_hosts_file" "\$probe_out" "\$raw_out"/);
  const block = workflow.match(/<<'REMOTE_RLS'[\s\S]*?\n\s+REMOTE_RLS\n/)[0];
  assert.doesNotMatch(block, /\btee\b/);
  assert.match(workflow, /if: inputs\.mode == 'rls-readout'\n\s+uses: actions\/checkout@v4\n\s+with:\n\s+persist-credentials: false/);
});

test("rls-readout SQL uses only allowlisted relations and functions (no pg_*/set_config/nextval/advisory side effects)", () => {
  const RELATIONS = new Set(["pg_roles", "pg_class", "pg_namespace", "public.runs", "public.approvals", "public._prisma_migrations"]);
  const FUNCTIONS = new Set(["count", "coalesce", "bool_or", "pg_get_userbyid"]);
  for (const l of rlsSql().slice(1, -1)) {
    for (const rel of l.match(/\b(?:from|join)\s+([a-z_.]+)/gi) ?? []) {
      assert.ok(RELATIONS.has(rel.replace(/^(from|join)\s+/i, "")), `relation not allowlisted: ${rel} in ${l}`);
    }
    // strip quoted literals, then look at every identifier followed by "("
    const bare = l.replace(/'[^']*'/g, "''");
    for (const fn of bare.match(/\b[a-z_][a-z0-9_]*\s*\(/gi) ?? []) {
      assert.ok(FUNCTIONS.has(fn.replace(/\s*\($/, "").toLowerCase()), `function not allowlisted: ${fn} in ${l}`);
    }
  }
});

test("rls-readout heredoc terminators sit at column 0 after YAML dedent", () => {
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^SQL$/m);
  assert.match(dedented, /^REMOTE_RLS$/m);
  assert.match(dedented, /^REMOTE_ENV$/m);
  assert.match(dedented, /^REMOTE$/m);
});

test("rls-readout filter: no migration rows is 'unavailable', not 'nothing applied'; strict hex/name; duplicates ok", () => {
  const empty = runRlsFilter("probe_role_superuser=false\n", { a_one: "A" });
  for (const k of ["match", "mismatch", "applied_not_in_repo", "repo_not_applied"]) {
    assert.match(empty, new RegExp(`^migration_${k === "match" || k === "mismatch" ? "checksum_" : ""}${k}=unavailable$`, "m"));
  }
  const raw = [
    `MIG|a_one|${sha("A").toUpperCase()}`, `MIG|a_one|${sha("A").slice(0, 63)}`, `MIG|a_one|${sha("A")}0`, `MIG|a-one|${sha("A")}`,
    `MIG|a_one|${sha("A")}`, `MIG|a_one|${sha("A")}`, "probe_role_superuser=true", "probe_role_superuser=false",
  ].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", b_two: "B" });
  assert.match(out, /^probe_role_superuser=true$/m); // first line of a label wins
  assert.match(out, /^migration_checksum_match=2$/m); // only the two exact lowercase-hex rows
  assert.doesNotMatch(out, /=-/);
  // The clamp really runs: one repo directory, two identical applied rows => 1+1 > 1, clamped to 0.
  const clamp = runRlsFilter(`MIG|a_one|${sha("A")}\nMIG|a_one|${sha("A")}\n`, { a_one: "A" });
  assert.match(clamp, /^migration_checksum_match=2$/m);
  assert.match(clamp, /^migration_repo_not_applied=0$/m);
  // mismatch and applied-not-in-repo paths are asserted too.
  const paths = runRlsFilter(`MIG|b_two|${"0".repeat(64)}\nMIG|gone_x|${sha("G")}\n`, { b_two: "B" });
  assert.match(paths, /^migration_checksum_mismatch=1$/m);
  assert.match(paths, /^migration_applied_not_in_repo=1$/m);
  assert.match(paths, /^migration_checksum_match=0$/m);
});

// ---- API role vs probe role (server-side comparison) ----
function runApiRoleAwk(input) {
  const m = workflow.match(/awk -v probe=aicos '([\s\S]*?)' 2>\/dev\/null\n\s+else\n\s+echo "api_db_user_matches_probe_role=unavailable"/);
  assert.ok(m, "api role awk present");
  const r = spawnSync("awk", ["-v", "probe=aicos", m[1]], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const MATCH = (v) => `api_db_user_matches_probe_role=${v}\n`;
const ROLE_LINE = /^api_db_user_matches_probe_role=(true|false|unavailable)$/;

test("api role comparison: default compose shape (probe/owner role) is true; another role is false", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/aicos_prod?schema=public\nNODE_ENV=production\n"), MATCH("true"));
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos_app:PW@postgres:5432/aicos_prod\n"), MATCH("false"));
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://AICOS:PW@postgres:5432/x\n"), MATCH("false")); // case-sensitive
});

test("api role comparison: password edge cases and CRLF never change the answer or leak", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:p@ss@postgres:5432/x\n"), MATCH("true")); // '@' in password
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos@postgres:5432/x\n"), MATCH("true")); // no password
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/x\r\n"), MATCH("true")); // CRLF
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://other:PW@h/x\nDATABASE_URL=postgresql://aicos:PW@h/x\n"), MATCH("true")); // last wins, as in docker
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/x"), MATCH("true")); // no trailing newline
});

test("api role comparison: the container's RUNTIME_DATABASE_URL is deliberately ignored (compose does not pass it)", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@h/x\nRUNTIME_DATABASE_URL=postgresql://aicos_app:PW@h/x\n"), MATCH("true"));
  assert.doesNotMatch(workflow, /runtime_db_user/);
});

test("api role comparison: unparsable or missing values are unavailable; nothing but the fixed words ever prints", () => {
  assert.equal(runApiRoleAwk(""), MATCH("unavailable"));
  assert.equal(runApiRoleAwk("NODE_ENV=production\n"), MATCH("unavailable"));
  for (const bad of ["DATABASE_URL=host=db password=PW user=aicos", "DATABASE_URL=postgres://dbhost:5432/x", "DATABASE_URL=:pw@h",
    "XDATABASE_URL=postgres://aicos:pw@h/x", "DATABASE_URL=postgres://aicos%40x:pw@h/x", "DATABASE_URL=postgres://aicos:p/w@h/x"]) {
    assert.equal(runApiRoleAwk(bad + "\n"), MATCH("unavailable"), bad);
  }
  const out = runApiRoleAwk(["DATABASE_URL=host=db password=PW user=aicos", "-----BEGIN PRIVATE KEY-----", "DATABASE_URL=postgres://dbhost:5432/x"].join("\n") + "\n");
  for (const l of out.split("\n").filter(Boolean)) assert.match(l, ROLE_LINE, `unsafe line: ${l}`);
  for (const bad of ["PW", "dbhost", "aicos", "PRIVATE"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("api role line passes the runner filter only with its own fixed words", () => {
  assert.match(runRlsFilter("api_db_user_matches_probe_role=true\n", {}), /^api_db_user_matches_probe_role=true$/m);
  assert.match(runRlsFilter("api_db_user_matches_probe_role=same\n", {}), /^api_db_user_matches_probe_role=unavailable$/m);
  assert.match(runRlsFilter("api_db_user_matches_probe_role=aicos\n", {}), /^api_db_user_matches_probe_role=unavailable$/m);
});

test("api role block: awk stderr is discarded and only a single api container is inspected", () => {
  const block = workflow.match(/api_names="[\s\S]*?\n\s+fi\n/)[0];
  assert.match(block, /api_count/);
  assert.match(block, /-eq 1/);
  assert.match(block, /docker inspect[^\n]*2>\/dev\/null/);
  assert.match(block, /' 2>\/dev\/null\n/);
});

// ---- BRA-162 backup-health ----
const backupBlock = () => workflow.match(/<<'REMOTE_BACKUP' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_BACKUP\n/)[1];

test("backup-health is a dispatch option and a validated mode", () => {
  assert.match(workflow, /- backup-health\n/);
  assert.match(workflow, /"\$PROBE_MODE" == backup-health( \|\| "\$PROBE_MODE" == [a-z-]+)* \]\]/);
  assert.match(workflow, /BRA-162\. Is the production backup healthy TODAY/);
});

test("backup-health remote script is read-only: no write/delete/restart/dump, only fixed-label echoes", () => {
  const b = backupBlock();
  assert.doesNotMatch(b, /\b(rm|mv|cp|tee|dd|touch|mkdir|pg_dump|pg_restore|aws|kill|reboot)\b|docker (restart|stop|start|kill|rm|run|pull|prune|compose)|printenv|\.Config\.Env/);
  assert.doesNotMatch(b, /> *\/backups/);
  for (const l of b.split("\n").filter((x) => !x.trim().startsWith("num()"))) {
    for (const m of l.matchAll(/echo "([^"]*)"/g)) assert.match(m[1], /^[a-z0-9_]+=(\$|[a-z_]+$)/, `unsafe echo: ${l.trim()}`);
  }
  assert.match(b, /docker exec "\$bk" sh -c '/);
  assert.match(b, /timeout 60 nice -n 19 \$IO gzip -t/);
  assert.match(b, /default_transaction_read_only=on -c statement_timeout=5000/);
  assert.match(b, /begin read only;[\s\S]*pg_database_size[\s\S]*public\.memory_embeddings[\s\S]*commit;/);
});

// Run the inner container script against a fake /backups, with portable stat/timeout/nice shims.
function runInner({ files = {}, partial = [], env = {}, ageHours = 1 }) {
  const m = backupBlock().match(/docker exec "\$bk" sh -c '\n([\s\S]*?)\n\s+' 2>\/dev\/null/);
  assert.ok(m, "inner script present");
  const dir = mkdtempSync(join(tmpdir(), "backup-health-"));
  try {
    mkdirSync(join(dir, "backups"));
    mkdirSync(join(dir, "bin"));
    for (const [n, c] of Object.entries(files)) {
      writeFileSync(join(dir, "backups", n), c);
      const t = new Date(Date.now() - ageHours * 3600 * 1000 - 60000);
      spawnSync("touch", ["-t", [t.getFullYear(), t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes()].map((n, i) => String(n).padStart(i ? 2 : 4, "0")).join(""), join(dir, "backups", n)]);
    }
    for (const p of partial) writeFileSync(join(dir, "backups", p), "x");
    const mac = process.platform === "darwin";
    writeFileSync(join(dir, "bin/stat"), `#!/bin/sh\ncase "$2" in %s) exec /usr/bin/stat ${mac ? "-f %z" : "-c %s"} "$3";; %Y) exec /usr/bin/stat ${mac ? "-f %m" : "-c %Y"} "$3";; esac\n`, { mode: 0o755 });
    writeFileSync(join(dir, "bin/timeout"), "#!/bin/sh\nshift\nexec \"$@\"\n", { mode: 0o755 });
    writeFileSync(join(dir, "bin/nice"), "#!/bin/sh\nshift 2\nexec \"$@\"\n", { mode: 0o755 });
    const script = m[1].replaceAll("/backups", `${dir}/backups`);
    const r = spawnSync("sh", ["-c", script], { env: { PATH: `${dir}/bin:/usr/bin:/bin`, ...env }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const goodGz = () => gzipSync(randomBytes(6000));

test("backup-health inner script: healthy dump is reported with numbers and yes only", () => {
  const out = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": goodGz() }, ageHours: 3, env: { BACKUP_S3_BUCKET: "", AWS_ACCESS_KEY_ID: "placeholder-not-a-real-id" } });
  assert.match(out, /^local_dumps=1$/m);
  assert.match(out, /^partial_files_left=0$/m);
  assert.match(out, /^newest_dump_age_hours=[234]$/m);
  assert.match(out, /^newest_dump_non_empty=yes$/m);
  assert.match(out, /^newest_dump_gzip_valid=yes$/m);
  assert.match(out, /^offsite_bucket=empty$/m);
  assert.match(out, /^offsite_key=set$/m);
  assert.doesNotMatch(out, /placeholder|aicos_prod_|sql\.gz|\//);
});

test("backup-health inner script: corrupt and header-only dumps are not healthy; leftovers counted; unset env", () => {
  const out = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": Buffer.from("not gzip".repeat(300)), "aicos_prod_20261130-100000.sql.gz": goodGz() }, partial: ["aicos_prod_20261201-110000.sql.gz.part.123"] });
  assert.match(out, /^local_dumps=2$/m);
  assert.match(out, /^partial_files_left=1$/m);
  assert.match(out, /^newest_dump_non_empty=yes$/m);
  assert.match(out, /^newest_dump_gzip_valid=no$/m);
  assert.match(out, /^offsite_bucket=unset$/m);
  assert.match(out, /^offsite_key=unset$/m);
  const tiny = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": gzipSync(Buffer.alloc(0)) } });
  assert.match(tiny, /^newest_dump_non_empty=no$/m);
});

test("backup-health inner script: no dumps prints only counters", () => {
  const out = runInner({});
  assert.match(out, /^local_dumps=0$/m);
  assert.doesNotMatch(out, /newest_dump_/);
});

// Run the runner-side filter exactly as shipped, against hostile raw output.
function runBackupFilter(raw) {
  const m = workflow.match(/( {12}labels="backup_container_state[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "backup-health runner filter present");
  const dir = mkdtempSync(join(tmpdir(), "backup-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const BH_LABELS = ["backup_container_state", "local_dumps", "newest_dump_age_hours", "newest_dump_size_mb", "newest_dump_non_empty", "newest_dump_gzip_valid", "partial_files_left", "offsite_bucket", "offsite_key", "log_dump_done", "log_dump_failed", "log_retention_removed", "offsite_last_upload_age_hours", "db_size_mb", "host_disk_free_mb", "host_mem_available_mb", "postgres_mem_limit_mb", "memory_embeddings_rows", "postgres_oom_24h", "postgres_starts_24h", "api_oom_24h", "api_starts_24h"];

test("backup-health filter: always the fixed labels in order; anything else becomes unavailable; no value leaks", () => {
  const raw = [
    "backup_container_state=running", "local_dumps=7", "newest_dump_age_hours=5", "newest_dump_non_empty=yes",
    "newest_dump_gzip_valid=yes", "offsite_bucket=some-bucket-name", "offsite_key=set", "log_dump_done=3",
    "log_dump_failed=0 trailing words", "db_size_mb=1234", "evil_label=whatever", "scheme-like/path.gz", "api_oom_24h=-",
  ].join("\n");
  const out = runBackupFilter(raw);
  const lines = out.split("\n").filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split("=")[0]), BH_LABELS);
  assert.match(out, /^offsite_bucket=unavailable$/m);
  assert.match(out, /^log_dump_failed=unavailable$/m);
  assert.match(out, /^api_oom_24h=unavailable$/m);
  assert.match(out, /^db_size_mb=1234$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=none\n"), /^offsite_last_upload_age_hours=none$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=unset\n"), /^offsite_last_upload_age_hours=unset$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=my-bucket\n"), /^offsite_last_upload_age_hours=unavailable$/m);
  assert.doesNotMatch(out, /some-bucket-name|trailing|scheme-like|evil/);
  const re = /^(backup_container_state=(running|not_running|not_found|ambiguous)|newest_dump_non_empty=(yes|no|unavailable)|newest_dump_gzip_valid=(yes|no|unavailable)|offsite_(bucket|key)=(set|empty|unset|unavailable)|offsite_last_upload_age_hours=(none|unset)|[a-z0-9_]+=(-?[0-9]+|unavailable))$/;
  for (const l of lines) assert.match(l, re);
});

test("backup-health heredoc terminators sit at column 0 after YAML dedent", () => {
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_BACKUP$/m);
  assert.match(dedented, /^SQLB$/m);
});

// ---- BRA-183 mem-peaks ----
const memBlock = () => workflow.match(/<<'REMOTE_MEMPEAKS' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_MEMPEAKS\n/)[1];
const MIB = 1048576;
const ROLES = ["postgres", "api", "redis", "ui", "backup"];
const hexId = (c) => c.repeat(64);

test("mem-peaks is a dispatch option, a validated mode, and its heredoc terminator sits at column 0", () => {
  assert.match(workflow, /- mem-peaks\n/);
  assert.match(workflow, /"\$PROBE_MODE" == mem-peaks( \|\| "\$PROBE_MODE" == [a-z-]+)* \]\]/);
  assert.match(workflow, /elif \[\[ "\$PROBE_MODE" == mem-peaks \]\]; then/);
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_MEMPEAKS$/m);
});

test("mem-peaks remote script: fixed read-only command list; no exec, stats, writes, or event counters", () => {
  const b = memBlock();
  const code = b.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  // every docker call is one of three fixed shapes
  const dockerCalls = [...code.matchAll(/docker [^\n)]*/g)].map((x) => x[0].trim());
  assert.ok(dockerCalls.length >= 2);
  // anchored: nothing may follow the fixed arguments except the stderr discard (a pipe to grep is cut off first)
  for (const c of dockerCalls) assert.match(c.split(" | ")[0].trim(), /^docker (ps -a --format '\{\{\.Names\}\}'|inspect -f '\{\{\.Id\}\}' "\$names"|inspect -f '\{\{\.State\.StartedAt\}\}' "\$names"|system df --format '\{\{\.Type\}\}\|\{\{\.TotalCount\}\}\|\{\{\.Size\}\}'|info --format '\{\{\.DockerRootDir\}\}'|images -f dangling=true -q)( 2>\/dev\/null)?$/, c);
  assert.doesNotMatch(code, /docker (exec|stats|events|image\b|rmi|builder|buildx|network|volume|container|system prune|run|rm|stop|start|restart|kill|pull|prune|compose|cp|update)|\b(rm|mv|cp|tee|dd|touch|mkdir|pg_dump|kill|reboot|ssh|curl|wget|nc)\b|printenv|\.Config\.Env|_starts_24h|api_starts/);
  // no output redirection except to /dev/null
  assert.doesNotMatch(code.replaceAll("2>/dev/null", "").replaceAll(">/dev/null", ""), />/);
  // sudo is only ever used for docker
  for (const m of code.matchAll(/sudo -n (\S+)/g)) assert.equal(m[1], "docker");
});

// Run the remote script against a fake docker, fake cgroup tree, fake /proc and fake free.
const DISK_DEFAULT = { sdf: "Images|12|3.456GB\nContainers|5|120MB\nLocal Volumes|3|2.1GB\nBuild Cache|0|0B\n", sdfRc: 0, info: "/var/lib/docker\n", dangling: "sha256aaaa\nsha256bbbb\n", danglingRc: 0, rootDev: "64769", dockerDev: "64769", freeRoot: 5000, freeDocker: 5000 };
function runMem({ containers = {}, cgroups = {}, psi = null, vmstat = null, controllers = true, disk = {}, free ="              total        used        free      shared  buff/cache   available\nMem:           1910        1100         100          10         700         790\nSwap:          4095         300        3795\n" }) {
  const dir = mkdtempSync(join(tmpdir(), "mem-peaks-"));
  try {
    const bin = join(dir, "bin"), cg = join(dir, "cg"), fx = join(dir, "fx");
    for (const d of [bin, cg, fx, join(fx, "id"), join(fx, "started")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fx, "names"), Object.values(containers).map((c) => c.name).join("\n") + (Object.keys(containers).length ? "\n" : ""));
    for (const c of Object.values(containers)) {
      writeFileSync(join(fx, "id", encodeURIComponent(c.name)), c.id ?? "");
      writeFileSync(join(fx, "started", encodeURIComponent(c.name)), c.started ?? "");
    }
    for (const [rel, files] of Object.entries(cgroups)) {
      mkdirSync(join(cg, rel), { recursive: true });
      for (const [f, content] of Object.entries(files)) writeFileSync(join(cg, rel, f), content);
    }
    if (controllers) writeFileSync(join(cg, "cgroup.controllers"), "cpuset cpu io memory pids\n");
    if (psi !== null) writeFileSync(join(dir, "psi"), psi);
    if (vmstat !== null) writeFileSync(join(dir, "vmstat"), vmstat);
    const sh = (n, body) => writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    sh("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
    sh("docker", `echo "$*" >> "${dir}/docker.log"
enc() { printf %s "$1" | "${process.execPath}" -e "process.stdin.on('data',d=>process.stdout.write(encodeURIComponent(d.toString())))"; }
if [ "$1" = ps ] && [ "$2" = -a ] && [ "$3" = --format ] && [ "$4" = '{{.Names}}' ]; then cat "${fx}/names"
elif [ "$1" = inspect ] && [ "$2" = -f ] && [ "$3" = '{{.Id}}' ]; then cat "${fx}/id/$(enc "$4")"
elif [ "$1" = inspect ] && [ "$2" = -f ] && [ "$3" = '{{.State.StartedAt}}' ]; then cat "${fx}/started/$(enc "$4")"
elif [ "$1" = system ] && [ "$2" = df ] && [ "$3" = --format ] && [ "$4" = '{{.Type}}|{{.TotalCount}}|{{.Size}}' ]; then cat "${fx}/sdf"; exit $(cat "${fx}/sdf.rc")
elif [ "$1" = info ] && [ "$2" = --format ] && [ "$3" = '{{.DockerRootDir}}' ]; then cat "${fx}/info"
elif [ "$1" = images ] && [ "$2" = -f ] && [ "$3" = dangling=true ] && [ "$4" = -q ]; then cat "${fx}/dangling"; exit $(cat "${fx}/dangling.rc")
else exit 1; fi`);
    const dk = { ...DISK_DEFAULT, ...disk };
    writeFileSync(join(fx, "sdf"), dk.sdf); writeFileSync(join(fx, "sdf.rc"), String(dk.sdfRc));
    writeFileSync(join(fx, "info"), dk.info);
    writeFileSync(join(fx, "dangling"), dk.dangling); writeFileSync(join(fx, "dangling.rc"), String(dk.danglingRc));
    // stat -c %d PATH and df -Pm PATH: "/" is the root fs, any other path is the docker root
    sh("stat", `if [ "$1" = -c ] && [ "$2" = %d ]; then v="${dk.dockerDev ?? ""}"; if [ "$3" = / ]; then v="${dk.rootDev ?? ""}"; fi; if [ -z "$v" ]; then exit 1; fi; echo "$v"; else exit 1; fi`);
    sh("df", `if [ "$1" = -Pm ]; then v="${dk.freeDocker ?? ""}"; if [ "$2" = / ]; then v="${dk.freeRoot ?? ""}"; fi; if [ -z "$v" ]; then exit 1; fi; echo "Filesystem 1M-blocks Used Available Capacity Mounted on"; echo "/dev/x 99999 1 $v 5% /mnt"; else exit 1; fi`);
    sh("free", `printf '%s' '${free.replaceAll("'", "")}'`);
    sh("date", `if [ "$1" = -d ]; then "${process.execPath}" -e "const t=Date.parse(process.argv[1]); if(Number.isNaN(t)) process.exit(1); console.log(Math.floor(t/1000))" "$2"; else exec /bin/date "$@"; fi`);
    const script = memBlock().replaceAll("/sys/fs/cgroup", cg).replaceAll("/proc/pressure/memory", join(dir, "psi")).replaceAll("/proc/vmstat", join(dir, "vmstat"));
    const r = spawnSync("bash", ["-c", script], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, dir, log: existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "", touched: existsSync(join(dir, "x")) || existsSync(join(dir, "pwned")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const healthyFixture = (startedMs = Date.now() - 5 * 3600 * 1000 - 120000) => {
  const containers = {}, cgroups = {};
  const names = { postgres: "aicos-postgres-1", api: "aicos-api-1", redis: "aicos-redis-1", ui: "aicos-ui-1", backup: "aicos-postgres-backup-1" };
  ROLES.forEach((role, i) => {
    const id = hexId("0123456789abcdef"[i + 1]);
    containers[role] = { name: names[role], id, started: new Date(startedMs).toISOString().replace("Z", "123456Z") };
    cgroups[`system.slice/docker-${id}.scope`] = {
      "memory.current": String((100 + i) * MIB), "memory.peak": String((800 + i) * MIB), "memory.max": role === "ui" ? "max" : String(1024 * MIB),
      "memory.events": `low 0\nhigh 0\nmax 3\noom ${i}\noom_kill ${i}\n`, "memory.swap.current": String((5 + i) * MIB),
    };
  });
  return { containers, cgroups };
};
const MEM_LINE = /^(cgroup_mode=(v2|other)|root_and_docker_root_same_fs=(true|false|unavailable)|[a-z_0-9]+=([0-9]+|[0-9]+\.[0-9]+|unavailable))$/;

test("mem-peaks remote script: healthy host prints per-role numbers under fixed role labels and nothing else", () => {
  const { containers, cgroups } = healthyFixture();
  const r = runMem({ containers, cgroups, psi: "some avg10=0.10 avg60=1.25 avg300=0.50 total=99\nfull avg10=0.00 avg60=0.05 avg300=0.00 total=1\n", vmstat: "nr_free_pages 1\noom_kill 7\npgfault 3\n" });
  assert.match(r.out, /^cgroup_mode=v2$/m);
  ROLES.forEach((role, i) => {
    assert.match(r.out, new RegExp(`^${role}_mem_current_mib=${100 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_mem_peak_mib=${800 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_mem_limit_mib=${role === "ui" ? 0 : 1024}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_oom_kill_count=${i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_swap_current_mib=${5 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_started_hours_ago=[45]$`, "m"));
  });
  assert.match(r.out, /^host_mem_available_mib=790$/m);
  assert.match(r.out, /^host_swap_used_mib=300$/m);
  assert.match(r.out, /^host_psi_mem_some_avg60=1\.25$/m);
  assert.match(r.out, /^host_psi_mem_full_avg60=0\.05$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=7$/m);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out.split("\n").map((l) => l.split("=")[1]).join("\n"), /aicos|docker|scope|cg\/|0{20}|1{20}/);
  // "postgres" must not capture the backup container and vice versa; only the fixed commands ran
  for (const l of r.log.split("\n").filter(Boolean)) assert.match(l, /^(system df --format \{\{\.Type\}\}\|\{\{\.TotalCount\}\}\|\{\{\.Size\}\}|info --format \{\{\.DockerRootDir\}\}|images -f dangling=true -q|ps -a --format \{\{\.Names\}\}|inspect -f \{\{\.(Id|State\.StartedAt)\}\} aicos-[a-z-]+-1)$/, l);
});

test("mem-peaks remote script: old kernel (no memory.peak), missing files, ambiguous or absent containers are not guessed", () => {
  const { containers, cgroups } = healthyFixture();
  for (const k of Object.keys(cgroups)) delete cgroups[k]["memory.peak"];
  delete cgroups[`system.slice/docker-${containers.api.id}.scope`]["memory.events"];
  containers.redis = { name: "aicos-redis-1\nother-redis-2", id: hexId("a") }; // two matches => ambiguous
  delete containers.ui; // absent
  const r = runMem({ containers, cgroups, controllers: false });
  assert.match(r.out, /^cgroup_mode=other$/m);
  assert.doesNotMatch(r.out, /_mem_peak_mib=\d/);
  assert.match(r.out, /^postgres_mem_current_mib=100$/m);
  assert.match(r.out, /^api_oom_kill_count=unavailable$/m);
  assert.doesNotMatch(r.out, /^redis_|^ui_/m); // nothing printed; the runner filter reports unavailable
  assert.match(r.out, /^host_psi_mem_some_avg60=unavailable$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=unavailable$/m);
});

test("mem-peaks remote script: hostile container names, ids, cgroup files and start times never leak or execute", () => {
  // matching container names but hostile ids (short, traversal, non-hex, upper-case, empty) and start times
  const evilId = [hexId("a").slice(1), "../../../etc", hexId("g"), hexId("A"), ""];
  const containers = {};
  ROLES.forEach((role, i) => { containers[role] = { name: `aicos-${role}-1`, id: evilId[i], started: "2026-12-01T10:00:00Z; touch pwned" }; });
  // plus container names that look like commands: they match no role and must be ignored
  ["$(touch x)", "aicos-api-1; touch pwned", "`touch x`", "aicos-ui-1 evil"].forEach((n, i) => { containers[`x${i}`] = { name: n, id: hexId("c"), started: "" }; });
  const junkCg = { "memory.current": "12abc", "memory.peak": "-5", "memory.max": "9".repeat(40), "memory.events": "oom_kill $(touch x)\n", "memory.swap.current": "max" };
  const cgroups = { [`system.slice/docker-${hexId("b")}.scope`]: junkCg, [`docker/${hexId("0")}`]: junkCg };
  const r = runMem({ containers, cgroups, psi: "some avg60=abc;touch x\nfull avg60=1.2.3\n", vmstat: "oom_kill 99999999999999999999\n" });
  assert.equal(r.touched, false);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out, /touch|pwned|evil|etc|\$\(|`/);
  assert.match(r.out, /^host_psi_mem_some_avg60=unavailable$/m);
  assert.match(r.out, /^host_psi_mem_full_avg60=unavailable$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=unavailable$/m);
  // junk numbers in a real cgroup are unavailable, never a partial number
  const good = healthyFixture();
  good.cgroups[`system.slice/docker-${good.containers.postgres.id}.scope`] = junkCg;
  good.containers.postgres.started = "not a time";
  const g = runMem({ containers: good.containers, cgroups: good.cgroups });
  for (const f of ["postgres_mem_current_mib", "postgres_mem_peak_mib", "postgres_mem_limit_mib", "postgres_oom_kill_count", "postgres_swap_current_mib", "postgres_started_hours_ago"]) assert.match(g.out, new RegExp(`^${f}=unavailable$`, "m"), f);
});

test("mem-peaks remote script: leading zeros are decimal and a multi-line start time is refused", () => {
  const f = healthyFixture();
  const id = f.containers.postgres.id;
  f.cgroups[`system.slice/docker-${id}.scope`]["memory.current"] = "00000008" + "0".repeat(0) + String(9 * MIB).slice(1); // would be octal-invalid (08...) without 10#
  f.cgroups[`system.slice/docker-${id}.scope`]["memory.peak"] = "0" + String(300 * MIB);
  f.containers.postgres.started = `${new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 19)}Z\nsecond line`;
  const r = runMem(f);
  assert.match(r.out, /^postgres_mem_peak_mib=300$/m);
  assert.match(r.out, /^postgres_mem_current_mib=\d+$/m);
  assert.match(r.out, /^postgres_started_hours_ago=unavailable$/m);
});

// ---- BRA-208: image and disk numbers (read-only; no names, tags, digests, paths) ----
test("mem-peaks disk fields: healthy host prints image count and sizes, same-fs flag and free space as plain numbers", () => {
  const { containers, cgroups } = healthyFixture();
  const r = runMem({ containers, cgroups });
  assert.match(r.out, /^images_count=12$/m);
  assert.match(r.out, /^images_total_mb=3456$/m);
  assert.match(r.out, /^build_cache_mb=0$/m);
  assert.match(r.out, /^dangling_images_count=2$/m);
  assert.match(r.out, /^root_and_docker_root_same_fs=true$/m);
  assert.match(r.out, /^free_root_mb=5000$/m);
  assert.match(r.out, /^free_docker_root_mb=5000$/m);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out.split("\n").map((l) => l.split("=")[1]).join("\n"), /sha256|var\/lib|docker/);
  // a separate docker data disk
  const sep = runMem({ containers, cgroups, disk: { dockerDev: "64800", freeDocker: 1200 } });
  assert.match(sep.out, /^root_and_docker_root_same_fs=false$/m);
  assert.match(sep.out, /^free_docker_root_mb=1200$/m);
  // docker sizes: kB / MB / GB / TB and plain B, decimal, truncated
  const units = (s) => Number(runMem({ containers, cgroups, disk: { sdf: s } }).out.match(/^images_total_mb=(\w+)$/m)[1]);
  assert.equal(units("Images|1|512kB\nBuild Cache|0|0B\n"), 0);
  assert.equal(units("Images|1|250MB\nBuild Cache|0|0B\n"), 250);
  assert.equal(units("Images|1|1.5GB\nBuild Cache|0|0B\n"), 1500);
  assert.equal(units("Images|1|2TB\nBuild Cache|0|0B\n"), 2000000);
  assert.match(runMem({ containers, cgroups, disk: { sdf: "Images|1|1GB\nBuild Cache|3|7.25GB\n" } }).out, /^build_cache_mb=7250$/m);
});

test("mem-peaks disk fields: failures and hostile docker output give unavailable, never a guess or a leak", () => {
  const { containers, cgroups } = healthyFixture();
  // docker system df fails / prints nothing
  const none = runMem({ containers, cgroups, disk: { sdf: "", sdfRc: 1 } }).out;
  for (const f of ["images_count", "images_total_mb", "build_cache_mb"]) assert.match(none, new RegExp(`^${f}=unavailable$`, "m"), f);
  // hostile lines: image names, digests, shell text, huge or malformed numbers, a second Images row
  const hostile = runMem({ containers, cgroups, disk: { sdf: "Images|12abc|3GB; touch pwned\nImages|9|1GB\nBuild Cache|x|$(touch x)\nregistry.example.com/secret/app:tag@sha256:deadbeef|1|1MB\n" } });
  assert.equal(hostile.touched, false);
  assert.match(hostile.out, /^images_count=unavailable$/m);
  assert.match(hostile.out, /^images_total_mb=unavailable$/m);
  assert.match(hostile.out, /^build_cache_mb=unavailable$/m);
  assert.doesNotMatch(hostile.out, /example|secret|deadbeef|touch|pwned/);
  assert.match(runMem({ containers, cgroups, disk: { sdf: `Images|${"9".repeat(30)}|1MB\nBuild Cache|0|1e9MB\n` } }).out, /^images_count=unavailable$/m);
  // dangling: docker failure is unavailable, not 0
  assert.match(runMem({ containers, cgroups, disk: { dangling: "", danglingRc: 1 } }).out, /^dangling_images_count=unavailable$/m);
  assert.match(runMem({ containers, cgroups, disk: { dangling: "", danglingRc: 0 } }).out, /^dangling_images_count=0$/m);
  // docker root path: unreadable or hostile => the same-fs and free numbers are unavailable, and the path never prints
  for (const info of ["", "relative/path\n", "/var/lib/docker; touch pwned\n", "/var/lib/docker\n/etc\n", `/${"a".repeat(300)}\n`, "/var/lib/$(touch x)\n"]) {
    const o = runMem({ containers, cgroups, disk: { info } });
    assert.equal(o.touched, false, JSON.stringify(info));
    assert.match(o.out, /^root_and_docker_root_same_fs=unavailable$/m, JSON.stringify(info));
    assert.match(o.out, /^free_docker_root_mb=unavailable$/m, JSON.stringify(info));
    assert.match(o.out, /^free_root_mb=5000$/m);
    assert.doesNotMatch(o.out, /var|lib|etc|touch|relative/);
  }
  // stat / df unavailable
  const nostat = runMem({ containers, cgroups, disk: { rootDev: "", dockerDev: "" } }).out;
  assert.match(nostat, /^root_and_docker_root_same_fs=unavailable$/m);
  const nodf = runMem({ containers, cgroups, disk: { freeRoot: "", freeDocker: "" } }).out;
  assert.match(nodf, /^free_root_mb=unavailable$/m);
  assert.match(nodf, /^free_docker_root_mb=unavailable$/m);
  // junk device ids are not compared
  assert.match(runMem({ containers, cgroups, disk: { rootDev: "12abc", dockerDev: "12abc" } }).out, /^root_and_docker_root_same_fs=unavailable$/m);
});

// The runner-side filter, exactly as shipped, against hostile raw output.
function runMemFilter(raw) {
  const m = workflow.match(/( {12}labels="cgroup_mode"[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "mem-peaks runner filter present");
  const dir = mkdtempSync(join(tmpdir(), "mem-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const MEM_LABELS = ["cgroup_mode", ...ROLES.flatMap((r) => ["mem_current_mib", "mem_peak_mib", "mem_limit_mib", "oom_kill_count", "swap_current_mib", "started_hours_ago"].map((s) => `${r}_${s}`)), "host_mem_available_mib", "host_swap_used_mib", "host_psi_mem_some_avg60", "host_psi_mem_full_avg60", "host_oom_kill_since_boot", "images_count", "images_total_mb", "dangling_images_count", "build_cache_mb", "root_and_docker_root_same_fs", "free_root_mb", "free_docker_root_mb"];

test("mem-peaks filter: always the fixed labels in order; unknown or malformed lines become unavailable", () => {
  const { containers, cgroups } = healthyFixture();
  const raw = runMem({ containers, cgroups, psi: "some avg60=0.50\nfull avg60=0.00\n", vmstat: "oom_kill 0\n" }).out;
  const out = runMemFilter(raw + "evil_label=1\naicos-api-1=5\napi_mem_peak_mib=12 MiB\npostgres_oom_kill_count=3; ls\nhost_psi_mem_some_avg60=high\ncgroup_mode=v1\nui_mem_limit_mib=/sys/fs/cgroup/x\n");
  const lines = out.split("\n").filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split("=")[0]), MEM_LABELS);
  for (const l of lines) assert.match(l, MEM_LINE, l);
  assert.match(out, /^api_mem_peak_mib=801$/m); // first well-formed line wins over a later malformed one
  assert.match(out, /^postgres_oom_kill_count=0$/m);
  assert.match(out, /^host_psi_mem_some_avg60=0\.50$/m);
  assert.match(out, /^cgroup_mode=v2$/m);
  assert.match(out, /^ui_mem_limit_mib=0$/m);
  assert.doesNotMatch(out, /evil|aicos|12 MiB|; ls|sys\/fs/);
  // all-missing raw output still yields every label, all unavailable
  const empty = runMemFilter("").split("\n").filter(Boolean);
  assert.deepEqual(empty.map((l) => l.split("=")[0]), MEM_LABELS);
  assert.ok(empty.every((l) => l.endsWith("=unavailable")));
  // injected value shapes are refused
  const inj = runMemFilter("cgroup_mode=v2\nredis_mem_current_mib=5\nredis_mem_current_mib=6;id\nhost_mem_available_mib=\nhost_mem_available_mib=1e3\n");
  assert.match(inj, /^redis_mem_current_mib=5$/m);
  assert.match(inj, /^host_mem_available_mib=unavailable$/m);
});
