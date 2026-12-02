// BRA-108 (3a): tests of scripts/test-account-erase-remote.sh against a REAL PostgreSQL.
// A throw-away cluster (initdb on a free port, trust auth, 127.0.0.1 only, inside a test-created temp directory)
// plays the production database. Its schema is a minimal stand-in with the same table/column names, the same enum
// types and the same ON DELETE CASCADE foreign keys as packages/db (the static suite scripts/test-account-erase
// .test.mjs checks the script's table list against schema.prisma). The script runs UNCHANGED, fed on stdin as
// production does (`bash -s -- plan|apply ...`); only the host plumbing is faked on PATH: sudo, docker (`ps`, and
// `exec ... psql` forwarded to the real psql of the cluster), flock, pgrep.
//
// What is real: PostgreSQL (transactions, READ ONLY, foreign-key cascades, psql \gset/\if, triggers), bash.
// What is NOT (stated so nobody reads more into a green run): the container boundary, the real production data
// (nothing there is read), the application's other tables (only the ones the script names exist), and the
// production role's privileges (here the role is a superuser).
// Skipped, with the reason printed, when no PostgreSQL server binaries are available or when run as root.
// CI sets REQUIRE_REAL_PG=1: there a skip is a failure.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/test-account-erase-remote.sh");
const scriptText = readFileSync(SCRIPT, "utf8");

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
if (skipReason) console.log("# test-account-erase real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres test-account-erase tests cannot run: " + skipReason);
  });
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port;
const pg = (bin) => join(PGBIN, bin);
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db, "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 200) + " " + r.stderr);
  return r.stdout.trim();
}
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });

// Tables the script names (single source: its own DIRECT_TABLES array).
const DIRECT = scriptText.match(/readonly -a DIRECT_TABLES=\(([^)]+)\)/)[1].split(/\s+/).filter(Boolean);
const PAYMENT_TABLES = ["mobile_subscriptions", "google_purchase_aliases", "pipeline_licenses", "entitlement_events"];

const SCHEMA = `
CREATE ROLE aicos LOGIN SUPERUSER;
CREATE TYPE "Plan" AS ENUM ('INDIVIDUAL','TEAM','MANUAL_REVIEW','FREE','CREATOR','PRO','BUSINESS','ENTERPRISE');
CREATE TYPE "UserRole" AS ENUM ('OWNER','ADMIN','MEMBER');
CREATE TABLE tenants (id text PRIMARY KEY, plan "Plan" NOT NULL DEFAULT 'FREE', stripe_customer_id text, stripe_subscription_id text, created_at timestamp(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
CREATE TABLE users (id text PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, email text NOT NULL UNIQUE,
  role "UserRole" NOT NULL DEFAULT 'MEMBER', apple_id text, google_id text, github_id text, oidc_subject text, created_at timestamp(3) NOT NULL DEFAULT (now() AT TIME ZONE 'UTC'));
${DIRECT.map((t) => `CREATE TABLE ${t} (id bigserial PRIMARY KEY, tenant_id text NOT NULL REFERENCES tenants(id) ON DELETE CASCADE, note text);`).join("\n")}
-- a deeper chain (company -> run -> approval), as in production: reached only through the cascade
CREATE TABLE runs (id bigserial PRIMARY KEY, company_id bigint NOT NULL REFERENCES companies(id) ON DELETE CASCADE, tenant_id text);
CREATE TABLE approvals (id bigserial PRIMARY KEY, run_id bigint NOT NULL REFERENCES runs(id) ON DELETE CASCADE, tenant_id text,
  decided_by text REFERENCES users(id) ON DELETE SET NULL);
-- the user-side links of the production schema (company_members.user_id CASCADE, job_messages.author_user_id SET NULL)
ALTER TABLE company_members ADD COLUMN user_id text REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE job_messages ADD COLUMN author_user_id text REFERENCES users(id) ON DELETE SET NULL;
CREATE TABLE push_sessions (id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE, tenant_id text);
-- no foreign key to the tenant: the "B set"
CREATE TABLE referrals (id bigserial PRIMARY KEY, referrer_tenant_id text, referred_tenant_id text);
CREATE TABLE template_ratings (id bigserial PRIMARY KEY, tenant_id text);
CREATE TABLE template_installs (id bigserial PRIMARY KEY, tenant_id text);
CREATE TABLE tenant_connectors (id bigserial PRIMARY KEY, tenant_id text);
CREATE TABLE web_research_sessions (id bigserial PRIMARY KEY, tenant_id text);
CREATE TABLE skill_publishers (id bigserial PRIMARY KEY, user_id text);
CREATE TABLE skill_reports (id bigserial PRIMARY KEY, reporter_user_id text NOT NULL);
CREATE TABLE skill_versions (id bigserial PRIMARY KEY, reviewed_by text);
CREATE TABLE push_token_fences (token_hash text PRIMARY KEY, session_id text);
CREATE TABLE company_templates (id bigserial PRIMARY KEY, publisher_tenant_id text);
CREATE TABLE connectors (id bigserial PRIMARY KEY, publisher_tenant_id text);
CREATE TABLE erasure_tombstones (subject_kind text NOT NULL, subject_hash text NOT NULL, erased_at timestamp(3) NOT NULL, expires_at timestamp(3) NOT NULL, PRIMARY KEY (subject_kind, subject_hash));
`;

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-erase-realpg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  sql("CREATE DATABASE aicos_template", "postgres");
  sql(SCHEMA, "aicos_template");
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

