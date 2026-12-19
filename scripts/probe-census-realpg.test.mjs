// BRA-244: the `census` mode of .github/workflows/ops-readonly-probe.yml, run END TO END against a REAL PostgreSQL.
// The remote script is taken verbatim from the workflow (the <<'REMOTE_CENSUS' heredoc, YAML indentation removed) and
// executed by bash with only `sudo`, `docker` and `timeout` replaced by tiny shims: `docker ps` lists a fake postgres
// container name, `docker exec ... psql` runs the real psql against a throw-away cluster (initdb on a free port, trust
// auth, 127.0.0.1 only, in a test-created temp directory) with the very PGOPTIONS the script passes. Its raw output
// then goes through the runner-side filter, also taken verbatim from the workflow. So the SQL, the bucket conversion, the
// fixed-label filter and the failure behaviour are all exercised as shipped.
// The fixture holds users (every registration month incl. exact month boundaries, every e-mail domain class incl.
// look-alike traps), activity_log rows and devices (inside / outside the 7 and 30 day windows), tenants with and
// without runs, store subscriptions, automation connections (http / https / odd case) and the template / agent-version
// tool lists of the earlier BRA-244 test. EXPECTED values come from an independent JS oracle over the same fixture
// (Date arithmetic, string rules, the policy rules of evaluateAgentTools), not from the SQL.
// Not shown (stated so nobody reads more into a green run): production data, the real registry (the static suite ties
// the SQL's name list to registry.ts), production indexes / run time, role and plan refusals (not counted by design).
// Skipped, with the reason printed, when no PostgreSQL server binaries are available or when run as root.
// CI sets REQUIRE_REAL_PG=1: there a skip is a failure.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");
const SCRIPT = workflow.match(/<<'REMOTE_CENSUS' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_CENSUS\n/)[1].split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n") + "\n";
const FILTER = workflow.match(/( {12}labels="census_utc_date[\s\S]*?)\n {12}cat "\$probe_out"/)[1];
const LABELS = FILTER.match(/labels="([^"]*)"/)[1].split(" ");
const REGISTERED = new Set(SCRIPT.match(/array\[([^\]]*)\]::text\[\]/)[1].match(/'[a-z0-9_]+'/g).map((s) => s.slice(1, -1)));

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
if (skipReason) console.log("# probe-census real-PG tests skipped: " + skipReason);
if (skipReason && process.env.REQUIRE_REAL_PG === "1") {
  test("real PG tests are required here (REQUIRE_REAL_PG=1) and must not be skipped", () => {
    assert.fail("real-Postgres probe-census tests cannot run: " + skipReason);
  });
}
const T = skipReason ? { skip: skipReason } : {};

let tmp, pgdata, port, shims;
const pg = (bin) => join(PGBIN, bin);
const psqlArgs = (db) => ["-h", "127.0.0.1", "-p", String(port), "-U", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-d", db];
function sql(query, db = "aicos_prod") {
  const r = spawnSync(pg("psql"), [...psqlArgs(db), "-c", query], { encoding: "utf8" });
  assert.equal(r.status, 0, "psql failed: " + query.slice(0, 200) + " " + r.stderr);
  return r.stdout.trim();
}
const tryPort = (want) => new Promise((res, rej) => { const s = createServer(); s.listen(want, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); }); s.on("error", rej); });
// default: any free port. PROBE_PG_PORT_RANGE=3200-3299 keeps a local run inside a project's port range (first free port of the range).
const freePort = async () => {
  const m = /^(\d+)-(\d+)$/.exec(process.env.PROBE_PG_PORT_RANGE ?? "");
  if (!m) return tryPort(0);
  for (let p = Number(m[1]); p <= Number(m[2]); p++) { try { return await tryPort(p); } catch { /* taken: next */ } }
  throw new Error("no free port in PROBE_PG_PORT_RANGE");
};
const q = (v) => `'${String(v).replaceAll("'", "''")}'`;
// the five buckets the census prints instead of a number (0 is its own bucket)
const mask = (n) => (n === 0 ? "0" : n < 5 ? "1-4" : n < 20 ? "5-19" : n < 100 ? "20-99" : "100+");
const BUCKET_RE = /^(0|1-4|5-19|20-99|100\+)$/;

// ---- fixture: users ------------------------------------------------------------------------------------------------
const NOW = new Date();
const monthStart = (k, at = NOW) => new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - k, 1)); // k months back, UTC
const tsOf = (d) => d.toISOString().replace("T", " ").replace("Z", "");
const agoH = (h) => new Date(NOW.getTime() - h * 3600_000);
const mid = (k) => new Date(monthStart(k).getTime() + 14 * 86400_000 + 12 * 3600_000);
const PER_MONTH = { 0: 6, 1: 3, 2: 5, 5: 12, 6: 1, 11: 2, 12: 4, 20: 3 }; // buckets 3,4,7,8,9,10 stay empty
const users = [];
for (const [k, n] of Object.entries(PER_MONTH)) for (let i = 0; i < n; i++) users.push({ created: mid(Number(k)) });
// exact month boundaries: first instant of this month, last second of last month, first instant of month 11, one second before it
users.push({ created: monthStart(0) }, { created: new Date(monthStart(0).getTime() - 1000) }, { created: monthStart(11) }, { created: new Date(monthStart(11).getTime() - 1000) });
const EMAIL_FIRST = ["bra-sec-readback-0000000001@example.invalid", "Bra-Sec@Example.INVALID", ...Array.from({ length: 6 }, (_, i) => `t${i}@example.invalid`), ...Array.from({ length: 1 }, (_, i) => `p${i}@yulalab.com`), "Boss@YulaLab.Com", ...Array.from({ length: 4 }, (_, i) => `r${i}@privaterelay.appleid.com`)];
const EMAIL_TRAPS = (i) => [`a${i}@gmail.com`, `a${i}@yulalab.com.evil.test`, `a${i}@sub.yulalab.com`, `a${i}@example.invalid.test`, `a${i}@privaterelay.appleid.com.evil`, `nodomain${i}`, `a${i}@x@yulalab.com`, `yulalab.com${i}`, `a${i}@yulalab.co`][i % 9];
users.forEach((u, i) => { u.id = `u${i}`; u.email = i < EMAIL_FIRST.length ? EMAIL_FIRST[i] : EMAIL_TRAPS(i); u.tenant = `t${(i % 12) + 1}`; });
// BRA-285 audit group: the nine users with an internal (yulalab.com) or Apple-relay address move to their own tenants, each of which also holds a store record.
// u9 "Boss@YulaLab.Com" and u15 "a15@x@yulalab.com" share t13: the ONLY tenant whose users are all yulalab.com (upper case and the last-@ rule both matter: 1, the lower edge).
// Relay-only t14 (u10), t16 (u12); relay + yulalab.com t15 (u11, u8) and t17 (u13, u24): with t13 five tenants have only internal or relay users (5, the lower edge).
// u33 (yulalab.com) stays in t10 with the external u21, and t2 / t5 / t9 keep their external users: four "mixed" tenants that a dropped NOT EXISTS would add.
const AUDIT_USER_TENANT = { u9: "t13", u15: "t13", u10: "t14", u11: "t15", u8: "t15", u12: "t16", u13: "t17", u24: "t17" };
users.forEach((u) => { if (AUDIT_USER_TENANT[u.id]) u.tenant = AUDIT_USER_TENANT[u.id]; });
// activity: hours ago of rows in activity_log (actor) and of devices.last_seen_at; windows are 168 h and 720 h, every value is >= 1 h away
const PATTERN = [{ act: [2, 500] }, { act: [167] }, { act: [169] }, { dev: 5 }, { dev: 696 }, { act: [744] }, { act: [744], dev: 960 }, {}];
users.forEach((u, i) => Object.assign(u, PATTERN[i % PATTERN.length]));
const lastSeen = (u) => Math.min(...(u.act ?? []), u.dev ?? Infinity);
const activeIn = (days) => users.filter((u) => lastSeen(u) < days * 24).length;

const emailDomain = (e) => { const i = e.lastIndexOf("@"); return i < 0 ? "" : e.slice(i + 1).toLowerCase(); };
const bucket = (d, at) => { for (let i = 0; i <= 11; i++) if (d >= monthStart(i, at)) return String(i); return "older"; };

