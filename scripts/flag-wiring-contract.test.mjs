// YENI-10: a feature flag that is only declared in code never reaches production unless the
// deploy wiring carries it. Two different paths exist and each needs its own wiring:
//  - STATIC: `process.env.NEXT_PUBLIC_X` written literally is inlined into the bundle at
//    `next build`, so it needs a Dockerfile.ui ARG/ENV in the build stage AND a deploy.yml build-arg.
//  - RUNTIME: flags read per request (lib/**/flag.ts, whole `process.env` passed) and the API's
//    flags need an `environment:` entry on the right compose.prod.yaml service; a build ARG does
//    not reach the `runner` layer.
// The static and UI-runtime sets are derived by scanning the source, so a new flag that is not
// wired breaks this test. The API list is explicit.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { approvalSnapshot } from "./approval-flag-evidence.mjs";

const ROOT = process.env.FLAG_WIRING_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

// Names that are read in code but deliberately NOT wired. Each needs a reason; an entry that
// stops being read (or becomes wired) fails the test so the list cannot rot.
const STATIC_EXCLUDED = {
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "analytics domain is intentionally unset in production builds (tag omitted); wire it before enabling analytics",
};
const API_FLAGS = [
  "EXACT_ACTION_APPROVAL",
  "STEP_APPROVAL_GATE",
  "AUTH_COOKIE_MODE",
  "JOB_STATE_DUAL_WRITE",
  "ORDERED_REVIEW_GATE",
  "RLS_BIND_SYSTEM_SCOPE",
  "HEALTH_PROBE_KEY",
  "TRIGGER_ORIGIN_GATE",
  "SOURCE_INTAKE_AUTH",
  "EGRESS_RULES_APPROVAL",
  "WEBHOOK_CREDENTIAL_STORE",
  "WEBHOOK_SENDER_GRANTS",
  "EMAIL_TRIGGER",
  "EGRESS_RULES_ENFORCE",
  "PAIRED_APPROVAL_OUTBOX",
  "PAIRING_PASSWORD_SESSIONS",
  "ACCOUNT_CLOSURE",
  "AGENT_MODEL_AUTHORITY",
  "AGENT_QUESTION_LIMIT",
  "AGENT_QUOTA_ENABLED",
  "APPROVAL_EXPIRY_NOTIFICATIONS",
  "APPROVAL_FRAMES",
  "APPROVAL_SESSION_STAMP",
  "APPROVALS_WAIT",
  "BENCH_TENANT_EVAL",
  "BUDGET_ALERT_DELIVERY",
  "CODING_COMPLETION_RECEIPTS",
  "COMPUTER_ACTIONS",
  "COMPUTER_ASSIGNMENTS",
  "COMPUTER_LOOK",
  "COMPUTER_SLEEP_EVENTS",
  "COMPUTER_STALL_EVENTS",
  "CAPPED_CONNECTOR_CALLS",
  "CONNECTOR_CALLS_ALWAYS_ASK",
  "CONNECTOR_SPEND_TABLE",
  "DEPLOY_HEALTH_CORRELATION",
  "DEPLOY_HEALTH_PROBE",
  "DESKTOP_NOTIFICATION_ACTIVITY",
  "ENROLLMENT_CODE",
  "EXECUTION_GRANTS",
  "EXECUTOR_CONTRACT",
  "EXTERNAL_AUTOMATION_ALERTS",
  "EXTERNAL_AUTOMATION_HEALTH",
  "EXTERNAL_PERSON_CONTROL",
  "OUTSIDE_APPROVAL_ASKS",
  "EXTERNAL_RETRY_STOP",
  "EXTERNAL_TARGET_LIST",
  "FREE_CONNECTOR_MARK",
  "FULL_DATA_EXPORT",
  "GENERATION_CALLER_IDENTITY",
  "GOVERNANCE_SCOPE_STOP",
  "JOB_ALERTS_ENABLED",
  "KNOWLEDGE_SELECTION",
  "LOCK_STATUS_WAKE",
  "MCP_AUTHORITY_READ",
  "MCP_RUN_AUTHORITY",
  "MCP_SPEND_PARITY",
  "MCP_TOOL_PREFERENCES",
  "MEDIA_CALLER_IDENTITY",
  "MEMBER_PROVIDER_KEYS",
  "MEMORY_CAPTURE_ASK",
  "MEMORY_CONSENT",
  "MEMORY_EDIT_RECOVERY",
  "MEMORY_IN_PROMPT",
  "MEMORY_ROLE_LIMIT",
  "MEMORY_SAVED_EDIT",
  "MEMORY_SAVED_READ",
  "MILESTONE_EVIDENCE_GATE",
  "MODEL_TEXT_MASKING",
  "MAKE_RUN_AUTHORITY",
  "N8N_RUN_AUTHORITY",
  "NOTIFICATION_TEST_SEND",
  "ORDERED_RULES_READ",
  "MANAGED_AGENT_DECISIONS",
  "PENDING_ADVISORY_READ",
  "PAIRED_PHONE_DECISIONS",
  "PAIRED_PHONE_STOP",
  "PAIRED_PIPELINE_TASKS",
  "PAIRED_PRIVATE_PUSH",
  "PLAYBOOK_CAPTURE",
  "PROVIDER_SPEND_CAP",
  "RELAY_COMMAND_RECEIPTS",
  "RELAY_SEALED_ENVELOPE",
  "RUN_BUDGET_SOURCE",
  "RUN_COST_ATTRIBUTION",
  "RUN_COST_CONSENT",
  "HOSTED_USAGE_METER",
  "IAP_ACCOUNT_TOKEN_CHECK",
  "NO_PAYMENT_GRACE",
  "RUN_EXECUTION_HOST",
  "RUN_LOOP_BUDGET",
  "RUN_RECEIPT_USAGE",
  "RUN_SINGLE_OWNER",
  "RUN_TASK_EFFECTS",
  "RUN_TOOL_LOOP",
  "SCHEDULE_FAILURE_POLICY",
  "SIGNED_BUNDLES",
  "SECOND_MODEL_READ",
  "SIGN_OUT_EVERYWHERE",
  "SECOND_STEP_SIGN_IN",
  "SKILL_INSTALL_AUTHORITY",
  "SKILL_INSTALL_APPROVAL_CLEANUP", // deletes rows once it is on
  "SKILL_STORE",
  "SPEND_CAP_LOCAL_FALLBACK",
  "SLACK_CUSTOMER_OAUTH",
  "TEAM_APPROVAL_DEFAULTS",
  "TEAM_SEATS",
  "TEAM_SKILLS",
  "TELEGRAM_CHANNEL",
  "TENANT_REPOS_ENABLED",
  "WATCH_APPROVALS",
  "WATCH_DECISIONS",
  "WATCH_REPLY",
  "COMPUTER_TARGET",
  "ARTIFACT_REVIEW",
  "ARTIFACT_REVIEW_WORDS",
  "WORK_SESSIONS",
];
// Flags the optional run worker reads as well: same name, same value as the api.
const WORKER_FLAGS = [
  "RLS_BIND_SYSTEM_SCOPE",
  "LOCK_STATUS_WAKE", // approval pushes leave from the worker as well (MOB-11)
  "EXACT_ACTION_APPROVAL",
  "STEP_APPROVAL_GATE",
  "JOB_STATE_DUAL_WRITE",
  "ORDERED_REVIEW_GATE",
  "MODEL_TEXT_MASKING",
  "EGRESS_RULES_ENFORCE",
  "PAIRED_APPROVAL_OUTBOX",
  "PAIRING_PASSWORD_SESSIONS",
  "ACCOUNT_CLOSURE",
  "AGENT_MODEL_AUTHORITY",
  "AGENT_QUESTION_LIMIT",
  "AGENT_QUOTA_ENABLED",
  "APPROVALS_WAIT",
  "COMPUTER_ACTIONS",
  "COMPUTER_ASSIGNMENTS",
  "COMPUTER_LOOK",
  "CAPPED_CONNECTOR_CALLS",
  "CONNECTOR_CALLS_ALWAYS_ASK",
  "CONNECTOR_SPEND_TABLE",
  "DESKTOP_NOTIFICATION_ACTIVITY",
  "EXECUTION_GRANTS",
  "EXECUTOR_CONTRACT",
  "EXTERNAL_RETRY_STOP",
  "EXTERNAL_TARGET_LIST",
  "FREE_CONNECTOR_MARK",
  "GOVERNANCE_SCOPE_STOP",
  "HOSTED_USAGE_METER", // the worker measures the CPU time of a run
  "MCP_AUTHORITY_READ",
  "MCP_RUN_AUTHORITY",
  "MCP_SPEND_PARITY",
  "MCP_TOOL_PREFERENCES",
  "MEMBER_PROVIDER_KEYS",
  "MEMORY_IN_PROMPT", // a step gets the note where it runs: in the worker, or in the api without one
  "MILESTONE_EVIDENCE_GATE",
  "MAKE_RUN_AUTHORITY",
  "N8N_RUN_AUTHORITY",
  "NOTIFICATION_TEST_SEND",
  "ORDERED_RULES_READ", // the run path asks the ordered rules in the worker (EK2-03)
  "PAIRED_PHONE_DECISIONS",
  "PAIRED_PHONE_STOP",
  "PLAYBOOK_CAPTURE",
  "PROVIDER_SPEND_CAP",
  "RUN_BUDGET_SOURCE",
  "RUN_COST_ATTRIBUTION",
  "RUN_COST_CONSENT", // the worker checks the approved limit again before a run and in its loop
  "RUN_EXECUTION_HOST",
  "RUN_LOOP_BUDGET",
  "RUN_SINGLE_OWNER", // the worker takes the run, the API sweeps and owns a step rerun
  "RUN_RECEIPT_USAGE", // the agent loop records calls to an own endpoint in the worker
  "RUN_TASK_EFFECTS",
  "RUN_TOOL_LOOP",
  "SCHEDULE_FAILURE_POLICY",
  "SECOND_MODEL_READ", // the reading happens where the step runs
  "SPEND_CAP_LOCAL_FALLBACK", // the limit is met where the step runs
  "TEAM_APPROVAL_DEFAULTS",
  "NO_PAYMENT_GRACE", // the limits of a plan are asked in the worker too
  "TEAM_SEATS", // which purchases give Team is asked in the worker too (EK4-04)
  "WATCH_DECISIONS",
  "WATCH_REPLY",
  "COMPUTER_TARGET",
  "WORK_SESSIONS",
];
// Server switches the web server reads per request under the api's own name: same value as the api.
const UI_SHARED_FLAGS = ["ORDERED_REVIEW_GATE"]; // EKP-08: the ordered-review pages
// Values a flag needs, not flags: passed through empty, so an unset host .env configures nothing.
const COMPANIONS = {
  api: [
    "PAIRING_DATABASE_URL",
    "MARKETPLACE_ADMIN_EMAILS", // without it ACCOUNT_CLOSURE refuses every administrator
    "TEAM_SEAT_MONTHLY_USD", // a price shown to seat managers, never charged; empty shows none
    "TEAM_SINGLE_SEAT_SINCE", // a date; with TEAM_SEATS on and this empty the server does not start
    "TEAM_SEATS_REVIEW_TENANTS", // workspaces where a store's test purchase gives Team; empty: nowhere
    "RUN_MAX_TURNS",
    "RUN_MAX_AGENT_MESSAGES",
    "EXECUTOR_DISPATCH_KEY",
    "EXECUTOR_DISPATCH_KID",
    "TELEGRAM_BOT_ID",
    "TELEGRAM_BOT_USERNAME", // optional: without it the phone shows the code but not the bot
    "TELEGRAM_WEBHOOK_SECRET",
    "SLACK_CLIENT_ID",
    "SLACK_CLIENT_SECRET",
    "SLACK_SIGNING_SECRET",
    "SLACK_APP_ID",
    "SLACK_INSTALL_KEY",
  ],
  worker: ["PAIRING_DATABASE_URL", "TEAM_SINGLE_SEAT_SINCE", "TEAM_SEATS_REVIEW_TENANTS", "RUN_MAX_TURNS", "RUN_MAX_AGENT_MESSAGES"],
};
// Read in code but never passed by compose. An empty TEAM_MODEL_POLICIES refuses every model call;
// the others need their own decision before they may reach production.
const NOT_PASSED = [
  "TEAM_MODEL_POLICIES",
  "WEB_CHECKOUT", // no plan is sold on the web; compose passes it when that is decided, and then the name moves into API_FLAGS
  "OUTBOUND_EMAIL_ENABLED",
  "OUTREACH_SEQUENCES_ENABLED",
  "VOICE_AGENT_ENABLED",
  "DEPLOY_MERGE_TOOLS_ENABLED",
  "WORKTREE_PLAN_ENABLED",
  "EXTERNAL_ALLOW_INSECURE_HTTP",
  // No route mounts its code yet; whoever mounts it moves the name into API_FLAGS.
  "GUEST_APPROVAL",
];

