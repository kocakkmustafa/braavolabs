// YENI-10: a feature flag that is only declared in code never reaches production unless the
// deploy wiring carries it. Two different paths exist and each needs its own wiring:
//  - STATIC: `process.env.NEXT_PUBLIC_X` written literally is inlined into the bundle at
//    `next build`, so it needs a Dockerfile.ui ARG/ENV in the build stage AND a deploy.yml build-arg.
//  - RUNTIME: flags read per request (lib/**/flag.ts, whole `process.env` passed) and the API's
//    flags need an `environment:` entry on the right compose.prod.yaml service; a build ARG does
//    not reach the `runner` layer.
// The static and UI-runtime sets are derived by scanning the source, so a new flag that is not
// wired breaks this test. The API list is explicit (the six flags of this change).
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = process.env.FLAG_WIRING_ROOT ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");

// Names that are read in code but deliberately NOT wired. Each needs a reason; an entry that
// stops being read (or becomes wired) fails the test so the list cannot rot.
const STATIC_EXCLUDED = {
  NEXT_PUBLIC_PLAUSIBLE_DOMAIN: "analytics domain is intentionally unset in production builds (tag omitted); wire it before enabling analytics",
  NEXT_PUBLIC_SENTRY_TRACES_SAMPLE_RATE: "code default 0.05 is the intended production value; no override is deployed",
};
const API_FLAGS = [
  "EXACT_ACTION_APPROVAL",
  "STEP_APPROVAL_GATE",
  "AUTH_COOKIE_MODE",
  "JOB_STATE_DUAL_WRITE",
  "RLS_BIND_SYSTEM_SCOPE",
  "HEALTH_PROBE_KEY",
];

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