// ---- fixture: tenants, runs, subscriptions, connections ------------------------------------------------------------
// t13..t17 hold the internal-domain / relay users of the BRA-285 audit group (each has a store record), t18..t21 hold a store record and NO user at all
const TENANTS = Array.from({ length: 21 }, (_, i) => `t${i + 1}`);
const COMPANIES = [...TENANTS.slice(0, 10).map((t) => [`c-${t}`, t])];
const PIPELINES = [...TENANTS.slice(0, 10).map((t) => [`p-${t}`, `c-${t}`]), ["p-t4b", "c-t4"], ["p-orphan", "c-nowhere"]];
const RUNS = [["r1", "p-t1"], ["r2", "p-t2"], ["r3", "p-t3"], ["r3b", "p-t3"], ["r3c", "p-t3"], ["r4", "p-t4"], ["r4b", "p-t4b"], ["r-orphan", "p-orphan"], ["r-ghost", "p-ghost"]];
const RUN_TENANTS = new Set(["t1", "t2", "t3", "t4"]); // t5..t10 have a company and a pipeline but no run
// store subscriptions: [id, tenant, status, plan tier, auto renew, hours since updated_at, hours since last_verified_at]; t5 has five records: 3 tenants but 7 records
// Values sit at the lower edge of their bucket so a one-off mutation crosses it: auto renew true 5 (the inverse gives 2), updated < 720 h 4 (a 31 day window adds s5 -> 5),
// verified < 720 h 4 (a 31 day window adds s7 -> 5), paid tier 4 (counting MANUAL_REVIEW as paid adds s7 -> 5), statuses 2 / 1 / 1 / 1 / 1 + one unknown text.
// The eighth value (BRA-285) is the hours from now until expires_at (negative = already past). The audit group reads it:
//   active AND past expiry: s1, s2, s8, s9 = 4 (the lower edge: dropping the expiry test adds s10 -> 5; dropping the status test adds every other past record -> far more).
//   s10 is active with a FUTURE expiry (+1 h), the other statuses are all past: each one is a trap for one dropped condition.
// Rows s8..s17 are the BRA-285 additions: they are FREE tier, auto renew off, updated / verified long ago, so every earlier lower-edge value above stays as it was.
const SUBS = [["s1", "t2", "active", "CREATOR", true, 10, 10, -100], ["s2", "t5", "active", "PRO", true, 100, 5, -1], ["s3", "t5", "in_grace_period", "PRO", true, 700, 800, -50],
  ["s4", "t9", "paused", "FREE", true, 2000, 100, -3000], ["s5", "t5", "expired", "FREE", false, 730, 1000, -200], ["s6", "t5", "revoked", "BUSINESS", false, 3000, 300, -9000],
  ["s7", "t5", "weird_status", "MANUAL_REVIEW", true, 40, 721, -10],
  ["s8", "t10", "active", "FREE", false, 5000, 5000, -100], ["s9", "t18", "active", "FREE", false, 5000, 5000, -48], ["s10", "t19", "active", "FREE", false, 5000, 5000, 1],
  ["s11", "t20", "expired", "FREE", false, 5000, 5000, -48], ["s12", "t21", "revoked", "FREE", false, 5000, 5000, -48],
  ...["t13", "t14", "t15", "t16", "t17"].map((t, i) => [`s${13 + i}`, t, "expired", "FREE", false, 5000, 5000, -300]),
  // 4 more ACTIVE records with a future expiry (so an inverted expiry test gives 5, not 1) and 8 more expired ones: 29 records in all, so that the earlier
  // mutations keep their teeth with 12 subscribed tenants (count(s.tenant_id) = 29 vs 12 distinct tenants; "not auto_renew" = 24 vs 5)
  ...Array.from({ length: 4 }, (_, i) => [`s${18 + i}`, "t13", "active", "FREE", false, 5000, 5000, 100 + i]),
  ...Array.from({ length: 8 }, (_, i) => [`s${22 + i}`, "t13", "expired", "FREE", false, 5000, 5000, -300])];
// BRA-314: the table has the provider (NOT NULL, as in the real migration) and store_environment (BRA-253) columns the re-verification buckets read. Every SUBS row is an Apple
// row of no recorded environment (provider 'apple', store_environment NULL); an optional 9th / 10th value overrides them (the extra rows of the BRA-314 test below).
const subRow = ([id, t, st, tier, auto, upH, verH, expH, provider = "apple", env = null]) => `(${q(id)}, ${q(t)}, ${q(st)}, ${q(tier)}, ${auto}, ${q(tsOf(agoH(upH)))}, ${q(tsOf(agoH(verH)))}, ${q(tsOf(agoH(-expH)))}, ${q(provider)}, ${env === null ? "NULL" : q(env)})`;
// Independent oracle of the BRA-297a sweeper's candidate groups (reverify-sweeper.ts categoryWhere), over rows of the SUBS shape. Hours: expH = hours until expiry (negative = past), verH = hours since the last verification.
const reverifyOracle = (rows) => {
  const apple = rows.filter((s) => (s[8] ?? "apple") === "apple");
  const open = apple.filter((s) => s[2] === "active" || s[2] === "in_grace_period");
  return {
    reverify_candidates_expiring_soon: open.filter((s) => s[7] >= 0 && s[7] <= 2).length,
    reverify_candidates_lapsed_recent: open.filter((s) => s[7] < 0 && s[7] >= -24).length,
    reverify_candidates_lapsed_old: open.filter((s) => s[7] < -24).length,
    reverify_candidates_stale_unverified: apple.filter((s) => s[2] === "active" && s[7] > 2 && s[6] > 7 * 24).length,
    reverify_candidates_in_grace: apple.filter((s) => s[2] === "in_grace_period").length,
    reverify_candidates_closed_real_env_60d: apple.filter((s) => s[2] === "expired" && (s[9] ?? null) !== "sandbox" && s[7] <= 0 && s[7] >= -60 * 24).length,
  };
};
// tenants.plan (default FREE): paid plans on t2, t5 (they have records) and on t1, t3, t4 (no records: the join to the records must matter); t7 is paid too (no record)
const TENANT_PLAN = { t1: "PRO", t2: "INDIVIDUAL", t3: "BUSINESS", t4: "CREATOR", t5: "PRO", t6: "MANUAL_REVIEW", t7: "TEAM" };
// entitlement_events (BRA-285 audit): a ledger row per tenant is all the audit asks for. Paid plan WITH events: t2, t5 (two rows: a join would double count). t9 is FREE with an event,
// t6 (MANUAL_REVIEW) has none. Paid plan WITHOUT events: t1, t3, t4, t7 = 4 (the lower edge: dropping the ledger test gives 6, counting MANUAL_REVIEW as paid gives 5).
const EVENTS = [["ev1", "t2"], ["ev2", "t5"], ["ev3", "t5"], ["ev4", "t9"]];
const AUDIT_LABELS = ["mobile_subscriptions_active_past_expiry", "tenants_with_store_subscription_only_yulalab_users", "tenants_with_store_subscription_only_yulalab_or_relay_users", "tenants_paid_plan_without_entitlement_events"];
// Stripe records on tenants (Orchestration 7a): customer id non-blank on t1..t3 (3), blank text on t5 ('') and t6 ('  ') (traps: counting them would give 5);
// subscription id non-blank on t3, t7, t8 (3), blank text on t9 ('') and t10 ('  ') (traps: 5); either id: t1, t2, t3, t7, t8 = 5 (t3 has both, counts once).
// The identifiers are placeholders: only the buckets are ever printed.
const STRIPE_CUS = { t1: "test-placeholder-c1", t2: "test-placeholder-c2", t3: "test-placeholder-c3", t5: "", t6: "  " };
const STRIPE_SUB = { t3: "test-placeholder-s3", t7: "test-placeholder-s7", t8: "test-placeholder-s8", t9: "", t10: "  " };
const STRIPE_LABELS = ["tenants_with_stripe_customer_id", "tenants_with_stripe_subscription_id", "tenants_with_stripe_record"];
const nonBlank = (v) => v !== undefined && v.trim() !== "";
const SUB_LABELS = ["mobile_subscriptions_total", "mobile_subscriptions_status_active", "mobile_subscriptions_status_in_grace_period", "mobile_subscriptions_status_expired", "mobile_subscriptions_status_revoked", "mobile_subscriptions_status_paused", "mobile_subscriptions_status_other", "mobile_subscriptions_auto_renew", "mobile_subscriptions_updated_30d", "mobile_subscriptions_verified_30d", "mobile_subscriptions_plan_tier_paid", "tenants_with_store_subscription_plan_paid", ...AUDIT_LABELS];
const PAID = (p) => !["FREE", "MANUAL_REVIEW", ""].includes(String(p).trim().toUpperCase());
const SUB_TENANTS = new Set(SUBS.map((s) => s[1]));
const CONNS = [["e1", "t1", "http://a.example"], ["e2", "t1", "HTTP://B.example"], ["e3", "t2", "  http://c.example  "], ["e4", "t2", "http://d.example:8080/x"], ["e5", "t3", "http://localhost"], ["e6", "t3", "https://e.example"], ["e7", "t3", "ws://f.example"], ["e8", "t4", ""]];