// ---- fixtures ---------------------------------------------------------------------------------------------------
const epoch = (iso) => Math.floor(Date.parse(iso) / 1000);
const iso = (ms) => new Date(ms).toISOString();
let seq = 0;
const q = (v) => (v === null || v === undefined ? "NULL" : `'${String(v).replaceAll("'", "''")}'`);
const sha12 = (ids) => createHash("sha256").update([...ids].sort().join(",")).digest("hex").slice(0, 12);
const sha = (s) => createHash("sha256").update(s).digest("hex");

/** A tenant with one user, in the window and with the pattern by default. Every field can be overridden. */
function acct(o = {}) {
  const n = ++seq;
  // Default 13:03:45 (inside the window, and different from every explicit time used by three() and the n-account
  // test, because the e-mail address is derived from the second and must stay unique).
  const created = o.created ?? "2026-12-01T13:03:45Z";
  const a = {
    n, tenantId: o.tenantId ?? `ctn${n}zq${n * 7}`, userId: o.userId ?? `cus${n}xk${n * 13}`,
    email: o.email ?? `bra-sec-readback-${epoch(created) + (o.skew ?? 0)}@example.invalid`,
    created, tenantCreated: o.tenantCreated ?? iso(Date.parse(created) - 1000),
    role: o.role ?? "OWNER", plan: o.plan ?? "FREE", stripeCustomer: o.stripeCustomer ?? null, stripeSub: o.stripeSub ?? null,
    apple: o.apple ?? null, google: o.google ?? null, github: o.github ?? null, oidc: o.oidc ?? null,
    extraUsers: o.extraUsers ?? 0, payment: o.payment ?? null, b: o.b ?? {},
  };
  return a;
}
function seedSql(accounts) {
  const out = [];
  for (const a of accounts) {
    out.push(`INSERT INTO tenants VALUES (${q(a.tenantId)}, ${q(a.plan)}, ${q(a.stripeCustomer)}, ${q(a.stripeSub)}, ${q(a.tenantCreated)});`);
    out.push(`INSERT INTO users VALUES (${q(a.userId)}, ${q(a.tenantId)}, ${q(a.email)}, ${q(a.role)}, ${q(a.apple)}, ${q(a.google)}, ${q(a.github)}, ${q(a.oidc)}, ${q(a.created)});`);
    for (let i = 0; i < a.extraUsers; i++) out.push(`INSERT INTO users VALUES (${q(`${a.userId}x${i}`)}, ${q(a.tenantId)}, ${q(`member${i}-${a.n}@example.test`)}, 'MEMBER', NULL, NULL, NULL, NULL, ${q(a.created)});`);
    for (const t of DIRECT) {
      if (PAYMENT_TABLES.includes(t) && a.payment !== t) continue;
      out.push(`INSERT INTO ${t} (tenant_id, note) VALUES (${q(a.tenantId)}, 'n');`);
    }
    out.push(`INSERT INTO runs (company_id, tenant_id) SELECT id, tenant_id FROM companies WHERE tenant_id = ${q(a.tenantId)};`);
    out.push(`INSERT INTO approvals (run_id, tenant_id) SELECT id, tenant_id FROM runs WHERE tenant_id = ${q(a.tenantId)};`);
    out.push(`INSERT INTO push_sessions (id, user_id, tenant_id) VALUES (${q("ps-" + a.userId)}, ${q(a.userId)}, ${q(a.tenantId)});`);
    for (const [table, n] of Object.entries(a.b)) {
      for (let i = 0; i < n; i++) {
        if (table === "referrals_out") out.push(`INSERT INTO referrals (referrer_tenant_id, referred_tenant_id) VALUES (${q(a.tenantId)}, 'other');`);
        else if (table === "referrals_in") out.push(`INSERT INTO referrals (referrer_tenant_id, referred_tenant_id) VALUES ('other', ${q(a.tenantId)});`);
        else if (table === "skill_publishers") out.push(`INSERT INTO skill_publishers (user_id) VALUES (${q(a.userId)});`);
        else if (table === "skill_reports") out.push(`INSERT INTO skill_reports (reporter_user_id) VALUES (${q(a.userId)});`);
        else if (table === "skill_versions") out.push(`INSERT INTO skill_versions (reviewed_by) VALUES (${q(a.userId)});`);
        else if (table === "push_token_fences") out.push(`INSERT INTO push_token_fences (token_hash, session_id) VALUES (${q("th-" + a.userId)}, ${q("ps-" + a.userId)});`);
        else if (table === "company_templates" || table === "connectors") out.push(`INSERT INTO ${table} (publisher_tenant_id) VALUES (${q(a.tenantId)});`);
        else out.push(`INSERT INTO ${table} (tenant_id) VALUES (${q(a.tenantId)});`);
      }
    }
  }
  return out.join("\n");
}
/** Fresh database from the template, filled with `accounts` and a fixed set of ordinary accounts. */
function seed(accounts, { extraSql = "" } = {}) {
  sql("DROP DATABASE IF EXISTS aicos_prod WITH (FORCE)", "postgres");
  sql("CREATE DATABASE aicos_prod TEMPLATE aicos_template", "postgres");
  const ordinary = [
    acct({ email: "founder@example.test", created: "2026-12-01T13:00:30Z" }), // in the window, wrong pattern
    acct({ email: "bra-sec-readback-abc@example.invalid" }),                // non-digit suffix: no pattern match
    acct({ email: "BRA-SEC-READBACK-1796130000@example.invalid" }),         // upper case: no pattern match
    acct({ email: "x-bra-sec-readback-1796130000@example.invalid" }),       // not the whole string
    acct({ email: "bra-sec-readback-1796130000@example.com" }),             // wrong domain
    acct({ email: "customer@example.test", created: "2026-11-20T10:00:00Z", plan: "PRO", stripeCustomer: "cus_test", payment: "mobile_subscriptions", extraUsers: 2 }),
  ];
  sql(seedSql([...ordinary, ...accounts]) + "\n" + (typeof extraSql === "function" ? extraSql({ ordinary, accounts }) : extraSql));
  return { ordinary, accounts };
}
const three = () => [
  acct({ created: "2026-12-01T12:58:10Z" }),
  acct({ created: "2026-12-01T13:00:00Z" }),
  acct({ created: "2026-12-01T13:02:30Z", plan: "MANUAL_REVIEW" }),
];