// Named in .env.example, not passed by compose and no switch of NOT_PASSED: the reason of each.
const NOT_FORWARDED = {
  API_PUBLIC_URL: "derived from APP_URL in production",
  N8N_API_KEY: "read by no code of the server: a connection holds its own credential",
  N8N_WEBHOOK_URL: "read by no code of the server: a connection holds its own address",
  NATIVE_TOOLUSE_PROVIDERS: "an emergency setting; unset means the built-in list, and an empty value would mean no provider",
  NEXT_PUBLIC_APP_NAME: "built into the web image",
  NEXT_PUBLIC_APP_URL: "built into the web image",
  NEXT_PUBLIC_API_URL: "built into the web image",
  NEXT_PUBLIC_AUTH_COOKIE_MODE: "built into the web image",
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "built into the web image",
  OFFLINE_MODE: "opens addresses of the local network to model calls: not by one line in the .env of a server with several customers",
  RUN_WORKER_ENABLED: "written by the deploy script when SEPARATE_WORKER is on",
  SELF_HOSTED_SURFACE_HOSTS: "only for a web image of an own domain",
  STRIPE_ENTERPRISE_YEARLY_PRICE_ID: "names no plan of its own: such a price goes to a person either way",
  VAPI_WEBHOOK_SECRET: "used only with VOICE_AGENT_ENABLED, which is not passed either",
  VOYAGE_API_KEY: "turning on search by meaning sends text to one more company: a decision of its own",
};
// Taken by compose, on purpose not in .env.example.
const EXAMPLE_LEAVES_OUT = {
  IMAGE_TAG: "written by scripts/install.sh and the deploy",
  SENTRY_TRACES_SAMPLE_RATE: "accepted and without effect; .env.example says so",
};