// ---- fixture: tool lists (the BRA-244 oracle of evaluateAgentTools' shape and registry rules) ---------------------------
const TOOL_RE = /^[a-z0-9_]{1,64}$/;
const CONN_RE = /^mcp_(?:p_[a-z0-9]{25}_[a-z0-9-]{3,62}_[A-Za-z0-9_.-]{1,80}|[A-Za-z0-9_.-]{1,143})$/;
function refuses(list) {
  if (list === undefined || list === null) return false;
  if (!Array.isArray(list)) return true;
  if (list.length > 200) return true;
  for (const item of list) {
    if (typeof item !== "string") return true;
    if (!(TOOL_RE.test(item) || CONN_RE.test(item))) return true;
    if (CONN_RE.test(item)) continue;
    if (!REGISTERED.has(item)) return true;
  }
  return false;
}
const hasConnector = (list) => Array.isArray(list) && list.some((i) => typeof i === "string" && CONN_RE.test(i));
const many = Array.from({ length: 201 }, () => "fetch_metrics");
const LISTS = {
  ok: ["fetch_metrics", "store_memory"], oldName: ["fetch_metrics", "old_tool_name"], objects: [{ name: "fetch_metrics" }], notArray: "fetch_metrics",
  upper: ["Fetch_Metrics"], hyphen: ["fetch-metrics"], tooLong: ["a".repeat(65)], over200: many, exactly200: many.slice(0, 200),
  connector: ["mcp_p_" + "c".repeat(25) + "_" + "a".repeat(62) + "_" + "b".repeat(80), "mcp_github_list_repos", "fetch_metrics"], connectorBad: ["mcp_bad name"], connectorAndOld: ["mcp_github_list_repos", "old_tool_name"],
  nul: null, empty: [], delegate: ["delegate", "ask_user"], numberItem: ["fetch_metrics", 7], nullItem: [null], emptyString: [""], mcpOnlyPrefix: ["mcp_"],
};
const TEMPLATES = [
  ["p1", "PUBLIC", true, [{ tools: LISTS.ok }]], ["p2", "PUBLIC", true, [{ tools: LISTS.oldName }]], ["p3", "PUBLIC", true, [{ tools: LISTS.objects }]],
  ["p4", "PUBLIC", true, [{ tools: LISTS.notArray }]], ["p5", "PUBLIC", true, [{ tools: LISTS.upper }]], ["p6", "PUBLIC", true, [{ tools: LISTS.connector }]],
  ["p7", "PUBLIC", true, [{ tools: LISTS.connectorBad }]], ["p8", "PUBLIC", true, [{ tools: LISTS.nul }]], ["p9", "PUBLIC", true, [{}]],
  ["p10", "PUBLIC", true, [{ tools: LISTS.over200 }]], ["p11", "PUBLIC", true, [{ tools: LISTS.exactly200 }]],
  ["p12", "PUBLIC", true, [{ tools: LISTS.oldName }, { tools: LISTS.objects }]], ["p13", "PUBLIC", true, [{ tools: LISTS.ok }, { tools: LISTS.connectorAndOld }]],
  ["p14", "PUBLIC", true, [{ tools: LISTS.delegate }]], ["p15", "PUBLIC", true, [{ tools: LISTS.empty }, { tools: LISTS.hyphen }]],
  ["p16", "PUBLIC", true, [{ tools: LISTS.tooLong }]], ["p17", "PUBLIC", true, [{ tools: LISTS.numberItem }]], ["p18", "PUBLIC", true, [{ tools: LISTS.nullItem }]],
  ["p19", "PUBLIC", true, [{ tools: LISTS.emptyString }]], ["p20", "PUBLIC", true, [{ tools: LISTS.mcpOnlyPrefix }]],
  ["p21", "PUBLIC", true, ["not-an-object", 5, null, [1]]], ["p22", "PUBLIC", true, [{ tools: { 0: "fetch_metrics" } }]],
  ["u1", "UNLISTED", true, [{ tools: LISTS.oldName }]], ["u2", "PRIVATE", false, [{ tools: LISTS.objects }]], ["u3", "PUBLIC", false, [{ tools: LISTS.oldName }]],
  ["u4", "UNLISTED", true, [{ tools: LISTS.ok }]], ["u5", "PRIVATE", false, [{ tools: LISTS.connector }]],
].map(([id, vis, ok, agents]) => ({ id, vis, ok, snapshot: { name: id, agents } }));
const ODD_TEMPLATES = [
  ["o1", "PUBLIC", true, { agents: "nope" }], ["o2", "PUBLIC", true, { agents: null }], ["o3", "PUBLIC", true, {}],
  ["o4", "PUBLIC", true, { agents: { tools: LISTS.oldName } }], ["o5", "UNLISTED", true, "a json string"],
].map(([id, vis, ok, snapshot]) => ({ id, vis, ok, snapshot }));
const VERSIONS = [
  ["v1", { tools: LISTS.ok }], ["v2", { tools: LISTS.oldName }], ["v3", { tools: LISTS.connector }], ["v4", {}], ["v5", { tools: null }], ["v6", { tools: LISTS.objects }],
  ["v7", { tools: LISTS.over200 }], ["v8", { tools: LISTS.notArray }], ["v9", { tools: LISTS.connectorAndOld }], ["v10", { tools: LISTS.delegate }], ["v11", { tools: [] }],
  ["v12", { tools: LISTS.ok }], ["v13", "string snapshot"], ["v14", { tools: LISTS.exactly200 }],
];
// approvals: [id, status, hours ago created, run id, hours from now until expires_at (negative = already expired)]; the 30 day window is 720 h and every value is >= 1 h away from it
// The rows after ap9 serve the expired-approval group (all created 3000 h ago, so the 30 day count stays 4):
//   expired + PENDING on a WAITING_APPROVAL run: 4 (1-4; a dropped expiry test adds the two future rows -> 5-19) · on another run: 6 (5-19)
//   not PENDING but expired: 3 (a dropped status test moves the waiting count to 7) · PENDING, expiry in the future or none: 2 + 2
const APPROVALS = [["ap1", "APPROVED", 2], ["ap2", "APPROVED", 100], ["ap3", "APPROVED", 719], ["ap4", "PENDING", 5], ["ap5", "REJECTED", 721], ["ap6", "EXPIRED", 3000], ["ap7", "APPROVED", 5000], ["ap9", "PENDING", 24 * 40],
  ["ew1", "PENDING", 3000, "r1", -5], ["ew2", "PENDING", 3000, "r2", -5], ["ew3", "PENDING", 3000, "r3", -48], ["ew4", "PENDING", 3000, "r3b", -1],
  ["fw1", "PENDING", 3000, "r3c", 5], ["fw2", "PENDING", 3000, "r1", 48],
  ["nw1", "REJECTED", 3000, "r1", -5], ["nw2", "EXPIRED", 3000, "r2", -10], ["nw3", "REJECTED", 3000, "r1", -3],
  ["eo1", "PENDING", 3000, "r4", -1], ["eo2", "PENDING", 3000, "r4", -2], ["eo3", "PENDING", 3000, "r4b", -3], ["eo4", "PENDING", 3000, "r4b", -100], ["eo5", "PENDING", 3000, "r4", -7], ["eo6", "PENDING", 3000, "r-orphan", -9],
  ["fo1", "PENDING", 3000, "r4", 3], ["fo2", "PENDING", 3000, "r4b"]];
const RUN_STATUS = { r1: "WAITING_APPROVAL", r2: "WAITING_APPROVAL", r3: "WAITING_APPROVAL", r3b: "WAITING_APPROVAL", r3c: "WAITING_APPROVAL", r4: "COMPLETED", r4b: "FAILED", "r-orphan": "RUNNING", "r-ghost": "WAITING_APPROVAL" };
const EXPIRED_LABELS = ["approvals_pending_expired_total", "approvals_pending_expired_run_waiting", "approvals_pending_expired_run_other", "runs_waiting_approval_total"];
const expiredPending = (a) => a[1] === "PENDING" && a[4] !== undefined && a[4] < 0;
const ALL_TEMPLATES =[...TEMPLATES, ...ODD_TEMPLATES];
const published = (t) => t.vis === "PUBLIC" && t.ok === true;
const agentLists = (t) => (Array.isArray(t.snapshot?.agents) ? t.snapshot.agents.map((a) => (a && typeof a === "object" && !Array.isArray(a) ? a.tools : undefined)) : []);
const verList = (v) => (v[1] && typeof v[1] === "object" ? v[1].tools : undefined);

const utcDay = (at) => at.toISOString().slice(0, 10);
function expected(at = NOW) {
  const e = { census_utc_date: utcDay(at), users_total: users.length };
  for (let i = 0; i <= 11; i++) e[`users_created_month_${i}`] = users.filter((u) => bucket(u.created, at) === String(i)).length;
  e.users_created_older_than_12_months = users.filter((u) => bucket(u.created, at) === "older").length;
  const dom = (u) => emailDomain(u.email);
  e.users_email_example_invalid = users.filter((u) => dom(u) === "example.invalid").length;
  e.users_email_yulalab_com = users.filter((u) => dom(u) === "yulalab.com").length;
  e.users_email_apple_private_relay = users.filter((u) => dom(u) === "privaterelay.appleid.com").length;
  e.users_email_other = users.length - e.users_email_example_invalid - e.users_email_yulalab_com - e.users_email_apple_private_relay;
  e.users_active_7d = activeIn(7);
  e.users_active_30d = activeIn(30);
  e.tenants_total = TENANTS.length;
  e.tenants_with_run = RUN_TENANTS.size;
  e.tenants_with_store_subscription = SUB_TENANTS.size;
  e.users_in_tenants_with_store_subscription = users.filter((u) => SUB_TENANTS.has(u.tenant)).length;
  e.mobile_subscriptions_total = SUBS.length;
  for (const st of ["active", "in_grace_period", "expired", "revoked", "paused"]) e[`mobile_subscriptions_status_${st}`] = SUBS.filter((s) => s[2] === st).length;
  e.mobile_subscriptions_status_other = SUBS.filter((s) => !["active", "in_grace_period", "expired", "revoked", "paused"].includes(s[2])).length;
  e.mobile_subscriptions_auto_renew = SUBS.filter((s) => s[4]).length;
  e.mobile_subscriptions_updated_30d = SUBS.filter((s) => s[5] < 720).length;
  e.mobile_subscriptions_verified_30d = SUBS.filter((s) => s[6] < 720).length;
  e.mobile_subscriptions_plan_tier_paid = SUBS.filter((s) => PAID(s[3])).length;
  Object.assign(e, reverifyOracle(SUBS));
  e.tenants_with_store_subscription_plan_paid = [...SUB_TENANTS].filter((t) => PAID(TENANT_PLAN[t] ?? "FREE")).length;
  // BRA-285 audit group (independent of the SQL: Date arithmetic and string rules over the same fixture)
  e.mobile_subscriptions_active_past_expiry = SUBS.filter((s) => s[2] === "active" && s[7] < 0).length;
  const usersOf = (t) => users.filter((u) => u.tenant === t);
  const onlyDomains = (t, allowed) => usersOf(t).length > 0 && usersOf(t).every((u) => allowed.includes(emailDomain(u.email)));
  e.tenants_with_store_subscription_only_yulalab_users = [...SUB_TENANTS].filter((t) => onlyDomains(t, ["yulalab.com"])).length;
  e.tenants_with_store_subscription_only_yulalab_or_relay_users = [...SUB_TENANTS].filter((t) => onlyDomains(t, ["yulalab.com", "privaterelay.appleid.com"])).length;
  e.tenants_paid_plan_without_entitlement_events = TENANTS.filter((t) => PAID(TENANT_PLAN[t] ?? "FREE") && !EVENTS.some((ev) => ev[1] === t)).length;
  e.tenants_with_stripe_customer_id = TENANTS.filter((t) => nonBlank(STRIPE_CUS[t])).length;
  e.tenants_with_stripe_subscription_id = TENANTS.filter((t) => nonBlank(STRIPE_SUB[t])).length;
  e.tenants_with_stripe_record = TENANTS.filter((t) => nonBlank(STRIPE_CUS[t]) || nonBlank(STRIPE_SUB[t])).length;
  e.external_connections_total = CONNS.length;
  e.external_connections_http = CONNS.filter((c) => c[2].trim().toLowerCase().startsWith("http://")).length;
  const tpl = ALL_TEMPLATES.map((t) => ({ pub: published(t), lists: agentLists(t) }));
  e.templates_published_total = ALL_TEMPLATES.filter(published).length;
  e.templates_published_unregistered_tool = tpl.filter((t) => t.pub && t.lists.some(refuses)).length;
  e.templates_published_connector_tool = tpl.filter((t) => t.pub && t.lists.some(hasConnector)).length;
  e.templates_unpublished_unregistered_tool = tpl.filter((t) => !t.pub && t.lists.some(refuses)).length;
  e.agent_versions_total = VERSIONS.length;
  // A JSON null `tools` in a version snapshot is refused (rollback: `snap.tools === undefined ? skip : guardAgentTools(snap.tools)`
  // and evaluateAgentTools(null) is a shape refusal); in a template `a.tools ?? []` makes it empty. An absent key is skipped.
  e.agent_versions_unregistered_tool = VERSIONS.filter((v) => { const l = verList(v); return l === null ? true : refuses(l); }).length;
  e.agent_versions_connector_tool = VERSIONS.filter((v) => hasConnector(verList(v))).length;
  e.approvals_total = APPROVALS.length;
  e.approvals_created_last_30d = APPROVALS.filter((a) => a[2] < 720).length;
  e.approvals_approved = APPROVALS.filter((a) => a[1] === "APPROVED").length;
  e.approvals_pending_expired_total = APPROVALS.filter(expiredPending).length;
  e.approvals_pending_expired_run_waiting = APPROVALS.filter((a) => expiredPending(a) && RUN_STATUS[a[3]] === "WAITING_APPROVAL").length;
  e.approvals_pending_expired_run_other = APPROVALS.filter((a) => expiredPending(a) && RUN_STATUS[a[3]] !== undefined && RUN_STATUS[a[3]] !== "WAITING_APPROVAL").length;
  e.runs_waiting_approval_total = RUNS.filter((r) => RUN_STATUS[r[0]] === "WAITING_APPROVAL").length;
  return e;
}
const expectedMasked = (at) => Object.fromEntries(Object.entries(expected(at)).map(([k, v]) => [k, k === "census_utc_date" ? v : mask(v)]));