/** Row counts + a content digest of every public table. */
function snapshot() {
  return sql(`SELECT string_agg(table_name || '=' || (xpath('/row/c/text()', query_to_xml(format('select count(*)::text || md5(coalesce(string_agg(t::text, ''|'' order by t::text), '''')) as c from %I t', table_name), false, true, '')))[1]::text, ';' ORDER BY table_name)
    FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`);
}
const ids = (accts) => ({ users: accts.map((a) => a.userId), tenants: accts.map((a) => a.tenantId) });
const present = (table, col, values) => Number(sql(`SELECT count(*) FROM ${table} WHERE ${col} IN (${values.map(q).join(",")})`));
const countAll = (table) => Number(sql(`SELECT count(*) FROM ${table}`));

// ---- harness ------------------------------------------------------------------------------------------------------
function harness(opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-erase-realpg-run-"));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const exe = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o700); };
  exe("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
  exe("flock", 'exit "${FX_FLOCK_RC:-0}"');
  exe("pgrep", 'exit "${FX_PGREP_RC:-1}"');
  exe("docker", [
    'echo "$1" >> "$RECORD"',
    'case "$1" in',
    '  ps) printf "%b" "${FX_PS:-braavolabs-postgres-1\\n}"; exit 0;;',
    '  exec) shift;;',
    '  *) exit 2;;',
    'esac',
    'while [ "$#" -gt 0 ]; do',
    '  case "$1" in',
    '    -e) shift; echo "env $1" >> "$RECORD"; export "$1"; shift;;',
    '    -i) shift;;',
    '    psql) shift; break;;',
    '    *) shift;;',
    '  esac',
    'done',
    'exec "$REAL_PSQL" -h 127.0.0.1 -p "$FX_PGPORT" "$@" 2>>"$STATE_ERR"',
  ].join("\n"));
  const env = {
    PATH: bin + ":/usr/bin:/bin", HOME: dir, RECORD: join(dir, "record"), STATE_ERR: join(dir, "psql.err"),
    REAL_PSQL: pg("psql"), FX_PGPORT: String(port), ...opts.env,
  };
  return {
    dir, env,
    run(args, text = scriptText) {
      // The script arrives on stdin, as in production (`ssh ... 'bash -s -- <args>' < script`).
      const r = spawnSync("/bin/bash", ["-s", "--", ...args], { input: text, encoding: "utf8", env, timeout: 90000 });
      const lines = r.stdout.split("\n").filter(Boolean);
      const kv = Object.fromEntries(lines.map((l) => l.split(/: (.*)/s).slice(0, 2)));
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, lines, kv, record: existsSync(env.RECORD) ? readFileSync(env.RECORD, "utf8") : "" };
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}
function withHarness(opts, fn) {
  const h = harness(opts);
  try { return fn(h); } finally { h.cleanup(); }
}
/** Every output line is `label: value` with the public-log shapes; nothing else; no id/email/hash of the fixture. */
function assertPublic(r, secrets = []) {
  for (const l of r.lines) assert.match(l, /^[a-z0-9][a-z0-9 <>=()-]{1,46}: [A-Za-z0-9._-]{1,40}$/, "not a public line: " + l);
  const all = r.stdout + r.stderr;
  for (const s of ["bra-sec-readback", "example.invalid", "example.test", "braavolabs-postgres", "aicos", "/opt/", ...secrets]) assert.ok(!all.includes(s), "leaked: " + s);
  assert.equal(r.stderr, "", "stderr must stay empty");
}
const planOf = (h) => h.run(["plan"]);
const applyOf = (h, count, fp) => h.run(["apply", String(count), fp]);

// ---- the happy path ----------------------------------------------------------------------------------------------
test("plan: exactly the three accounts, writes nothing; apply deletes exactly them and what cascades from them", T, () => {
  const { ordinary, accounts } = seed(three());
  const victims = ids(accounts);
  const keepers = ids(ordinary);
  const before = snapshot();
  withHarness({}, (h) => {
    const p = planOf(h);
    assertPublic(p, [...victims.users, ...victims.tenants]);
    assert.equal(p.status, 0, p.stdout);
    assert.equal(p.kv["result"], "PLAN-PASS");
    assert.equal(p.kv["pattern matches"], "3");
    assert.equal(p.kv["candidates"], "3");
    assert.equal(p.kv["near misses"], "0");
    assert.equal(p.kv["fingerprint"], sha12(victims.users));
    assert.equal(p.kv["direct table rows"], String((DIRECT.length - PAYMENT_TABLES.length) * 3));
    for (const k of ["b referrals", "b template ratings", "b template installs", "b tenant connectors", "b web research sessions", "b skill publishers", "b published templates", "b published connectors", "b rows total"]) assert.equal(p.kv[k], "0", k);
    assert.equal(snapshot(), before, "plan must not change anything");
    assert.ok(p.record.includes("default_transaction_read_only=on"), "plan runs with a read-only default");
    assert.deepEqual([...new Set(p.record.split("\n").filter((l) => !l.startsWith("env ") && l))].sort(), ["exec", "ps"], "only docker ps and exec");

    const a = applyOf(h, 3, p.kv["fingerprint"]);
    assertPublic(a, [...victims.users, ...victims.tenants]);
    assert.equal(a.status, 0, a.stdout);
    assert.equal(a.kv["result"], "APPLY-PASS");
    assert.equal(a.kv["apply committed"], "yes");
    assert.equal(a.kv["tenants removed"], "3");
    assert.equal(a.kv["tenants left"], "0");
    assert.equal(a.kv["users left"], "0");
    assert.equal(a.kv["direct table rows left"], "0");
    assert.equal(a.kv["users other unchanged"], "yes");
    assert.equal(a.kv["tenants other unchanged"], "yes");
    assert.equal(a.kv["tombstones recorded"], "6");
    assert.equal(a.kv["approved fingerprint matches"], "yes");
  });
  // The three are gone, with everything that hangs off them; everybody else is untouched.
  assert.equal(present("tenants", "id", victims.tenants), 0);
  assert.equal(present("users", "id", victims.users), 0);
  for (const t of [...DIRECT, "runs", "approvals", "push_sessions"]) assert.equal(present(t, "tenant_id", victims.tenants), 0, t);
  assert.equal(present("tenants", "id", keepers.tenants), keepers.tenants.length);
  assert.equal(present("users", "id", keepers.users), keepers.users.length);
  assert.equal(countAll("users"), keepers.users.length + 2, "the two extra members of the customer tenant are still there");
  for (const t of DIRECT) {
    // Only the paying customer tenant has a row in a payment table (mobile_subscriptions); the others none.
    const expected = PAYMENT_TABLES.includes(t) ? (t === "mobile_subscriptions" ? 1 : 0) : keepers.tenants.length;
    assert.equal(countAll(t), expected, t + " rows of other tenants");
  }
  // Tombstones: sha256 of each id, user and tenant, 37 days.
  const rows = sql("SELECT subject_kind || ' ' || subject_hash || ' ' || round(extract(epoch from (expires_at - erased_at)) / 86400)::int FROM erasure_tombstones ORDER BY 1").split("\n");
  const expected = [...victims.users.map((u) => `user ${sha(u)} 37`), ...victims.tenants.map((t) => `tenant ${sha(t)} 37`)].sort();
  assert.deepEqual(rows, expected);
});

test("after the apply, a second plan and a second apply refuse (no candidates), nothing changes", T, () => {
  const { accounts } = seed(three());
  withHarness({}, (h) => {
    const p = planOf(h);
    assert.equal(applyOf(h, 3, p.kv["fingerprint"]).status, 0);
    const after = snapshot();
    const p2 = planOf(h);
    assert.equal(p2.status, 10);
    assert.equal(p2.kv["result"], "NOT-RUN");
    assert.equal(p2.kv["not run reason"], "candidate-count");
    assert.equal(p2.kv["candidates"], "0");
    const a2 = applyOf(h, 3, p.kv["fingerprint"]);
    assert.equal(a2.status, 10);
    assert.equal(a2.kv["not run reason"], "candidate-count");
    assert.equal(snapshot(), after);
    assert.equal(present("erasure_tombstones", "subject_kind", ["user", "tenant"]), 6);
  });
  assert.equal(present("tenants", "id", ids(accounts).tenants), 0);
});

// ---- traps: an account that matches the pattern but is not a test account must never be deleted ---------------
const TRAPS = {
  "two-member tenant": () => acct({ extraUsers: 1 }),
  "out of the window (after)": () => acct({ created: "2026-12-01T14:00:00Z" }),
  "out of the window (before)": () => acct({ created: "2026-12-01T12:54:59Z" }),
  "tenant created out of the window": () => acct({ tenantCreated: "2026-11-30T10:00:00Z" }),
  "suffix does not match the creation time": () => acct({ skew: 600 }),
  "not the owner": () => acct({ role: "ADMIN" }),
  "paid plan": () => acct({ plan: "PRO" }),
  "stripe customer": () => acct({ stripeCustomer: "cus_x" }),
  "stripe subscription": () => acct({ stripeSub: "sub_x" }),
  "mobile subscription": () => acct({ payment: "mobile_subscriptions" }),
  "google purchase alias": () => acct({ payment: "google_purchase_aliases" }),
  "pipeline licence": () => acct({ payment: "pipeline_licenses" }),
  "entitlement event": () => acct({ payment: "entitlement_events" }),
  "apple identity": () => acct({ apple: "apple-sub" }),
  "google identity": () => acct({ google: "g-sub" }),
  "github identity": () => acct({ github: "gh-sub" }),
  "oidc identity": () => acct({ oidc: "oidc-sub" }),
  "referral out": () => acct({ b: { referrals_out: 1 } }),
  "referral in": () => acct({ b: { referrals_in: 1 } }),
  "skill publisher": () => acct({ b: { skill_publishers: 1 } }),
};
for (const [name, make] of Object.entries(TRAPS)) {
  test(`trap "${name}": 3 test accounts + the trap -> NOT RUN (near miss), nothing deleted`, T, () => {
    const trap = make();
    seed([...three(), trap]);
    const before = snapshot();
    withHarness({}, (h) => {
      const p = planOf(h);
      assertPublic(p, [trap.userId, trap.tenantId]);
      assert.equal(p.status, 10, p.stdout);
      assert.equal(p.kv["not run reason"], "near-miss");
      assert.equal(p.kv["candidates"], "3");
      assert.equal(p.kv["near misses"], "1");
      const a = applyOf(h, 3, p.kv["fingerprint"]);
      assert.equal(a.status, 10, a.stdout);
      assert.equal(a.kv["not run reason"], "near-miss");
      assert.equal(a.kv["apply committed"], "no");
    });
    assert.equal(snapshot(), before);
  });
  test(`trap "${name}": 2 test accounts + the trap -> NOT RUN (candidate count), nothing deleted`, T, () => {
    const trap = make();
    seed([...three().slice(0, 2), trap]);
    const before = snapshot();
    withHarness({}, (h) => {
      const p = planOf(h);
      assert.equal(p.status, 10, p.stdout);
      assert.equal(p.kv["not run reason"], "candidate-count");
      assert.equal(p.kv["candidates"], "2");
      const a = applyOf(h, 3, sha12(["whatever"]));
      assert.equal(a.status, 10, a.stdout);
      assert.equal(a.kv["not run reason"], "candidate-count");
    });
    assert.equal(snapshot(), before);
  });
}

// ---- "not exactly 3 -> STOP" -----------------------------------------------------------------------------------------
test("not exactly three candidates -> STOP: zero, one, two, four", T, () => {
  for (const n of [0, 1, 2, 4]) {
    const accts = Array.from({ length: n }, (_, i) => acct({ created: `2026-12-01T13:0${i}:00Z` }));
    seed(accts);
    const before = snapshot();
    withHarness({}, (h) => {
      const p = planOf(h);
      assert.equal(p.status, 10, `n=${n}: ${p.stdout}`);
      assert.equal(p.kv["not run reason"], "candidate-count");
      assert.equal(p.kv["candidates"], String(n));
      for (const count of [3, n]) {
        const a = applyOf(h, count, p.kv["fingerprint"] === "none" ? "000000000000" : p.kv["fingerprint"]);
        assert.equal(a.status, 10, `n=${n}, count=${count}: ${a.stdout}`);
      }
    });
    assert.equal(snapshot(), before, `n=${n}`);
  }
});
test("a near miss on its own is enough to STOP (a 4th pattern account that is not eligible)", T, () => {
  seed([...three(), acct({ created: "2026-12-01T13:03:00Z", extraUsers: 2 })]);
  const before = snapshot();
  withHarness({}, (h) => assert.equal(planOf(h).kv["not run reason"], "near-miss"));
  assert.equal(snapshot(), before);
});

// ---- the B set ---------------------------------------------------------------------------------------------------------
for (const t of ["template_ratings", "template_installs", "tenant_connectors", "web_research_sessions", "company_templates", "connectors", "skill_reports", "skill_versions", "push_token_fences"]) {
  test(`B set: a ${t} row of a candidate -> NOT RUN (b-set-nonzero), nothing deleted`, T, () => {
    const accts = three();
    accts[1].b = { [t]: 1 };
    seed(accts);
    const before = snapshot();
    withHarness({}, (h) => {
      const p = planOf(h);
      assert.equal(p.status, 10, p.stdout);
      assert.equal(p.kv["not run reason"], "b-set-nonzero");
      assert.equal(p.kv["b rows total"], "1");
      const a = applyOf(h, 3, p.kv["fingerprint"]);
      assert.equal(a.status, 10);
      assert.equal(a.kv["not run reason"], "b-set-nonzero");
    });
    assert.equal(snapshot(), before);
  });
}

// ---- approval arguments ---------------------------------------------------------------------------------------------
test("apply needs the approved count 3 and the exact fingerprint; wrong or missing values change nothing", T, () => {
  seed(three());
  const before = snapshot();
  withHarness({}, (h) => {
    const fp = planOf(h).kv["fingerprint"];
    const wrongFp = fp.replace(/^./, fp[0] === "a" ? "b" : "a");
    const cases = [
      [["apply"], "approved-count"], [["apply", "3"], "approved-fingerprint"], [["apply", "2", fp], "approved-count"],
      [["apply", "4", fp], "approved-count"], [["apply", "03x", fp], "approved-count"], [["apply", "3", wrongFp.toUpperCase()], "approved-fingerprint"],
      [["apply", "3", fp.slice(0, 11)], "approved-fingerprint"], [["apply", "3", wrongFp], "fingerprint-mismatch"],
      [["plan", "3"], "mode"], [["plan", "3", fp], "mode"], [["wipe"], "mode"], [[], "mode"],
    ];
    for (const [args, reason] of cases) {
      const r = h.run(args);
      assert.equal(r.status, 10, JSON.stringify(args) + " " + r.stdout);
      assert.equal(r.kv["not run reason"], reason, JSON.stringify(args));
      assertPublic(r);
    }
    // Argument errors never reach the database.
  });
  withHarness({}, (h) => {
    assert.equal(h.run(["apply", "2", sha12(["x"])]).status, 10);
    assert.equal(h.run(["apply", "3"]).status, 10);
    assert.ok(!h.run(["plan", "3"]).record.includes("exec"), "no database call for argument errors");
  });
  assert.equal(snapshot(), before);
});

// ---- host guards -------------------------------------------------------------------------------------------------------
test("apply stops while a deploy runs; plan does not need that guard", T, () => {
  seed(three());
  const before = snapshot();
  withHarness({ env: { FX_PGREP_RC: "0" } }, (h) => {
    const a = applyOf(h, 3, sha12(["x"]));
    assert.equal(a.status, 10);
    assert.equal(a.kv["not run reason"], "deploy-running");
    assert.ok(!a.record.includes("exec"));
  });
  withHarness({ env: { FX_PGREP_RC: "2" } }, (h) => assert.equal(applyOf(h, 3, sha12(["x"])).kv["not run reason"], "deploy-check-unreadable"));
  withHarness({ env: { FX_PGREP_RC: "0" } }, (h) => assert.equal(planOf(h).status, 0));
  assert.equal(snapshot(), before);
});
test("another run holds the lock -> NOT RUN; zero or two postgres containers -> NOT RUN", T, () => {
  seed(three());
  const before = snapshot();
  withHarness({ env: { FX_FLOCK_RC: "1" } }, (h) => assert.equal(planOf(h).kv["not run reason"], "lock"));
  withHarness({ env: { FX_PS: "web-1\\napi-1\\n" } }, (h) => assert.equal(planOf(h).kv["not run reason"], "postgres-container"));
  withHarness({ env: { FX_PS: "a-postgres-1\\nb-postgres-1\\n" } }, (h) => assert.equal(planOf(h).kv["not run reason"], "postgres-container"));
  assert.equal(snapshot(), before);
});

// ---- failures inside the transaction roll everything back ------------------------------------------------------------------
test("a failure after the delete (another user appears) -> ROLLBACK: nothing deleted, no tombstones, exit 20", T, () => {
  const { accounts } = seed(three(), {
    extraSql: `
    CREATE FUNCTION sneak() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      INSERT INTO tenants (id, created_at) VALUES ('sneaky-tenant', '2026-01-01'); RETURN OLD; END $$;
    CREATE TRIGGER sneak_t AFTER DELETE ON tenants FOR EACH STATEMENT EXECUTE FUNCTION sneak();`,
  });
  const before = snapshot();
  withHarness({}, (h) => {
    const p = planOf(h);
    assert.equal(p.status, 0, p.stdout);
    const a = applyOf(h, 3, p.kv["fingerprint"]);
    assertPublic(a, [...ids(accounts).tenants, ...ids(accounts).users]);
    assert.equal(a.status, 20, a.stdout);
    assert.equal(a.kv["result"], "FAIL");
    assert.equal(a.kv["not run reason"], "apply-rolled-back");
    assert.equal(a.kv["apply committed"], "no");
    assert.equal(a.kv["tenants other unchanged"], "no");
  });
  assert.equal(snapshot(), before);
  assert.equal(countAll("erasure_tombstones"), 0);
});
test("an SQL error in the transaction (a blocking trigger) -> psql fails, exit 20, nothing deleted, no tombstones", T, () => {
  seed(three(), {
    extraSql: `
    CREATE FUNCTION blocker() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'blocked'; END $$;
    CREATE TRIGGER blocker_t BEFORE DELETE ON companies FOR EACH ROW EXECUTE FUNCTION blocker();`,
  });
  const before = snapshot();
  withHarness({}, (h) => {
    const p = planOf(h);
    const a = applyOf(h, 3, p.kv["fingerprint"]);
    assertPublic(a);
    assert.equal(a.status, 20, a.stdout);
    assert.equal(a.kv["result"], "FAIL");
    assert.equal(a.kv["not run reason"], "psql-failed");
  });
  assert.equal(snapshot(), before);
  assert.equal(countAll("erasure_tombstones"), 0);
});
test("another session holds a lock on users: the apply gives up after its 5 s lock timeout (exit 20), nothing changes", T, async () => {
  const { accounts } = seed(three());
  const before = snapshot();
  const holder = spawn(pg("psql"), ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-d", "aicos_prod", "-c", "BEGIN; LOCK TABLE users IN ACCESS EXCLUSIVE MODE; SELECT pg_sleep(20); COMMIT;"], { stdio: "ignore" });
  try {
    spawnSync("sleep", ["1"]);
    const t0 = Date.now();
    withHarness({}, (h) => {
      const a = applyOf(h, 3, sha12(ids(accounts).users));
      assert.equal(a.status, 20, a.stdout);
      assert.equal(a.kv["not run reason"], "psql-failed");
      assert.ok(Date.now() - t0 < 15000, "must give up by itself, not wait for the holder");
    });
  } finally {
    holder.kill("SIGKILL");
    await new Promise((r) => holder.on("close", r));
  }
  assert.equal(snapshot(), before);
  assert.equal(countAll("erasure_tombstones"), 0);
});

// ---- the user's traces in ANOTHER tenant (BRA-108 review, Yönetim teyit ORTA-1) ----------------------------------------------------
// Deleting the user cascades into another tenant's company_members row and sets approvals.decided_by /
// job_messages.author_user_id of other tenants to NULL: none of that is visible to the "other users/tenants unchanged"
// counts, so the plan must stop when such a trace exists.
const FOREIGN = {
  "company membership in another tenant": ["b foreign members", (u, t) => `INSERT INTO company_members (tenant_id, note, user_id) VALUES (${q(t)}, 'x', ${q(u)});`],
  "approval decided in another tenant": ["b foreign approvals", (u, t) => `UPDATE approvals SET decided_by = ${q(u)} WHERE tenant_id = ${q(t)};`],
  "approval decided, row without a tenant": ["b foreign approvals", (u, t) => `INSERT INTO approvals (run_id, tenant_id, decided_by) SELECT id, NULL, ${q(u)} FROM runs WHERE tenant_id = ${q(t)} LIMIT 1;`],
  "job message authored in another tenant": ["b foreign messages", (u, t) => `UPDATE job_messages SET author_user_id = ${q(u)} WHERE tenant_id = ${q(t)};`],
};
for (const [name, [label, make]] of Object.entries(FOREIGN)) {
  test(`foreign trace "${name}" -> NOT RUN (b-set-nonzero), no row anywhere changes`, T, () => {
    seed(three(), { extraSql: ({ ordinary, accounts }) => make(accounts[1].userId, ordinary[0].tenantId) });
    const before = snapshot();
    withHarness({}, (h) => {
      const p = planOf(h);
      assertPublic(p);
      assert.equal(p.status, 10, p.stdout);
      assert.equal(p.kv["not run reason"], "b-set-nonzero");
      assert.equal(p.kv[label], "1", label);
      assert.equal(p.kv["b rows total"], "1");
      const a = applyOf(h, 3, p.kv["fingerprint"]);
      assert.equal(a.status, 10, a.stdout);
      assert.equal(a.kv["not run reason"], "b-set-nonzero");
      assert.equal(a.kv["apply committed"], "no");
    });
    assert.equal(snapshot(), before);
  });
}
test("the candidates' OWN traces inside their own tenants (membership, approvals, messages) are not foreign: plan passes and the apply deletes them with the tenant", T, () => {
  const { accounts } = seed(three(), {
    extraSql: ({ accounts }) => accounts.map((a) => `
      UPDATE company_members SET user_id = ${q(a.userId)} WHERE tenant_id = ${q(a.tenantId)};
      UPDATE approvals SET decided_by = ${q(a.userId)} WHERE tenant_id = ${q(a.tenantId)};
      UPDATE job_messages SET author_user_id = ${q(a.userId)} WHERE tenant_id = ${q(a.tenantId)};`).join("\n"),
  });
  withHarness({}, (h) => {
    const p = planOf(h);
    assert.equal(p.status, 0, p.stdout);
    for (const k of ["b foreign members", "b foreign approvals", "b foreign messages"]) assert.equal(p.kv[k], "0", k);
    const a = applyOf(h, 3, p.kv["fingerprint"]);
    assert.equal(a.status, 0, a.stdout);
  });
  assert.equal(present("tenants", "id", ids(accounts).tenants), 0);
  assert.equal(countAll("company_members"), 6, "the other tenants' memberships are untouched (6 ordinary accounts)");
});
test("mutation: without the foreign-membership count the apply deletes another tenant's membership row (the new check has teeth)", T, () => {
  const { accounts } = seed(three(), { extraSql: ({ ordinary, accounts }) => FOREIGN["company membership in another tenant"][1](accounts[1].userId, ordinary[0].tenantId) });
  const mutated = scriptText.replace(" + :b_fmem", "");
  assert.notEqual(mutated, scriptText);
  withHarness({}, (h) => {
    const p = h.run(["plan"], mutated);
    assert.equal(p.status, 0, p.stdout);
    const a = h.run(["apply", "3", p.kv["fingerprint"]], mutated);
    assert.equal(a.status, 0, a.stdout);
  });
  assert.equal(present("company_members", "user_id", [accounts[1].userId]), 0, "the cascade removed the other tenant's membership row");
});

// ---- time zone: the columns are zone-less UTC timestamps; the result must not depend on the session's TimeZone ------------------
const ZONES = ["UTC", "Europe/Istanbul", "America/Los_Angeles", "Pacific/Kiritimati"];
test("the window and the tombstone times do not depend on the session time zone (client PGTZ varied)", T, () => {
  for (const zone of ZONES) {
    // (a) three accounts created 3 hours AFTER the window (the e-mail suffixes match their creation time): never candidates.
    seed([acct({ created: "2026-12-01T15:56:00Z" }), acct({ created: "2026-12-01T15:58:00Z" }), acct({ created: "2026-12-01T16:00:00Z" })]);
    const before = snapshot();
    withHarness({ env: { PGTZ: zone } }, (h) => {
      const p = planOf(h);
      assert.equal(p.status, 10, `${zone}: ${p.stdout}`);
      assert.equal(p.kv["candidates"], "0", zone);
      assert.equal(p.kv["not run reason"], "candidate-count", zone);
    });
    assert.equal(snapshot(), before, zone);
    // (b) the real three: always found, and the tombstone times are UTC "now".
    const { accounts } = seed(three());
    withHarness({ env: { PGTZ: zone } }, (h) => {
      const p = planOf(h);
      assert.equal(p.status, 0, `${zone}: ${p.stdout}`);
      assert.equal(p.kv["fingerprint"], sha12(ids(accounts).users), zone);
      const a = applyOf(h, 3, p.kv["fingerprint"]);
      assert.equal(a.status, 0, `${zone}: ${a.stdout}`);
    });
    const skew = Number(sql("SELECT abs(extract(epoch from (erased_at - (now() AT TIME ZONE 'UTC'))))::int FROM erasure_tombstones LIMIT 1"));
    assert.ok(skew < 300, `${zone}: tombstone erased_at is not UTC now (off by ${skew} s)`);
    assert.equal(Number(sql("SELECT round(extract(epoch from (expires_at - erased_at)) / 86400)::int FROM erasure_tombstones LIMIT 1")), 37, zone);
  }
});
test("an existing tombstone is kept and only its expiry is extended (same upsert as the application)", T, () => {
  const { accounts } = seed(three(), { extraSql: "" });
  const u = accounts[0].userId;
  sql(`INSERT INTO erasure_tombstones VALUES ('user', '${sha(u)}', '2026-11-01 00:00:00', '2026-12-05 00:00:00')`);
  withHarness({}, (h) => {
    const p = planOf(h);
    const a = applyOf(h, 3, p.kv["fingerprint"]);
    assert.equal(a.status, 0, a.stdout);
    assert.equal(a.kv["tombstones recorded"], "6");
  });
  const row = sql(`SELECT erased_at::text || ' ' || (expires_at > '2027-01-01')::text FROM erasure_tombstones WHERE subject_kind = 'user' AND subject_hash = '${sha(u)}'`);
  assert.equal(row, "2026-11-01 00:00:00 true", "erased_at kept, expiry extended");
});

// ---- the tests have teeth: remove a condition and the trap is deleted --------------------------------------------------------
// For each eligibility condition, a copy of the script without it must delete the account that condition protects
// (2 test accounts + 1 trap -> the mutated script sees 3). If this stops being true, the "trap" tests above no longer
// prove what they claim.
const MUTATIONS = [
  ["sole user", () => acct({ extraUsers: 1 }), (s) => s.replace("AND (SELECT count(*) FROM users x WHERE x.tenant_id = t.id) = 1", "AND true")],
  ["window", () => acct({ created: "2026-12-01T14:00:00Z" }), (s) => s.replace("readonly WINDOW_TO='2026-12-01 13:05:00'", "readonly WINDOW_TO='2026-12-01 15:00:00'")],
  ["stripe", () => acct({ stripeCustomer: "cus_x" }), (s) => s.replace("AND coalesce(t.stripe_customer_id, '') = '' AND coalesce(t.stripe_subscription_id, '') = ''", "AND true")],
  ["external identity", () => acct({ google: "g-sub" }), (s) => s.replace("AND coalesce(u.apple_id, '') = '' AND coalesce(u.google_id, '') = ''", "AND true")],
  ["owner role", () => acct({ role: "ADMIN" }), (s) => s.replace("AND u.role = 'OWNER'", "AND true")],
  ["plan", () => acct({ plan: "PRO" }), (s) => s.replace("AND t.plan IN ('FREE', 'MANUAL_REVIEW')", "AND true")],
  ["suffix skew", () => acct({ skew: 600 }), (s) => s.replace("readonly SUFFIX_SKEW_SECONDS=120", "readonly SUFFIX_SKEW_SECONDS=100000")],
  ["mobile subscription", () => acct({ payment: "mobile_subscriptions" }), (s) => s.replace("AND NOT EXISTS (SELECT 1 FROM mobile_subscriptions m WHERE m.tenant_id = t.id)", "AND true")],
  ["skill publisher", () => acct({ b: { skill_publishers: 1 } }), (s) => s.replace("AND NOT EXISTS (SELECT 1 FROM skill_publishers s WHERE s.user_id = u.id)", "AND true")],
];
// Two conditions have a SECOND layer behind them, which is itself worth pinning: without the "sole user" condition the
// cascade would also delete the other member, and the "users other unchanged" check turns that into a ROLLBACK; without
// the skill-publisher condition the B-set count stops the run. For those two the mutated script must still not delete
// the account, and the test names the layer that held.
const SECOND_LAYER = { "sole user": "rollback", "skill publisher": "b-set" };
for (const [name, make, mutate] of MUTATIONS) {
  const layer = SECOND_LAYER[name];
  test(`mutation "${name}": ${layer ? `without this condition a second layer (${layer}) still holds` : "without this condition the protected account IS deleted (so the trap test has teeth)"}`, T, () => {
    const trap = make();
    seed([...three().slice(0, 2), trap]);
    const before = snapshot();
    const mutated = mutate(scriptText);
    assert.notEqual(mutated, scriptText, "mutation did not apply");
    withHarness({}, (h) => {
      const p = h.run(["plan"], mutated);
      if (layer === "b-set") {
        assert.equal(p.status, 10, p.stdout);
        assert.equal(p.kv["not run reason"], "b-set-nonzero");
        return;
      }
      assert.equal(p.status, 0, p.stdout);
      assert.equal(p.kv["candidates"], "3");
      const a = h.run(["apply", "3", p.kv["fingerprint"]], mutated);
      if (layer === "rollback") {
        assert.equal(a.status, 20, a.stdout);
        assert.equal(a.kv["users other unchanged"], "no");
        assert.equal(a.kv["apply committed"], "no");
      } else {
        assert.equal(a.status, 0, a.stdout);
      }
    });
    if (layer) assert.equal(snapshot(), before, "the second layer must leave everything intact");
    else assert.equal(present("tenants", "id", [trap.tenantId]), 0, "the mutated script must delete the trap");
  });
}
test("a plan cannot write even if its SQL were edited (read-only session default), and the snapshot comparison would see a write", T, () => {
  seed(three());
  const before = snapshot();
  const edit = (s) => s.replace("BEGIN READ ONLY;", "BEGIN;\nINSERT INTO erasure_tombstones VALUES ('x','y',now(),now());").replace(/ROLLBACK;"\n\nAPPLY_SQL/, 'COMMIT;"\n\nAPPLY_SQL');
  const editedSql = edit(scriptText);
  assert.notEqual(editedSql, scriptText);
  // (a) the session's read-only default alone refuses the write.
  withHarness({}, (h) => {
    const r = h.run(["plan"], editedSql);
    assert.equal(r.status, 20, r.stdout);
    assert.equal(r.kv["not run reason"], "psql-failed");
  });
  assert.equal(snapshot(), before, "the read-only default stopped the edited plan");
  // (b) with that default removed too, the write lands and the snapshot comparison sees it (so (a) above is meaningful).
  withHarness({}, (h) => h.run(["plan"], editedSql.replace("default_transaction_read_only=on", "default_transaction_read_only=off")));
  assert.notEqual(snapshot(), before, "a writing plan changes the snapshot");
});
test("mutation: a zone-aware window comparison (timestamptz) without the UTC pin would miss the real accounts in another zone", T, () => {
  seed(three());
  const mutated = scriptText.replaceAll("-c TimeZone=UTC ", "").replaceAll("timestamp '${WINDOW_FROM}'", "timestamptz '${WINDOW_FROM}+00'").replaceAll("timestamp '${WINDOW_TO}'", "timestamptz '${WINDOW_TO}+00'");
  assert.notEqual(mutated, scriptText);
  assert.ok(!mutated.includes("TimeZone=UTC") && mutated.includes("timestamptz"));
  withHarness({ env: { PGTZ: "Pacific/Kiritimati" } }, (h) => {
    const p = h.run(["plan"], mutated);
    assert.equal(p.status, 10, p.stdout);
    assert.equal(p.kv["candidates"], "0", "the bug the review found: a zone-aware comparison shifts the window");
  });
});