function walk(dir, out = []) {
  for (const f of readdirSync(dir)) {
    if (["node_modules", ".next", "dist", "coverage", "__tests__"].includes(f)) continue;
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(f) && !/\.(test|spec)\./.test(f)) out.push(p);
  }
  return out;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

function scanStatic(uiDir) {
  const found = new Set();
  for (const f of walk(uiDir)) {
    for (const m of stripComments(readFileSync(f, "utf8")).matchAll(/process\.env\.(NEXT_PUBLIC_[A-Z0-9_]+)/g)) found.add(m[1]);
  }
  return found;
}

function scanRuntimeUi(libDir) {
  const found = new Set();
  for (const f of walk(libDir).filter((p) => /\/flag\.ts$/.test(p))) {
    for (const m of stripComments(readFileSync(f, "utf8")).matchAll(/["'](NEXT_PUBLIC_[A-Z0-9_]+)["']/g)) found.add(m[1]);
  }
  return found;
}

function composeServiceEnv(composeText, service) {
  const lines = composeText.split("\n");
  const start = lines.findIndex((l) => l === `  ${service}:`);
  assert.ok(start >= 0, `service ${service} not found in compose.prod.yaml`);
  const names = new Map();
  let inEnv = false;
  for (const l of lines.slice(start + 1)) {
    if (/^  \S/.test(l)) break; // next service
    if (/^    environment:\s*$/.test(l)) { inEnv = true; continue; }
    if (inEnv && /^    \S/.test(l)) inEnv = false;
    const m = inEnv && l.match(/^      ([A-Z][A-Z0-9_]*):\s*(.*)$/);
    if (m) names.set(m[1], m[2].trim());
  }
  return names;
}

function dockerBuildStageArgs(text) {
  const cut = text.search(/^FROM .* AS runner/m);
  assert.ok(cut > 0, "runner stage not found in Dockerfile.ui");
  const stage = text.slice(0, cut);
  const args = new Map([...stage.matchAll(/^ARG ([A-Z0-9_]+)(?:=(.*))?$/gm)].map((m) => [m[1], (m[2] ?? "").trim()]));
  const envs = new Set([...stage.matchAll(/^ENV ([A-Z0-9_]+)=/gm)].map((m) => m[1]));
  return { args, envs };
}

function deployUiBuildArgs(workflow) {
  const m = workflow.match(/file: ENV\/Dockerfile\.ui[\s\S]*?\n([ \t]*)build-args: \|\n/);
  assert.ok(m, "ui build-args block not found in deploy.yml");
  const keyIndent = m[1].length;
  const rest = workflow.slice(m.index + m[0].length).split("\n");
  const out = new Map();
  for (const l of rest) {
    if (l.trim() === "") continue;
    if (l.length - l.trimStart().length <= keyIndent) break; // block ends at the next sibling key (e.g. secrets:)
    const x = l.trim().match(/^([A-Z0-9_]+)=(.*)$/);
    if (x) out.set(x[1], x[2]);
  }
  return out;
}

// Flags must ship OFF. Booleans: ${NAME:-0} or ${NAME:-false}; the secret probe key: ${NAME:-} only.
const OFF_COMPOSE = (name) =>
  name === "HEALTH_PROBE_KEY" ? new RegExp(`^\\$\\{${name}:-\\}$`) : new RegExp(`^\\$\\{${name}:-(0|false)\\}$`);
const isFlagArg = (n) => /^NEXT_PUBLIC_(UX_|AUTH_COOKIE_MODE$)/.test(n);

const compose = read("ENV/compose.prod.yaml");
const dockerfile = read("ENV/Dockerfile.ui");
const deploy = read(".github/workflows/deploy.yml");
const env = read("packages/api/src/config/env.ts");
const uiDir = join(ROOT, "packages/ui");

const staticNames = scanStatic(uiDir);
const runtimeUi = [...scanRuntimeUi(join(uiDir, "lib"))].filter((n) => !staticNames.has(n));
const { args, envs } = dockerBuildStageArgs(dockerfile);
const deployArgs = deployUiBuildArgs(deploy);
const uiEnv = composeServiceEnv(compose, "ui");
const apiEnv = composeServiceEnv(compose, "api");

test("the code scan finds the known flags (guard against an empty scan)", () => {
  assert.ok(staticNames.has("NEXT_PUBLIC_API_URL"), "NEXT_PUBLIC_API_URL literal read not found");
  assert.ok(staticNames.has("NEXT_PUBLIC_AUTH_COOKIE_MODE") && staticNames.has("NEXT_PUBLIC_UX_PILOT"));
  assert.ok(runtimeUi.length >= 9, `expected the nine request-time UX flags, found ${runtimeUi.length}`);
});

for (const name of [...staticNames].sort()) {
  if (name in STATIC_EXCLUDED) {
    test(`${name}: documented exclusion is still accurate`, () => {
      assert.ok(STATIC_EXCLUDED[name].length > 20, "exclusion needs a reason");
      assert.ok(!args.has(name) && !deployArgs.has(name), `${name} is now wired; remove it from STATIC_EXCLUDED`);
    });
    continue;
  }
  test(`${name} (inlined at build): Dockerfile.ui ARG+ENV and deploy.yml build-arg`, () => {
    assert.ok(args.has(name), `${name} is read as process.env.${name} (inlined at build) but ENV/Dockerfile.ui has no ARG in the build stage`);
    assert.ok(envs.has(name), `${name} has no ENV in the Dockerfile.ui build stage; the ARG alone is not visible to next build`);
    assert.ok(deployArgs.has(name), `${name} is missing from the ui build-args in .github/workflows/deploy.yml`);
    if (isFlagArg(name)) {
      assert.match(args.get(name), /^(0|false)$/, `${name} Dockerfile.ui ARG default must be 0 or false`);
      assert.match(deployArgs.get(name), /^(\$\{\{ vars\.[A-Z0-9_]+ \|\| '(0|false)' \}\}|0|false)$/, `${name} deploy.yml build-arg must be OFF (fallback '0'/'false' or a literal 0/false)`);
    }
  });
}
for (const name of Object.keys(STATIC_EXCLUDED)) {
  test(`${name}: excluded name is still read in code`, () => {
    assert.ok(staticNames.has(name), `${name} is no longer read; remove it from STATIC_EXCLUDED`);
  });
}

for (const name of runtimeUi.sort()) {
  test(`${name} (read per request): compose.prod.yaml ui.environment`, () => {
    assert.ok(uiEnv.has(name), `${name} is read at request time in the UI server but ENV/compose.prod.yaml ui.environment does not pass it (a build ARG does not reach the runner layer)`);
    assert.match(uiEnv.get(name), OFF_COMPOSE(name), `${name} must default OFF: \${${name}:-0}`);
  });
}

for (const name of API_FLAGS) {
  test(`${name} (API): compose.prod.yaml api.environment`, () => {
    assert.ok(apiEnv.has(name), `${name} is missing from compose.prod.yaml api.environment`);
    assert.match(apiEnv.get(name), OFF_COMPOSE(name), `${name} must default OFF: \${${name}:-false} (HEALTH_PROBE_KEY: \${HEALTH_PROBE_KEY:-})`);
    const src = walk(join(ROOT, "packages/api/src")).some((f) => readFileSync(f, "utf8").includes(name));
    assert.ok(src, `${name} is no longer referenced in packages/api/src; remove it from API_FLAGS`);
  });
}

const workerEnv = composeServiceEnv(compose, "worker");
for (const name of WORKER_FLAGS) {
  test(`${name} (worker): same OFF default as the api`, () => {
    assert.ok(API_FLAGS.includes(name), `${name} must also be in API_FLAGS`);
    const value = workerEnv.get(name);
    assert.ok(value, `${name} is missing from compose.prod.yaml worker.environment`);
    assert.match(value, OFF_COMPOSE(name));
    assert.equal(value, apiEnv.get(name));
  });
}

for (const name of UI_SHARED_FLAGS) {
  test(`${name} (ui): same OFF default as the api`, () => {
    assert.match(uiEnv.get(name) ?? "", OFF_COMPOSE(name));
    assert.equal(uiEnv.get(name), apiEnv.get(name));
  });
}

for (const [service, names] of Object.entries(COMPANIONS)) {
  const env = composeServiceEnv(compose, service);
  for (const name of names) {
    test(`${name} (${service}): passed through, empty by default`, () => {
      assert.equal(env.get(name), `\${${name}:-}`);
    });
  }
}

test("the goal review directory is mounted read-only into the api alone, and is no directory by default", () => {
  const mount = "      - ${GOAL_REVIEW_DIR:-/dev/null}:/run/braavolabs/goal-verification:ro";
  assert.deepEqual(compose.split("\n").filter(l => l.includes("/run/braavolabs/goal-verification")), [mount]);
  const api = compose.split("\n  api:\n")[1].split("\n  ui:\n")[0];
  assert.ok(api.includes(`\n    volumes:\n${mount}\n`));
  assert.ok(read("packages/api/src/modules/jobs/goal-verification.ts").includes("`/run/braavolabs/goal-verification/${key}.json`"));
});

test("the stage evidence directory is mounted read-only where steps run (api and worker), and is no directory by default", () => {
  const mount = "      - ${MILESTONE_EVIDENCE_DIR:-/dev/null}:/run/braavolabs/milestone-verification:ro";
  assert.deepEqual(compose.split("\n").filter(l => l.includes(":/run/braavolabs/milestone-verification")), [mount, mount]);
  const service = (from, to) => compose.split(`\n  ${from}:\n`)[1].split(to)[0];
  for (const block of [service("api", "\n  ui:\n"), service("worker", "\n  otel-collector:\n")]) {
    assert.ok(block.split("\n").includes(mount));
    assert.match(block, /\n    volumes:\n/);
  }
  assert.ok(read("packages/api/src/modules/pipeline/milestone-evidence.ts").includes('MILESTONE_DIR = "/run/braavolabs/milestone-verification"'));
});

// Account deletion: what the api needs to note an erasure outside the database and to revoke Sign in with Apple.
// Settings, not flags: passed through empty, so an unset host .env changes nothing.
const ACCOUNT_DELETION = ["ERASURE_LEDGER_PATH", "APPLE_SIWA_TEAM_ID", "APPLE_SIWA_KEY_ID", "APPLE_SIWA_PRIVATE_KEY"];
for (const name of ACCOUNT_DELETION) {
  test(`${name}: passed to the api alone, empty by default, and read by its configuration`, () => {
    assert.equal(apiEnv.get(name), `\${${name}:-}`);
    assert.ok(!workerEnv.has(name) && !uiEnv.has(name), `${name} is only read where an account is deleted, in the api`);
    assert.match(read("packages/api/src/config/env.ts"), new RegExp(`^  ${name}: z\\.string\\(\\)\\.optional\\(\\)`, "m"), `${name} must stay optional`);
  });
}

test("the erasure ledger has a volume of its own, writable by the api's user and mounted nowhere else", () => {
  const dir = "/var/lib/braavolabs/erasure-ledger";
  const mount = `      - erasure_ledger:${dir}`;
  assert.deepEqual(compose.split("\n").filter((l) => /^\s+- erasure_ledger\b/.test(l)), [mount], "only the api mounts it, not the database or its backup");
  assert.ok(compose.split("\n  api:\n")[1].split("\n  ui:\n")[0].split("\n").includes(mount));
  assert.match(compose.split("\nvolumes:\n").at(-1), /^  erasure_ledger:$/m, "a named volume outlives the container");
  // An empty named volume takes owner and mode of the folder in the image; without it the folder would belong to root.
  const runner = read("ENV/Dockerfile.api").split(/^FROM base AS runner$/m)[1].split(/^USER aicos$/m);
  assert.equal(runner.length, 2, "the api runs as aicos");
  assert.ok(runner[0].includes(`install -d -o aicos -m 0700 ${dir}\n`), "the image makes the folder for that user before it drops root");
});

// Notifications of Apple: what the api checks before it reads them. "off" and not "false": an image from before this line
// refuses to start with any other word, and a rollback runs the old image with the new compose file.
const APPLE_NOTIFY = { APPLE_NOTIFY_SOURCE_IP_MODE: "off", APPLE_NOTIFY_MAX_AGE_HOURS: "168", APPLE_APP_APPLE_ID: "" };
for (const [name, value] of Object.entries(APPLE_NOTIFY)) {
  test(`${name}: passed to the api alone, with the default of its configuration`, () => {
    assert.equal(apiEnv.get(name), `\${${name}:-${value}}`);
    assert.ok(!workerEnv.has(name) && !uiEnv.has(name), `${name} is only read where Apple calls, in the api`);
    const read = env.match(new RegExp(`^  ${name}: ([^\\n]*(?:\\n    [^\\n]*)*)`, "m"))?.[1] ?? "";
    assert.match(read, value === "" ? /^z\n    \.string\(\)\n    \.optional\(\)/ : new RegExp(`\\.default\\("?${value}"?\\),`), `${name}: another default in config/env.ts`);
    // The mode stands there as a comment: `off` in the host file stops the look before a deploy (test below).
    assert.match(example, new RegExp(name === "APPLE_NOTIFY_SOURCE_IP_MODE" ? `^# ${name}=$` : `^${name}=${value}$`, "m"), `${name}: another default in .env.example`);
  });
}

// .env.example is where an operator looks a name up. A line that only explains ("# X=true -> ...") is no entry.
const example = read(".env.example");
const inExample = new Set([...example.matchAll(/^(?:# )?([A-Z][A-Z0-9_]+)=(?:\S*|".*")$/gm)].map((m) => m[1]));
const taken = new Set([...compose.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n").matchAll(/(?<!\$)\$\{([A-Z0-9_]+)/g)].map((m) => m[1]));

test(".env.example names everything the compose file takes, and every switch in it is off", () => {
  assert.ok(taken.size > 200, "the scan of the compose file found too little");
  assert.deepEqual([...taken].filter((n) => !inExample.has(n)).sort(), Object.keys(EXAMPLE_LEAVES_OUT).sort(), "a name compose takes stands in .env.example, or in EXAMPLE_LEAVES_OUT with a reason");
  const wrong = [...new Set([...API_FLAGS, ...runtimeUi])].filter((n) => !new RegExp(`^${n}=${n === "HEALTH_PROBE_KEY" ? "" : "(false|0)"}$`, "m").test(example));
  assert.deepEqual(wrong, [], "a switch stands there once, as NAME=false (the web switches: 0)");
  const lines = [...example.matchAll(/^([A-Z][A-Z0-9_]+)=/gm)].map((m) => m[1]);
  assert.deepEqual(lines.filter((n, i) => lines.indexOf(n) !== i), [], "no name twice: the last line would win");
});

test("a host file copied from .env.example does not stop the look before a deploy", () => {
  const list = (name) => read(`scripts/deploy-look/${name}.txt`).split("\n").filter((l) => /^[A-Z]/.test(l));
  const [names, noZero] = [list("switches"), list("no-zero")];
  assert.ok(names.length > 0 && noZero.length > 0, "the lists of the look were not read");
  const stops = names.filter((n) => [...example.matchAll(new RegExp(`^${n}=(.*)$`, "gm"))].some(([, v]) => !(v === "" || v === "false" || (v === "0" && !noZero.includes(n)))));
  assert.deepEqual(stops, [], "the look knows only empty, false and 0 as off");
});

test("a name of .env.example reaches a container, or it is said why not", () => {
  const keys = new Set([...compose.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map((m) => m[1])); // set there by compose itself
  const silent = [...inExample].filter((n) => !taken.has(n) && !keys.has(n));
  assert.deepEqual(silent.filter((n) => !NOT_PASSED.includes(n)).sort(), Object.keys(NOT_FORWARDED).sort(), "pass it in ENV/compose.prod.yaml, or give the reason in NOT_FORWARDED");
});

test("names that must not reach the containers through compose stay out", () => {
  for (const name of NOT_PASSED) {
    assert.ok(!apiEnv.has(name) && !workerEnv.has(name), `${name} is passed by compose.prod.yaml`);
  }
});

// BRA-012 checks the filtered API inventory offline. Keep these cases in the existing flag contract suite.
const cli = fileURLToPath(new URL("./approval-flag-evidence.mjs", import.meta.url));
const names = ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE"];
const flags = bits => Object.fromEntries(names.map((name, i) => [name, bits[i] === "1"]));
const rows = bits => Object.entries(flags(bits)).map(([name, on]) => name + "=" + on);

function checkReport(input, exit, expected, args = []) {
  const run = spawnSync(process.execPath, [cli, ...args], { input, encoding: "utf8", timeout: 5000 });
  assert.equal(run.status, exit);
  assert.equal(run.stderr, "");
  assert.deepEqual(JSON.parse(run.stdout), { scope: "api-container", ...expected });
}

for (const bits of ["000", "001", "010", "011", "100", "101", "110", "111"]) {
  test("BRA-165 snapshot " + bits, () => {
    const consistent = ["000", "100", "110", "111"].includes(bits);
    const [dual, exact, step] = rows(bits);
    // env-inventory emits the API rows in a different order from the rollout.
    assert.deepEqual(approvalSnapshot([exact, step, dual].join("\n")), {
      status: consistent ? "consistent" : "out-of-order", flags: flags(bits),
    });
  });
}

test("the current env-inventory allowlists fit the offline reader", () => {
  const probe = read(".github/workflows/ops-readonly-probe.yml");
  const lists = [...probe.matchAll(/n = split\("([A-Z0-9_ ]+)", order, " "\)/g)].map(m => m[1].split(" "));
  const host = lists.find(list => list.includes("APPLE_ASN_ACCEPTED_ENVIRONMENTS"));
  const api = lists.find(list => list.includes("JOB_STATE_DUAL_WRITE"));
  assert.ok(host && api && names.every(name => api.includes(name)));
  const lines = [
    ...host.map(name => "host_env:" + name + "=yok"), "proxy=yok",
    ...api.map(name => name + (names.includes(name) ? "=false" : "=unset")),
    "apple_bundle_id_matches_expected=unavailable",
  ];
  assert.deepEqual(approvalSnapshot(lines.join("\n")), { status: "consistent", flags: flags("000") });
});

test("a filtered inventory with CRLF reports only the three API flags", () => {
  checkReport([
    "host_env:EXACT_ACTION_APPROVAL=var", "proxy=nginx", ...rows("100"),
    "AUTH_COOKIE_MODE=other", "SENTRY_DSN=set", "apple_bundle_id_matches_expected=unavailable", "",
  ].join("\r\n"), 0, { status: "consistent", flags: flags("100") });
});

const invalid = (input, args) => checkReport(input, 2, { status: "indeterminate" }, args);

test("every flag needs one exact boolean even when the host reports its presence", () => {
  for (const [i, name] of names.entries()) {
    const rest = rows("000").filter((_, n) => n !== i);
    assert.equal(approvalSnapshot(rest.join("\n")), null);
    for (const state of ["unset", "other", "false ", "1", "TRUE"]) {
      assert.equal(approvalSnapshot([...rest, name + "=" + state].join("\n")), null);
    }
    assert.equal(approvalSnapshot([...rows("000"), name + "=false"].join("\n")), null);
    assert.equal(approvalSnapshot([...rows("000"), name + "=true"].join("\n")), null);
  }
  invalid("host_env:EXACT_ACTION_APPROVAL=var\nJOB_STATE_DUAL_WRITE=true\nSTEP_APPROVAL_GATE=false");
});

test("no successful snapshot or input echo on ambiguous, malformed or oversized input", () => {
  const block = rows("110").join("\n");
  checkReport(rows("010").join("\n"), 1, { status: "out-of-order", flags: flags("010") });
  invalid("");
  for (const extra of [
    "env: no data", "api container: ambiguous", "api container: not found", block,
    " EXACT_ACTION_APPROVAL=false", "STEP_APPROVAL_GATE=false\r", "job_state_dual_write=false",
    "UNRECOGNIZED=true", "SENTRY_DSN=true", "AUTH_COOKIE_MODE=set", "AUTH_COOKIE_MODE=true=bad",
    "AUTH_COOKIE_MODE=synthetic-private", "synthetic-private", "X".repeat(65536),
  ]) invalid(block + "\n" + extra);
  invalid(block.replace("=true", "=synthetic-private"));
  invalid(block, ["synthetic-private"]);
});