// The shell prints the UTC day before SQLC1 reads its own clock. Bound both by this
// invocation, not by fixture setup. At month rollover all 13 buckets must match ONE month.
function expectedForRun(kv, start, end) {
  const first = expectedMasked(start);
  if (kv.census_utc_date !== first.census_utc_date) {
    assert.equal(kv.census_utc_date, utcDay(end), "census_utc_date");
    return expectedMasked(end);
  }
  if (monthStart(0, start).getTime() !== monthStart(0, end).getTime() &&
      Object.keys(first).some((k) => k.startsWith("users_created_") && kv[k] !== first[k])) {
    return { ...expectedMasked(end), census_utc_date: first.census_utc_date };
  }
  return first;
}

test("the census clock accepts only UTC days spanned by that run, even across midnight", () => {
  const before = new Date("2026-12-15T23:59:59.999Z");
  const after = new Date("2026-12-16T00:00:00.000Z");
  const old = { census_utc_date: "2026-12-15" };
  const fresh = { census_utc_date: "2026-12-16" };
  assert.equal(expectedForRun(old, before, after).census_utc_date, old.census_utc_date);
  assert.equal(expectedForRun(fresh, before, after).census_utc_date, fresh.census_utc_date);
  assert.throws(() => expectedForRun(old, after, after), /census_utc_date/);
  assert.throws(() => expectedForRun(fresh, before, before), /census_utc_date/);
});

test("SQLC1 can cross a UTC month after the date prints, but cannot mix two months", () => {
  const end = monthStart(-1);
  const start = new Date(end.getTime() - 1);
  const first = expectedMasked(start);
  const last = { ...expectedMasked(end), census_utc_date: utcDay(start) };
  assert.equal(last.users_created_month_0, "0");
  assert.equal(last.users_created_month_1, first.users_created_month_0);
  assert.deepEqual(expectedForRun(first, start, end), first);
  assert.deepEqual(expectedForRun(last, start, end), last);
  const mixed = { ...last, users_created_month_0: first.users_created_month_0 };
  assert.notDeepEqual(expectedForRun(mixed, start, end), mixed);
});

before(async () => {
  if (skipReason) return;
  tmp = mkdtempSync(join(tmpdir(), "braavo-census-realpg-"));
  pgdata = join(tmp, "pgdata");
  port = await freePort();
  let r = spawnSync(pg("initdb"), ["-D", pgdata, "-U", "postgres", "--auth=trust", "-E", "UTF8"], { encoding: "utf8" });
  assert.equal(r.status, 0, "initdb failed: " + r.stderr);
  r = spawnSync(pg("pg_ctl"), ["-D", pgdata, "-o", `-p ${port} -c listen_addresses=127.0.0.1 -c unix_socket_directories=`, "-l", join(tmp, "pg.log"), "-w", "start"], { encoding: "utf8" });
  assert.equal(r.status, 0, "pg_ctl start failed: " + r.stderr);
  sql("CREATE ROLE aicos SUPERUSER LOGIN", "postgres");
  sql("CREATE DATABASE aicos_prod OWNER aicos", "postgres");
  sql(`
    CREATE TYPE "TemplateVisibility" AS ENUM ('PUBLIC', 'UNLISTED', 'PRIVATE');
    CREATE TYPE "ApprovalStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED', 'EXPIRED');
    CREATE TABLE approvals (id text PRIMARY KEY, status "ApprovalStatus" NOT NULL, created_at timestamp(3) NOT NULL, run_id text, expires_at timestamp(3));
    CREATE TABLE tenants (id text PRIMARY KEY, plan text NOT NULL DEFAULT 'FREE', stripe_customer_id text UNIQUE, stripe_subscription_id text);
    CREATE TABLE users (id text PRIMARY KEY, tenant_id text NOT NULL, email text NOT NULL, created_at timestamp(3) NOT NULL);
    CREATE TABLE activity_log (id text PRIMARY KEY, tenant_id text NOT NULL, actor text NOT NULL, action text NOT NULL, created_at timestamp(3) NOT NULL);
    CREATE TABLE devices (id text PRIMARY KEY, user_id text NOT NULL, last_seen_at timestamp(3) NOT NULL);
    CREATE TABLE companies (id text PRIMARY KEY, tenant_id text NOT NULL);
    CREATE TABLE pipelines (id text PRIMARY KEY, company_id text NOT NULL);
    CREATE TYPE "RunStatus" AS ENUM ('PENDING', 'RUNNING', 'PAUSED', 'WAITING_APPROVAL', 'COMPLETED', 'FAILED', 'CANCELLED');
    CREATE TABLE runs (id text PRIMARY KEY, pipeline_id text NOT NULL, status "RunStatus" NOT NULL DEFAULT 'PENDING');
    CREATE TABLE mobile_subscriptions (id text PRIMARY KEY, tenant_id text NOT NULL, status text NOT NULL, plan_tier text NOT NULL, auto_renew boolean NOT NULL DEFAULT true, updated_at timestamp(3) NOT NULL, last_verified_at timestamp(3) NOT NULL, expires_at timestamp(3) NOT NULL, provider text NOT NULL, store_environment text);
    CREATE TABLE entitlement_events (id text PRIMARY KEY, tenant_id text NOT NULL);
    CREATE TABLE external_connections (id text PRIMARY KEY, tenant_id text NOT NULL, base_url text NOT NULL);
    CREATE TABLE company_templates (id text PRIMARY KEY, slug text, name text, visibility "TemplateVisibility" NOT NULL DEFAULT 'PRIVATE', is_approved boolean NOT NULL DEFAULT false, snapshot jsonb NOT NULL);
    CREATE TABLE agent_versions (id text PRIMARY KEY, agent_id text, version int, snapshot jsonb NOT NULL);
  `);
  const ins = (table, rows) => sql(`INSERT INTO ${table} VALUES ${rows.join(",\n")}`);
  const sqlText = (v) => (v === undefined ? "NULL" : q(v));
  ins("tenants", TENANTS.map((t) => `(${q(t)}, ${q(TENANT_PLAN[t] ?? "FREE")}, ${sqlText(STRIPE_CUS[t])}, ${sqlText(STRIPE_SUB[t])})`));
  ins("approvals", APPROVALS.map(([id, st, h, run, exp]) => `(${q(id)}, ${q(st)}, ${q(tsOf(agoH(h)))}, ${run === undefined ? "NULL" : q(run)}, ${exp === undefined ? "NULL" : q(tsOf(agoH(-exp)))})`));
  ins("users", users.map((u) => `(${q(u.id)}, ${q(u.tenant)}, ${q(u.email)}, ${q(tsOf(u.created))})`));
  const acts = [["system", 1], ["ghost-user", 2], ["system", 800]].map(([a, h], i) => `('as${i}', 't1', ${q(a)}, 'x', ${q(tsOf(agoH(h)))})`);
  users.forEach((u, i) => (u.act ?? []).forEach((h, j) => acts.push(`('a${i}_${j}', ${q(u.tenant)}, ${q(u.id)}, 'auth.login', ${q(tsOf(agoH(h)))})`)));
  ins("activity_log", acts);
  ins("devices", [...users.flatMap((u, i) => (u.dev === undefined ? [] : [`('d${i}', ${q(u.id)}, ${q(tsOf(agoH(u.dev)))})`])), `('dg', 'ghost-user', ${q(tsOf(agoH(1)))})`]);
  ins("companies", COMPANIES.map(([id, t]) => `(${q(id)}, ${q(t)})`));
  ins("pipelines", PIPELINES.map(([id, c]) => `(${q(id)}, ${q(c)})`));
  ins("runs", RUNS.map(([id, p]) => `(${q(id)}, ${q(p)}, ${q(RUN_STATUS[id])})`));
  ins("mobile_subscriptions", SUBS.map(subRow));
  ins("entitlement_events", EVENTS.map(([id, t]) => `(${q(id)}, ${q(t)})`));
  ins("external_connections", CONNS.map(([id, t, u]) => `(${q(id)}, ${q(t)}, ${q(u)})`));
  ins("company_templates", ALL_TEMPLATES.map((t) => `(${q(t.id)}, ${q("slug-" + t.id)}, ${q("name-" + t.id)}, ${q(t.vis)}, ${t.ok}, ${q(JSON.stringify(t.snapshot))}::jsonb)`));
  ins("agent_versions", VERSIONS.map(([id, s], i) => `(${q(id)}, 'a${i}', ${i + 1}, ${q(JSON.stringify(s))}::jsonb)`));

  // shims: sudo, docker (ps / exec ... psql) and timeout. Everything else is the real thing.
  shims = join(tmp, "shims");
  mkdirSync(shims);
  const put = (name, body) => { writeFileSync(join(shims, name), "#!/bin/bash\n" + body); chmodSync(join(shims, name), 0o755); };
  put("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"\n');
  put("timeout", 'while [ "$1" = -k ]; do shift 2; done\nshift\nexec "$@"\n');
  put("docker", 'case "$1" in\n  ps) printf "%s" "${FAKE_CONTAINERS-aicos-postgres-1}" | tr "," "\\n" ;;\n  exec) shift\n    while [ $# -gt 0 ]; do case "$1" in -i) shift ;; -e) export "$2"; shift 2 ;; *) break ;; esac; done\n    shift; exec "$@" ;;\n  *) echo "unexpected docker call: $*" >&2; exit 99 ;;\nesac\n');
});
after(() => {
  if (skipReason || !tmp) return;
  spawnSync(pg("pg_ctl"), ["-D", pgdata, "-m", "immediate", "-w", "stop"], { encoding: "utf8" });
  rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

/** Runs the remote script (as shipped, or a mutated copy) and the runner filter; returns raw and filtered output. */
function runCensus({ script = SCRIPT, containers } = {}) {
  const env = { ...process.env, PATH: `${shims}:${PGBIN}:${process.env.PATH}`, PGHOST: "127.0.0.1", PGPORT: String(port) };
  if (containers !== undefined) env.FAKE_CONTAINERS = containers;
  const start = new Date();
  const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8", env });
  const end = new Date();
  assert.equal(r.status, 0, "remote script failed: " + r.stderr);
  const dir = mkdtempSync(join(tmp, "filter-"));
  writeFileSync(join(dir, "raw.txt"), r.stdout);
  const f = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${FILTER}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
  assert.equal(f.status, 0, f.stderr);
  const kv = Object.fromEntries(f.stdout.split("\n").filter(Boolean).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { raw: r.stdout, out: f.stdout, kv, exp: expectedForRun(kv, start, end) };
}
const tableDigest = () => sql(`SELECT md5(concat_ws('|', ${["approvals", "tenants", "users", "activity_log", "devices", "companies", "pipelines", "runs", "mobile_subscriptions", "entitlement_events", "external_connections", "company_templates", "agent_versions"].map((t) => `(SELECT count(*) || md5(string_agg(x::text, '|' ORDER BY x::text)) FROM ${t} x)`).join(", ")}))`);

test("the fixture exercises every case: four of the five buckets, exactly 5, empty buckets, every e-mail class", T, () => {
  const e = expected();
  assert.ok(Object.values(e).some((v) => v === 5), "a value of exactly 5");
  const seen = new Set(Object.entries(e).filter(([k]) => k !== "census_utc_date").map(([, v]) => mask(v)));
  for (const b of ["0", "1-4", "5-19", "20-99"]) assert.ok(seen.has(b), `the fixture has a value in bucket ${b} (100+ and every edge: the boundary test below)`);
  assert.equal(e.users_created_month_3, 0);
  assert.equal(e.users_created_month_1, 4); // 3 + the last second of last month
  assert.ok(e.users_created_older_than_12_months >= 7);
  assert.ok(e.users_email_other >= 5 && e.users_email_example_invalid >= 5 && e.users_email_apple_private_relay < 5);
  assert.ok(e.users_active_7d >= 5 && e.users_active_30d > e.users_active_7d);
  assert.equal(Object.keys(e).length, LABELS.length);
});

test("the census prints every fixed label once, in order, with the oracle's numbers as buckets", T, () => {
  const { out, kv, exp } = runCensus();
  assert.deepEqual(out.split("\n").filter(Boolean).map((l) => l.split("=")[0]), LABELS);
  for (const l of LABELS) assert.equal(kv[l], exp[l], l);
  // the thirteen month buckets add up to the total (the fixture has no future-dated user)
  const sum = Array.from({ length: 12 }, (_, i) => expected()[`users_created_month_${i}`]).reduce((a, b) => a + b, expected().users_created_older_than_12_months);
  assert.equal(sum, expected().users_total);
  assert.equal(expected().users_email_example_invalid + expected().users_email_yulalab_com + expected().users_email_apple_private_relay + expected().users_email_other, expected().users_total);
});

test("no exact count ever reaches the output: only the five buckets, neither in the raw script output nor after the filter", T, () => {
  const { raw, out } = runCensus();
  for (const text of [raw, out]) {
    for (const l of text.split("\n").filter(Boolean)) {
      const [label, value] = [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)];
      if (label === "census_utc_date") continue;
      assert.match(value, BUCKET_RE, l);
    }
  }
  assert.ok(out.includes("=1-4") && out.includes("=0\n") && out.includes("=5-19") && out.includes("=20-99"), "the fixture does produce the buckets");
});

test("only fixed labels and numbers leave the script: no e-mail, domain, id, slug, URL or tool name", T, () => {
  const { raw, out } = runCensus();
  for (const text of [raw, out]) {
    // the label names themselves contain words such as yulalab / http: look at what stands after the "="
    assert.doesNotMatch(text.replace(/^[a-z0-9_]+=/gm, ""), /@|example|yulalab|appleid|gmail|slug-|name-|old_tool_name|fetch_metrics|mcp_|http|\bu\d+\b|\bt\d+\b|ghost|aicos|[a-z]/i);
    for (const l of text.split("\n").filter(Boolean)) assert.match(l, /^[a-z0-9_]+=([0-9]{4}-[0-9]{2}-[0-9]{2}|0|1-4|5-19|20-99|100\+)$/, l);
  }
});

test("the census changes nothing: row digests of every table equal before and after; the session is READ ONLY", T, () => {
  const before = tableDigest();
  runCensus();
  assert.equal(tableDigest(), before);
  const r = spawnSync(pg("psql"), psqlArgs("aicos_prod"), { input: "begin read only;\ndelete from users;\ncommit;\n", encoding: "utf8", env: { ...process.env, PGOPTIONS: "-c default_transaction_read_only=on" } });
  assert.notEqual(r.status, 0);
  assert.equal(tableDigest(), before);
});

test("one failing group hides only its own labels: the other four groups still print", T, () => {
  sql("ALTER TABLE runs RENAME TO runs_gone");
  try {
    const { kv, exp } = runCensus();
    // SQLC3 (tenants, runs join) and SQLC7 (expired approvals, runs) read the renamed table: exactly their labels go
    const hidden = ["tenants_total", "tenants_with_run", "tenants_with_store_subscription", "users_in_tenants_with_store_subscription", ...EXPIRED_LABELS];
    for (const l of hidden) assert.equal(kv[l], "unavailable", l);
    for (const l of LABELS.filter((x) => !hidden.includes(x))) assert.equal(kv[l], exp[l], l);
  } finally {
    sql("ALTER TABLE runs_gone RENAME TO runs");
  }
});

test("no postgres container, or two of them, gives unavailable for every number and never a guess", T, () => {
  for (const containers of ["", "aicos-api-1,aicos-redis-1", "aicos-postgres-1,aicos-postgres-2"]) {
    const { kv } = runCensus({ containers });
    for (const l of LABELS.filter((x) => x !== "census_utc_date")) assert.equal(kv[l], "unavailable", `${containers}: ${l}`);
    assert.match(kv.census_utc_date, /^\d{4}-\d{2}-\d{2}$/);
  }
});

test("an empty database prints 0 everywhere (0 is its own bucket), and the template / version groups survive empty tables", T, () => {
  sql("CREATE DATABASE empty_census OWNER aicos TEMPLATE aicos_prod", "postgres"); // same schema
  const tables = ["approvals", "tenants", "users", "activity_log", "devices", "companies", "pipelines", "runs", "mobile_subscriptions", "entitlement_events", "external_connections", "company_templates", "agent_versions"];
  sql(`TRUNCATE ${tables.join(", ")}`, "empty_census");
  const env = { ...process.env, PATH: `${shims}:${PGBIN}:${process.env.PATH}`, PGHOST: "127.0.0.1", PGPORT: String(port) };
  // the shim runs psql with the script's own -d aicos_prod: point that name at the empty copy through PGDATABASE-free rename
  sql("ALTER DATABASE aicos_prod RENAME TO aicos_prod_full", "postgres");
  sql("ALTER DATABASE empty_census RENAME TO aicos_prod", "postgres");
  try {
    const r = spawnSync("bash", ["-s"], { input: SCRIPT, encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.split("\n").filter(Boolean);
    assert.equal(lines.length, LABELS.length);
    for (const l of lines.filter((x) => !x.startsWith("census_utc_date="))) assert.match(l, /=0$/, l);
  } finally {
    sql("ALTER DATABASE aicos_prod RENAME TO empty_census", "postgres");
    sql("ALTER DATABASE aicos_prod_full RENAME TO aicos_prod", "postgres");
    sql("DROP DATABASE empty_census", "postgres");
  }
});

// ---- mutations: the oracle comparison has teeth ------------------------------------------------------------------------
function mutated(from, to) {
  assert.ok(SCRIPT.includes(from), `mutation anchor not found: ${from}`);
  return SCRIPT.replaceAll(from, () => to); // a function: "$'" in the replacement text must stay literal
}
const differs = (script, labels) => {
  const { kv, exp } = runCensus({ script });
  return labels.filter((l) => kv[l] !== exp[l]);
};
test("mutation: without the server-side bucket conversion the filter still stops every exact count (unavailable, never printed)", T, () => {
  const script = mutated("case when n = 0 then '0' when n < 5 then '1-4' when n < 20 then '5-19' when n < 100 then '20-99' else '100+' end", "n::text");
  const { raw, kv } = runCensus({ script });
  assert.match(raw, /^users_total=\d{2}$/m, "the unconverted SQL does print an exact count");
  assert.equal(kv.users_total, "unavailable");
  assert.equal(kv.users_created_month_1, "unavailable");
  for (const [l, v] of Object.entries(kv)) if (l !== "census_utc_date") assert.match(v, /^(0|unavailable)$/, `${l}: only the 0 bucket (a real 0 is the same text) or unavailable can pass`);
  assert.ok(differs(script, LABELS).length > 0);
});
test("the bucket edges 0 / 1 / 4 / 5 / 19 / 20 / 99 / 100 (and 101, 100000) through the script and the filter, end to end", T, () => {
  const EDGES = [[0, "0"], [1, "1-4"], [4, "1-4"], [5, "5-19"], [19, "5-19"], [20, "20-99"], [99, "20-99"], [100, "100+"], [101, "100+"], [100000, "100+"]];
  sql("CREATE TABLE approvals_keep AS SELECT * FROM approvals");
  try {
    for (const [n, want] of EDGES) {
      sql(`TRUNCATE approvals; INSERT INTO approvals SELECT 'edge' || g, 'APPROVED', now() at time zone 'utc' FROM generate_series(1, ${n}) g`);
      const { kv } = runCensus();
      assert.equal(kv.approvals_total, want, `${n} rows`);
      assert.equal(kv.approvals_approved, want, `${n} approved rows`);
      assert.equal(kv.approvals_created_last_30d, want, `${n} recent rows`);
    }
  } finally {
    sql("TRUNCATE approvals; INSERT INTO approvals SELECT * FROM approvals_keep; DROP TABLE approvals_keep");
  }
  assert.equal(runCensus().kv.approvals_total, mask(expected().approvals_total));
});
test("mutation: e-mail domain by the FIRST @ instead of the last, or case-sensitive, gives different numbers", T, () => {
  assert.ok(differs(mutated("'@([^@]*)$'", "'@(.*)$'"), ["users_email_yulalab_com", "users_email_other"]).length > 0);
  assert.ok(differs(mutated("lower(coalesce(substring(email from '@([^@]*)$'), ''))", "coalesce(substring(email from '@([^@]*)$'), '')"), ["users_email_example_invalid", "users_email_yulalab_com"]).length > 0);
});
test("mutation: activity without the devices branch, or with a 7 day window for 30 days, gives different numbers", T, () => {
  const noDev = mutated("from public.devices v, w where v.last_seen_at", "from public.devices v, w where false and v.last_seen_at");
  assert.ok(differs(noDev, ["users_active_7d", "users_active_30d"]).length > 0);
  assert.ok(differs(mutated("interval '30 days'", "interval '7 days'"), ["users_active_30d"]).length > 0);
  assert.ok(differs(mutated("where s.ts >= w.t - interval '7 days'", "where s.ts >= w.t - interval '30 days'"), ["users_active_7d"]).length > 0);
});
test("the store subscription groups failing (SQLC3, SQLC8) hide exactly their labels, and the later Stripe group still prints", T, () => {
  sql("ALTER TABLE mobile_subscriptions RENAME TO mobile_subscriptions_gone");
  try {
    const { kv, exp } = runCensus();
    // SQLC3 (store subscription tenants) and SQLC8 read mobile_subscriptions: exactly their labels go (SQLC9 reads tenants only)
    const hidden = ["tenants_total", "tenants_with_run", "tenants_with_store_subscription", "users_in_tenants_with_store_subscription", ...SUB_LABELS, ...REVERIFY_LABELS]; // the BRA-314 groups (SQLC11, SQLC12) read mobile_subscriptions too
    for (const l of hidden) assert.equal(kv[l], "unavailable", l);
    for (const l of LABELS.filter((x) => !hidden.includes(x))) assert.equal(kv[l], exp[l], l);
    for (const l of STRIPE_LABELS) assert.equal(kv[l], exp[l], l);
  } finally {
    sql("ALTER TABLE mobile_subscriptions_gone RENAME TO mobile_subscriptions");
  }
});
test("the Stripe group (SQLC9, no longer the last) failing hides exactly its labels and the later audit group still prints", T, () => {
  sql("ALTER TABLE tenants RENAME COLUMN stripe_customer_id TO stripe_customer_id_gone");
  try {
    const { kv, exp } = runCensus();
    for (const l of STRIPE_LABELS) assert.equal(kv[l], "unavailable", l);
    for (const l of LABELS.filter((x) => !STRIPE_LABELS.includes(x))) assert.equal(kv[l], exp[l], l);
  } finally {
    sql("ALTER TABLE tenants RENAME COLUMN stripe_customer_id_gone TO stripe_customer_id");
  }
});
test("an earlier group failing (approvals: SQLC6 and SQLC7) hides exactly its labels", T, () => {
  sql("ALTER TABLE approvals RENAME TO approvals_gone");
  try {
    const { kv, exp } = runCensus();
    const hidden = ["approvals_total", "approvals_created_last_30d", "approvals_approved", ...EXPIRED_LABELS];
    for (const l of hidden) assert.equal(kv[l], "unavailable", l);
    for (const l of LABELS.filter((x) => !hidden.includes(x))) assert.equal(kv[l], exp[l], l);
  } finally {
    sql("ALTER TABLE approvals_gone RENAME TO approvals");
  }
});
test("mutation: month buckets, run join, subscription and http rules each have teeth", T, () => {
  assert.ok(differs(mutated("(g.i = 0 or u.c < m.m0 - make_interval(months => g.i - 1))", "true"), Array.from({ length: 12 }, (_, i) => `users_created_month_${i}`)).length > 0);
  assert.ok(differs(mutated("join public.runs r on r.pipeline_id = p.id", "left join public.runs r on r.pipeline_id = p.id"), ["tenants_with_run"]).length > 0);
  assert.ok(differs(mutated("count(distinct s.tenant_id)", "count(s.tenant_id)"), ["tenants_with_store_subscription"]).length > 0);
  assert.ok(differs(mutated("lower(btrim(base_url)) like 'http://%'", "base_url like 'http://%'"), ["external_connections_http"]).length > 0);
});
test("mutation: the Stripe group - blank text counted, only one of the two ids, or AND instead of OR give different numbers", T, () => {
  assert.ok(differs(mutated("where nullif(btrim(stripe_customer_id), '') is not null\n", "where stripe_customer_id is not null\n"), ["tenants_with_stripe_customer_id"]).length > 0);
  assert.ok(differs(mutated("where nullif(btrim(stripe_subscription_id), '') is not null\n", "where stripe_subscription_id is not null\n"), ["tenants_with_stripe_subscription_id"]).length > 0);
  assert.ok(differs(mutated(" is not null or nullif(btrim(stripe_subscription_id), '') is not null", " is not null"), ["tenants_with_stripe_record"]).length > 0);
  assert.ok(differs(mutated(" is not null or nullif(btrim(stripe_subscription_id), '') is not null", " is not null and nullif(btrim(stripe_subscription_id), '') is not null"), ["tenants_with_stripe_record"]).length > 0);
});
test("the Stripe fixture sits at the lower edge of its buckets, and the SQL reads no identifier text", T, () => {
  const e = expected();
  assert.equal(e.tenants_with_stripe_customer_id, 3);
  assert.equal(e.tenants_with_stripe_subscription_id, 3);
  assert.equal(e.tenants_with_stripe_record, 5);
  const sqlc9 = SCRIPT.match(/<<'SQLC9'\n([\s\S]*?)\nSQLC9\n/)[1];
  // every column reference sits inside nullif(btrim(col), '') is not null: nothing selects the text itself
  const refs = sqlc9.match(/(?<![a-z_])stripe_(customer|subscription)_id/g).length; // (the printed labels contain the name after an underscore)
  assert.equal((sqlc9.match(/nullif\(btrim\(stripe_(customer|subscription)_id\), ''\) is not null/g) || []).length, refs);
});
test("mutation: approvals with a 31 day window, or counting every non-pending status as approved, give different numbers", T, () => {
  assert.ok(differs(mutated("interval '30 days'", "interval '31 days'"), ["approvals_created_last_30d"]).length > 0);
  assert.ok(differs(mutated("status::text = 'APPROVED'", "status::text <> 'PENDING'"), ["approvals_approved"]).length > 0);
});
test("mutation: a SQL without the registry check counts fewer unregistered tool lists", T, () => {
  const script = mutated(" or not ((e #>> '{}') = any (reg.n))", "");  assert.ok(differs(script, ["templates_published_unregistered_tool", "agent_versions_unregistered_tool", "templates_unpublished_unregistered_tool"]).length > 0);
});
test("mutation: the expired-approval group - no expiry test, no status test, or an inverted run split each give different numbers", T, () => {
  assert.ok(differs(mutated("a.status::text = 'PENDING' and a.expires_at < (now() at time zone 'utc')", "a.status::text = 'PENDING'"), EXPIRED_LABELS).length > 0);
  assert.ok(differs(mutated("a.status::text = 'PENDING' and", "true and"), EXPIRED_LABELS).length > 0);
  assert.ok(differs(mutated("and x.status::text = 'WAITING_APPROVAL'", "and x.status::text <> 'WAITING_APPROVAL'"), EXPIRED_LABELS).length > 0);
});
test("the fixture puts the mutation-sensitive values at the lower edge of their bucket (a one-off change must cross the edge)", T, () => {
  const e = expected();
  assert.equal(e.users_email_yulalab_com, 5);
  assert.equal(e.tenants_with_run, 4);
  assert.equal(e.approvals_created_last_30d, 4);
  assert.equal(e.approvals_pending_expired_run_waiting, 4);
  assert.equal(e.approvals_pending_expired_run_other, 6);
  assert.equal(e.approvals_pending_expired_total, 10);
  assert.equal(e.runs_waiting_approval_total, 6);
  assert.equal(e.agent_versions_unregistered_tool, 6); // the registry-check mutation removes two (v2, v9): 6 -> 4 crosses 5
});
test("mutation: the store subscription group - window, status, auto renew, paid tier and the tenant join each give different numbers", T, () => {
  assert.ok(differs(mutated("where updated_at >= (now() at time zone 'utc') - interval '30 days'", "where updated_at >= (now() at time zone 'utc') - interval '31 days'"), ["mobile_subscriptions_updated_30d"]).length > 0);
  assert.ok(differs(mutated("where last_verified_at >= (now() at time zone 'utc') - interval '30 days'", "where last_verified_at >= (now() at time zone 'utc') - interval '31 days'"), ["mobile_subscriptions_verified_30d"]).length > 0);
  assert.ok(differs(mutated("from public.mobile_subscriptions where auto_renew\n", "from public.mobile_subscriptions where not auto_renew\n"), ["mobile_subscriptions_auto_renew"]).length > 0);
  assert.ok(differs(mutated("not in ('', 'FREE', 'MANUAL_REVIEW')", "not in ('', 'FREE')"), ["mobile_subscriptions_plan_tier_paid"]).length > 0);
  assert.ok(differs(mutated("where status = 'active'", "where true"), ["mobile_subscriptions_status_active"]).length > 0);
  assert.ok(differs(mutated(" and exists (select 1 from public.mobile_subscriptions s where s.tenant_id = t.id)", ""), ["tenants_with_store_subscription_plan_paid"]).length > 0);
});
test("the store subscription fixture sits at the lower edge of its buckets, and only the BRA-314 closed bucket (SQLC12) reads the environment", T, () => {
  const e = expected();
  assert.equal(e.mobile_subscriptions_total, 29);
  assert.equal(e.mobile_subscriptions_auto_renew, 5);
  assert.equal(e.mobile_subscriptions_updated_30d, 4);
  assert.equal(e.mobile_subscriptions_verified_30d, 4);
  assert.equal(e.mobile_subscriptions_plan_tier_paid, 4);
  assert.equal(e.tenants_with_store_subscription_plan_paid, 2);
  assert.ok(!LABELS.some((l) => /environment|sandbox|production|test_purchase/i.test(l)));
  // the environment is read by exactly one group: SQLC12 (closed_real_env_60d); every other group, SQLC11 included, runs on a table without store_environment
  const code = SCRIPT.replace(/#[^\n]*/g, "");
  const groupsWithEnv = [...code.matchAll(/pgq <<'(SQLC\d+)'\n([\s\S]*?)\n\1\n/g)].filter((m) => /environment|sandbox/i.test(m[2])).map((m) => m[1]);
  assert.deepEqual(groupsWithEnv, ["SQLC12"], "environment filter only in SQLC12");
});

// ---- BRA-314: the re-verification candidate buckets (SQLC11 + SQLC12) -------------------------------------------------------------------
// Extra rows (inserted, counted, deleted again inside the test) that put every sweeper condition on both sides: the provider trap (a Google row), the window ends, the status set
// (OPEN = active + in_grace_period), the stale threshold (7 days), the environment of the closed bucket (sandbox out; none, production and 'other' in) and the 60 day end.
// The census prints BUCKETS, so a single wrong row only shows when a count sits on a bucket edge. The fixture alone gives soon 1, recent 1, old 4, stale 4, grace 1, closed 15.
// PHASE 1 brings the counts to the UPPER edge of their bucket (4, 4, 4, 4, 4 and 19), with every trap row present: one wrongly COUNTED row (Google, sandbox, wrong window, wrong status)
// pushes a count over the edge. PHASE 2 adds exactly one more legitimate row each (5, 5, 5, 5, 5 and 20: the LOWER edge of the next bucket): one wrongly DROPPED row, or a window one
// side too narrow, pulls a count back under it.
const REVERIFY_PHASE1 = [
  ["x1", "t13", "active", "FREE", false, 5000, 5000, 1], // expiring (1 h ahead)
  ["x1b", "t13", "active", "FREE", false, 5000, 5000, 0.5], // expiring
  ["x2", "t13", "in_grace_period", "FREE", false, 5000, 5000, 1.5], // expiring: OPEN includes grace; also in_grace
  ["x3", "t13", "active", "FREE", false, 5000, 1, 3], // trap: 3 h ahead is outside the 2 h window, and verified recently, so not stale either
  ["x4", "t13", "active", "FREE", false, 5000, 5000, 1, "google"], // trap: provider
  ["x5", "t13", "active", "FREE", false, 5000, 5000, -23], // lapsed recent
  ["x5b", "t13", "active", "FREE", false, 5000, 5000, -12], // lapsed recent
  ["x6", "t13", "in_grace_period", "FREE", false, 5000, 5000, -23], // lapsed recent (grace); also in_grace
  ["x9", "t13", "expired", "FREE", false, 5000, 5000, -25], // trap for the OPEN groups (not open); counts as closed (no environment recorded = real)
  ["x10", "t13", "active", "FREE", false, 5000, 167, 100], // trap: verified 167 h ago is NOT stale
  ["x12", "t13", "in_grace_period", "FREE", false, 5000, 5000, 100], // grace, ends far ahead: in no sweeper group, but in_grace counts it
  ["x13", "t13", "expired", "FREE", false, 5000, 5000, -100, "apple", "sandbox"], // trap: sandbox is out of the closed bucket
  ["x14", "t13", "expired", "FREE", false, 5000, 5000, -100, "apple", "production"], // closed
  ["x15", "t13", "expired", "FREE", false, 5000, 5000, -100, "apple", "other"], // closed ('other' counts as real)
  ["x16", "t13", "expired", "FREE", false, 5000, 5000, -1439, "apple", "production"], // closed 59.96 days ago
  ["x17", "t13", "expired", "FREE", false, 5000, 5000, -1441, "apple", "production"], // trap: 60.04 days ago
  ["x18", "t13", "expired", "FREE", false, 5000, 5000, -100, "google", "production"], // trap: provider
  ["x19", "t13", "expired", "FREE", false, 5000, 5000, 5, "apple", "production"], // trap: expired with a FUTURE end
  ["x21", "t13", "in_grace_period", "FREE", false, 5000, 5000, 100, "google"], // trap: provider (grace)
];
const REVERIFY_PHASE2 = [
  ["x1c", "t13", "active", "FREE", false, 5000, 5000, 1.9], // expiring, close to the 2 h edge
  ["x5c", "t13", "active", "FREE", false, 5000, 5000, -23.5], // lapsed recent, close to the 24 h edge
  ["x8", "t13", "in_grace_period", "FREE", false, 5000, 5000, -25], // lapsed old (grace); also in_grace
  ["x11", "t13", "active", "FREE", false, 5000, 169, 100], // verified 169 h ago: stale
  ["x20", "t13", "expired", "FREE", false, 5000, 5000, -1430, "apple", ""], // closed, EMPTY environment counts as real
];
const REVERIFY_EXTRA = [...REVERIFY_PHASE1, ...REVERIFY_PHASE2];
const REVERIFY_LABELS = Object.keys(reverifyOracle([]));
test("BRA-314: the re-verification buckets count exactly the sweeper's candidate conditions (all four categories, the grace bound, the closed bucket) against a real schema", T, () => {
  const before = runCensus().kv;
  const exp0 = reverifyOracle(SUBS);
  for (const l of REVERIFY_LABELS) assert.equal(before[l], mask(exp0[l]), `fixture only: ${l}`);
  assert.deepEqual(REVERIFY_LABELS.map((l) => exp0[l]), [1, 1, 4, 4, 1, 15], "the fixture alone");
  const insert = (rows) => sql(`INSERT INTO mobile_subscriptions VALUES ${rows.map(subRow).join(",\n")}`);
  try {
    // phase 1: every count on the UPPER edge of its bucket (a wrongly counted row crosses it)
    insert(REVERIFY_PHASE1);
    const exp1 = reverifyOracle([...SUBS, ...REVERIFY_PHASE1]);
    assert.deepEqual(REVERIFY_LABELS.map((l) => exp1[l]), [4, 4, 4, 4, 4, 19], "phase 1 numbers");
    const k1 = runCensus().kv;
    assert.deepEqual(REVERIFY_LABELS.map((l) => k1[l]), ["1-4", "1-4", "1-4", "1-4", "1-4", "5-19"], "phase 1 buckets");
    // phase 2: one more legitimate row each, every count on the LOWER edge of the next bucket (a wrongly dropped row, a window too narrow, pulls it back)
    insert(REVERIFY_PHASE2);
    const exp2 = reverifyOracle([...SUBS, ...REVERIFY_EXTRA]);
    assert.deepEqual(REVERIFY_LABELS.map((l) => exp2[l]), [5, 5, 5, 5, 5, 20], "phase 2 numbers");
    const k2 = runCensus().kv;
    assert.deepEqual(REVERIFY_LABELS.map((l) => k2[l]), ["5-19", "5-19", "5-19", "5-19", "5-19", "20-99"], "phase 2 buckets");
    for (const l of REVERIFY_LABELS) assert.equal(k2[l], mask(exp2[l]), l);
  } finally {
    sql(`DELETE FROM mobile_subscriptions WHERE id IN (${REVERIFY_EXTRA.map((r) => q(r[0])).join(", ")})`);
  }
});

test("BRA-314 mutation: a wrongly counted row (phase 1 edges) or a window one side too narrow (phase 2 edges) changes the printed bucket of the mutated label", T, () => {
  const L = (name) => `reverify_candidates_${name}`;
  const mutRe = (re, to) => { assert.match(SCRIPT, re); return SCRIPT.replace(re, to); };
  const flips = (script, label, bucket) => assert.notEqual(runCensus({ script }).kv[label], bucket, `${label} must leave bucket ${bucket}`);
  const ids = REVERIFY_EXTRA.map((r) => q(r[0])).join(", ");
  const insert = (rows) => sql(`INSERT INTO mobile_subscriptions VALUES ${rows.map(subRow).join(",\n")}`);
  try {
    insert(REVERIFY_PHASE1); // counts on the upper edge: 4, 4, 4, 4, 4, 19
    flips(mutRe(/(reverify_candidates_expiring_soon'[^;]*?)provider = 'apple' and /, "$1"), L("expiring_soon"), "1-4"); // the Google row x4 would count
    flips(mutRe(/(reverify_candidates_closed_real_env_60d'[^;]*?)coalesce\(store_environment, ''\) <> 'sandbox' and /, "$1"), L("closed_real_env_60d"), "5-19"); // the sandbox row x13
    flips(mutRe(/expires_at <= \(now\(\) at time zone 'utc'\) and expires_at >= \(now\(\) at time zone 'utc'\) - interval '60 days'/, "expires_at >= (now() at time zone 'utc') - interval '60 days'"), L("closed_real_env_60d"), "5-19"); // x19, a future end
    flips(mutated("interval '7 days'", "interval '6 days'"), L("stale_unverified"), "1-4"); // x10, verified 167 h ago
    insert(REVERIFY_PHASE2); // counts on the lower edge: 5, 5, 5, 5, 5, 20
    flips(mutRe(/expires_at >= \(now\(\) at time zone 'utc'\) - interval '24 hours'/, "expires_at >= (now() at time zone 'utc') - interval '23 hours'"), L("lapsed_recent"), "5-19"); // x5c, 23.5 h
    flips(mutRe(/expires_at <= \(now\(\) at time zone 'utc'\) \+ interval '2 hours'/, "expires_at <= (now() at time zone 'utc') + interval '1 hour'"), L("expiring_soon"), "5-19"); // x1c, 1.9 h
    flips(mutated("interval '7 days'", "interval '8 days'"), L("stale_unverified"), "5-19"); // x11, 169 h
    flips(mutated("interval '60 days'", "interval '59 days'"), L("closed_real_env_60d"), "20-99"); // x16 and x20
    assert.equal(runCensus().kv[L("expiring_soon")], "5-19", "the unmutated script still prints the edge bucket");
  } finally {
    sql(`DELETE FROM mobile_subscriptions WHERE id IN (${ids})`);
  }
});

test("BRA-314: without the store_environment column only closed_real_env_60d is unavailable; the five other re-verification buckets are still printed (real schema)", T, () => {
  sql("ALTER TABLE mobile_subscriptions RENAME COLUMN store_environment TO store_environment_gone");
  try {
    const { kv, exp: baseline } = runCensus();
    const exp = reverifyOracle(SUBS);
    for (const l of REVERIFY_LABELS) assert.equal(kv[l], l === "reverify_candidates_closed_real_env_60d" ? "unavailable" : mask(exp[l]), l);
    for (const l of LABELS.filter((x) => !REVERIFY_LABELS.includes(x))) assert.equal(kv[l], baseline[l], l); // nothing else is touched
    // the answer to "which labels are unavailable on a schema without store_environment (live today, until the v0.2.10 migration)": exactly one
    assert.deepEqual(Object.entries(kv).filter(([, v]) => v === "unavailable").map(([k]) => k), ["reverify_candidates_closed_real_env_60d"]);
    // SQLC12 is now the LAST group: its failing is why the trailing `true` is needed; without it the script would not exit 0
    assert.throws(() => runCensus({ script: mutated("fi\ntrue\n", "fi\n") }), /remote script failed/);
  } finally {
    sql("ALTER TABLE mobile_subscriptions RENAME COLUMN store_environment_gone TO store_environment");
  }
});

// ---- BRA-285: the store subscription AUDIT group (SQLC10, the LAST group) ---------------------------------------------------------------
test("the audit group (SQLC10, no longer the last: the BRA-314 groups follow) failing hides exactly its four labels and the groups after it still print", T, () => {
  sql("ALTER TABLE entitlement_events RENAME TO entitlement_events_gone");
  try {
    const { kv, exp } = runCensus();
    for (const l of AUDIT_LABELS) assert.equal(kv[l], "unavailable", l);
    for (const l of LABELS.filter((x) => !AUDIT_LABELS.includes(x))) assert.equal(kv[l], exp[l], l);
  } finally {
    sql("ALTER TABLE entitlement_events_gone RENAME TO entitlement_events");
  }
});
test("the audit group prints the oracle's buckets, and the fixture sits at the lower edge of its buckets (a one-off change crosses it)", T, () => {
  const e = expected();
  const { kv } = runCensus();
  for (const l of AUDIT_LABELS) assert.equal(kv[l], mask(e[l]), l);
  assert.equal(e.mobile_subscriptions_active_past_expiry, 4);
  assert.equal(e.tenants_with_store_subscription_only_yulalab_users, 1);
  assert.equal(e.tenants_with_store_subscription_only_yulalab_or_relay_users, 5);
  assert.equal(e.tenants_paid_plan_without_entitlement_events, 4);
  // the traps exist: an active record that has not expired, subscribed tenants with no user at all, an event-less MANUAL_REVIEW tenant
  assert.ok(SUBS.some((s) => s[2] === "active" && s[7] > 0));
  assert.equal(SUB_TENANTS.size - [...SUB_TENANTS].filter((t) => users.some((u) => u.tenant === t)).length, 4);
  assert.equal(TENANT_PLAN.t6, "MANUAL_REVIEW");
  assert.ok(!EVENTS.some((ev) => ev[1] === "t6"));
});
test("mutation: active past expiry - no expiry test, no status test or an inverted expiry each give different numbers", T, () => {
  const L = ["mobile_subscriptions_active_past_expiry"];
  const base = "where status = 'active' and expires_at < (now() at time zone 'utc')";
  assert.ok(differs(mutated(base, "where status = 'active'"), L).length > 0);
  assert.ok(differs(mutated(base, "where expires_at < (now() at time zone 'utc')"), L).length > 0);
  assert.ok(differs(mutated(base, "where status = 'active' and expires_at > (now() at time zone 'utc')"), L).length > 0);
});
test("mutation: only internal / relay users - case, last-@ rule, the user-exists test, the NOT EXISTS and the relay list each have teeth", T, () => {
  const L = ["tenants_with_store_subscription_only_yulalab_users", "tenants_with_store_subscription_only_yulalab_or_relay_users"];
  assert.ok(differs(mutated("lower(coalesce(substring(u.email from '@([^@]*)$'), ''))", "coalesce(substring(u.email from '@([^@]*)$'), '')"), L).length > 0, "case");
  assert.ok(differs(mutated("substring(u.email from '@([^@]*)$')", "substring(u.email from '@(.*)$')"), L).length > 0, "first @");
  assert.ok(differs(mutated("      and exists (select 1 from public.users u where u.tenant_id = t.id)\n", ""), L).length > 0, "users exist");
  assert.ok(differs(mutated("      and not exists (select 1 from public.users u where u.tenant_id = t.id and", "      and exists (select 1 from public.users u where u.tenant_id = t.id and"), L).length > 0, "not exists");
  assert.ok(differs(mutated("not in ('yulalab.com', 'privaterelay.appleid.com')", "<> 'yulalab.com'"), L).length > 0, "relay list dropped");
  assert.ok(differs(mutated("<> 'yulalab.com'", "not in ('yulalab.com', 'privaterelay.appleid.com')"), L).length > 0, "relay list added to the first label");
});
test("mutation: paid plan without ledger rows - no ledger test, a ledger test on the wrong key, MANUAL_REVIEW counted as paid, or FREE counted as paid", T, () => {
  const L = ["tenants_paid_plan_without_entitlement_events"];
  assert.ok(differs(mutated("      and not exists (select 1 from public.entitlement_events e where e.tenant_id = t.id)", ""), L).length > 0, "no ledger test");
  assert.ok(differs(mutated("e.tenant_id = t.id)\n) as r;", "true)\n) as r;"), L).length > 0, "wrong key");
  assert.ok(differs(mutated("t.plan::text not in ('FREE', 'MANUAL_REVIEW')", "t.plan::text not in ('FREE')"), L).length > 0, "MANUAL_REVIEW paid");
  assert.ok(differs(mutated("t.plan::text not in ('FREE', 'MANUAL_REVIEW')", "t.plan::text not in ('MANUAL_REVIEW')"), L).length > 0, "FREE paid");
});
test("the audit SQL reads no address, domain, id or text: only counts of rows and of tenants", T, () => {
  const sqlc10 = SCRIPT.match(/<<'SQLC10'\n([\s\S]*?)\nSQLC10\n/)[1];
  assert.doesNotMatch(sqlc10, /\bselect\s+(u|t|e|s)\.(email|id|plan|tenant_id)\b/i);
  assert.doesNotMatch(sqlc10, /\bgroup by\b|string_agg|array_agg/i);
});
