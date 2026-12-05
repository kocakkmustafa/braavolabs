// BRA-248 (d): tests for scripts/image-layer-scan.py (the release gate that scans every layer of the built
// image) and for how .github/workflows/deploy.yml wires it in. Hermetic: synthetic docker-archive images
// are built with `tar` in temp directories; no Docker, no network, no secret. Key-like test values are
// assembled at run time from pieces (this repository's secret scan must not see them in the source).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCAN = join(ROOT, "scripts/image-layer-scan.py");
const ALLOW = join(ROOT, "scripts/image-scan-allow.json");
const workflow = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");

const join2 = (...p) => p.join("");
const LIVE_KEY = join2("sk_", "live_", "A1b2C3d4E5f6G7h8I9j0K1l2");
const AWS_ID = join2("AK", "IA", "ABCDEFGHIJKLMNOP");
const DB_REAL = join2("postgresql", "://app:", "n0tTheRealPw9", "@db.internal/x");
const DB_PLACEHOLDER = join2("postgresql", "://user:", "password", "@localhost/x");

/** layers: array of { "path": "content" } objects; the first is the bottom layer. opts.env = image config ENV list.
 *  Returns the archive path. */
function image(layers, opts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-layerscan-"));
  const names = [];
  layers.forEach((files, i) => {
    const src = join(dir, `src${i}`);
    mkdirSync(src);
    for (const [path, content] of Object.entries(files)) {
      const full = join(src, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    }
    const stage = join(dir, "arc");
    mkdirSync(join(stage, `l${i}`), { recursive: true });
    const r = spawnSync("tar", ["-cf", join(stage, `l${i}`, "layer.tar"), "-C", src, "."], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    names.push(`l${i}/layer.tar`);
  });
  const stage = join(dir, "arc");
  writeFileSync(join(stage, "c.json"), JSON.stringify({ config: { Env: opts.env ?? ["PATH=/usr/bin", "NODE_ENV=production"] }, history: [{ created_by: "RUN build" }] }));
  writeFileSync(join(stage, "manifest.json"), JSON.stringify([{ Config: "c.json", RepoTags: ["x:y"], Layers: names }]));
  const tar = join(dir, "image.tar");
  const r = spawnSync("tar", ["-cf", tar, "-C", stage, "."], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return { dir, tar };
}
function scan(layers, allow, opts) {
  const img = image(layers, opts);
  try {
    const args = [SCAN, img.tar];
    if (allow) { writeFileSync(join(img.dir, "allow.json"), JSON.stringify({ allow })); args.push("--allow", join(img.dir, "allow.json")); }
    const r = spawnSync("python3", ["-I", ...args], { encoding: "utf8" });
    return { status: r.status, out: r.stdout + r.stderr };
  } finally { rmSync(img.dir, { recursive: true, force: true }); }
}

test("a clean image passes (exit 0) and prints only the summary", () => {
  const r = scan([{ "app/server.js": "console.log('hello');\n", "app/package.json": "{\"name\":\"x\"}\n" }]);
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /^scanned layers=1 entries=\d+ findings_blocking=0 findings_allowed=0 skipped_large_files=0 archives_not_opened=0 binary_files_not_read=\d+$/m);
});

test("secret-looking FILE names stop the release: .env, .mcp.json, .codex/, .claude/, .git/, pem, key, ssh keys, .npmrc, credentials, service account", () => {
  const files = {
    "app/.env": "A=1\n", "app/.mcp.json": "{}\n", "app/.codex/config.toml": "x=1\n", "app/.claude/settings.json": "{}\n",
    "app/.git/HEAD": "ref\n", "app/cert.pem": "x\n", "app/server.key": "x\n", "app/.ssh/id_ed25519": "x\n",
    "app/.npmrc": "x\n", "app/credentials.json": "{}\n", "app/service-account-prod.json": "{}\n",
  };
  const r = scan([files]);
  assert.equal(r.status, 1, r.out);
  for (const rule of ["env-file", "mcp-json", "codex-dir", "claude-dir", "git-dir", "pem-file", "key-file", "ssh-private-key-name", "npmrc", "credentials-name", "service-account-json"]) {
    assert.match(r.out, new RegExp(`^finding ${rule} app `, "m"), "missing rule " + rule + "\n" + r.out);
  }
});

test("a deleted secret file still stops the release: the whiteout marker in a later layer and the file in an earlier one", () => {
  const r = scan([{ "app/.env": "A=1\n" }, { "app/.wh..env": "" }]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /finding whiteout-of-above app app\/\.wh\.\.env/);
  assert.match(r.out, /finding env-file app app\/\.env/);
});

test("key patterns inside a JS bundle stop the release; the matched text is NEVER printed", () => {
  const bundle = `var a="x";\nvar k="${LIVE_KEY}";\nvar id="${AWS_ID}";\n`;
  const r = scan([{ "app/.next/static/chunks/main.js": bundle }]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^finding stripe-secret-key app app\/\.next\/static\/chunks\/main\.js:2 x1$/m);
  assert.match(r.out, /^finding aws-access-key-id app app\/\.next\/static\/chunks\/main\.js:3 x1$/m);
  for (const secret of [LIVE_KEY, AWS_ID, LIVE_KEY.slice(0, 12), AWS_ID.slice(4)]) assert.ok(!r.out.includes(secret), "matched text leaked into the output");
});

test("a database URL with a real-looking password is a finding; a placeholder password is not", () => {
  const bad = scan([{ "app/dist/config.js": `const u="${DB_REAL}";\n` }]);
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /finding db-url-with-password app app\/dist\/config\.js:1 x1/);
  assert.ok(!bad.out.includes("n0tTheRealPw9"), "password leaked");
  const ok = scan([{ "app/dist/config.js": `const u="${DB_PLACEHOLDER}";\n` }]);
  assert.equal(ok.status, 0, ok.out);
});

test("the reviewed allow-list covers exactly the (rule, path) pair it names; anything else still stops", () => {
  const dep = "app/node_modules/.pnpm/bottleneck@2.19.5/node_modules/bottleneck/.env";
  const files = { [dep]: "REDIS_HOST=127.0.0.1\n" };
  assert.equal(scan([files]).status, 1, "not allowed without the entry");
  const allow = [{ rule: "env-file", path_regex: "^app/node_modules/\\.pnpm/bottleneck@2\\.19\\.5/node_modules/bottleneck/\\.env$" }];
  const ok = scan([files], allow);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /findings_blocking=0 findings_allowed=1/);
  // the same rule on another path is NOT covered
  assert.equal(scan([{ "app/.env": "A=1\n", [dep]: "R=1\n" }], allow).status, 1);
  // a different rule on the allowed path is NOT covered (content rule in the allowed file)
  assert.equal(scan([{ [dep]: `K="${LIVE_KEY}"\n` }], allow).status, 1);
});

const SENTRY_TOKEN = join2("sn", "tys_", "aB3".repeat(16));

test("root-level names keep their dot (.env, .npmrc at the layer root), keystore names (.p8), a Sentry token in a bundle", () => {
  const r = scan([{ ".env": "A=1\n", ".npmrc": "x\n", "app/AuthKey_ABC123.p8": "x\n", "app/.next/static/a.js": `var t="${SENTRY_TOKEN}";\n` }]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^finding env-file app \.env:0 x1$/m);
  assert.match(r.out, /^finding npmrc app \.npmrc:0 x1$/m);
  assert.match(r.out, /^finding keystore-file app app\/AuthKey_ABC123\.p8:0 x1$/m);
  assert.match(r.out, /^finding sentry-auth-token app app\/\.next\/static\/a\.js:1 x1$/m);
  assert.ok(!r.out.includes(SENTRY_TOKEN.slice(6, 30)), "matched text leaked into the output");
});

test("the image config is scanned: a secret-looking ENV NAME stops the release (NEXT_PUBLIC_* does not), the value is never printed", () => {
  const value = join2("not-printed-", "value-9f8e7d6c");
  const bad = scan([{ "app/a.js": "1\n" }], undefined, { env: ["PATH=/usr/bin", `STRIPE_SECRET_KEY=${value}`] });
  assert.equal(bad.status, 1, bad.out);
  assert.match(bad.out, /^finding image-env-secret-name app config\/Env\/STRIPE_SECRET_KEY:0 x1$/m);
  assert.ok(!bad.out.includes(value), "ENV value leaked into the output");
  const ok = scan([{ "app/a.js": "1\n" }], undefined, { env: ["PATH=/usr/bin", `NEXT_PUBLIC_SENTRY_DSN=${value}`] });
  assert.equal(ok.status, 0, ok.out);
});

test("printed paths cannot inject workflow commands or extra lines (anything outside a plain set becomes ?)", () => {
  const r = scan([{ "app/::error::x/.env": "A=1\n", "app/line\nfinding fake x/.env": "A=1\n" }]);
  assert.equal(r.status, 1, r.out);
  assert.ok(!r.out.includes("::"), "workflow-command marker survived\n" + r.out);
  for (const line of r.out.split("\n").filter(Boolean)) assert.match(line, /^(finding \S+ (app|3p) \S+:\d+ x\d+|scanned layers=.*)$/, "unexpected line: " + line);
});

test("usage errors stop (exit 2): --allow as the last argument, no archive", () => {
  const dir = mkdtempSync(join(tmpdir(), "braavo-layerscan-"));
  try {
    writeFileSync(join(dir, "x.tar"), "x");
    assert.equal(spawnSync("python3", ["-I", SCAN, join(dir, "x.tar"), "--allow"], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync("python3", ["-I", SCAN], { encoding: "utf8" }).status, 2);
    assert.equal(spawnSync("python3", ["-I", SCAN, "--allow", ALLOW], { encoding: "utf8" }).status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a corrupt or unreadable archive stops the release too (exit 2, error type only)", () => {
  const dir = mkdtempSync(join(tmpdir(), "braavo-layerscan-"));
  try {
    writeFileSync(join(dir, "bad.tar"), "this is not a tar archive\n");
    const r = spawnSync("python3", ["-I", SCAN, join(dir, "bad.tar")], { encoding: "utf8" });
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stdout, /^scan-error \w+$/m);
    const missing = spawnSync("python3", ["-I", SCAN, join(dir, "nope.tar")], { encoding: "utf8" });
    assert.equal(missing.status, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the committed allow-list is valid JSON, every entry names a rule and an anchored path regex", () => {
  const allow = JSON.parse(readFileSync(ALLOW, "utf8")).allow;
  assert.ok(Array.isArray(allow) && allow.length > 0);
  for (const e of allow) {
    assert.match(e.rule, /^[a-z0-9-]+$/);
    assert.ok(e.path_regex.startsWith("^") && e.path_regex.endsWith("$"), "anchored: " + e.path_regex);
    assert.ok(typeof e.reason === "string" && e.reason.length > 10, "reason: " + e.rule);
    new RegExp(e.path_regex);
  }
});

// ---- how deploy.yml uses it ----------------------------------------------------------------------
function jobs() {
  const body = workflow.slice(workflow.indexOf("jobs:\n"));
  return Object.fromEntries([...body.matchAll(/^  ([\w-]+):\n([\s\S]*?)(?=^  [\w-]+:\n|$(?![\s\S]))/gm)].map((m) => [m[1], m[2]]));
}

test("deploy.yml: a scan job builds both images WITHOUT pushing, scans every layer, and the push job needs it", () => {
  const j = jobs();
  const scanJob = j["scan-images"];
  assert.ok(scanJob, "scan-images job exists");
  assert.match(scanJob, /needs: require-green-ci/);
  assert.doesNotMatch(scanJob, /packages: write/, "the scan job cannot write images");
  assert.doesNotMatch(scanJob, /push: true/, "the scan builds never push");
  assert.equal((scanJob.match(/push: false/g) ?? []).length, 2, "two scan builds (api, ui)");
  assert.equal((scanJob.match(/load: true/g) ?? []).length, 2);
  assert.match(scanJob, /python3 scripts\/image-layer-scan\.py .* --allow scripts\/image-scan-allow\.json/);
  assert.doesNotMatch(scanJob, /continue-on-error|\|\| true/, "a finding must fail the job");
  const scanStep = scanJob.slice(scanJob.indexOf("- name: Scan every layer"));
  assert.doesNotMatch(scanStep.split("run:")[0], /\n\s+if:/, "the scan step cannot be skipped by a condition");
  assert.match(scanStep, /set -euo pipefail/, "the scan step stops on the first error");
  assert.match(scanJob, /docker save -o/);
  assert.match(j["build-images"], /needs: \[require-green-ci, scan-images\]/);
  assert.match(j.deploy, /needs: build-images/);
});

test("deploy.yml: the scanned build and the pushed build use identical inputs (context, file, build args, secrets)", () => {
  const j = jobs();
  const grab = (block, header, nextHeader) => {
    const s = block.indexOf(header); const e = block.indexOf(nextHeader, s + header.length);
    return block.slice(s, e === -1 ? undefined : e);
  };
  const inputs = (step) => ({
    file: step.match(/file: (\S+)/)?.[1], context: step.match(/context: (\S+)/)?.[1],
    args: step.match(/build-args: \|\n((?:\s{12,}\S.*\n)+)/)?.[1]?.trim().split("\n").map((l) => l.trim()).join("|") ?? "",
    secrets: step.match(/secrets: \|\n((?:\s{12,}\S.*\n)+)/)?.[1]?.trim() ?? "",
  });
  const scanApi = inputs(grab(j["scan-images"], "Build api image for the layer scan", "- name:"));
  const scanUi = inputs(grab(j["scan-images"], "Build ui image for the layer scan", "- name:"));
  const pushApi = inputs(grab(j["build-images"], "Build and push api image", "- name:"));
  const pushUi = inputs(grab(j["build-images"], "Build and push ui image", "- name:"));
  for (const [name, v] of Object.entries({ scanApi, scanUi, pushApi, pushUi })) {
    assert.ok(v.file && v.context, name + ": file and context must be defined (an undefined == undefined match proves nothing)");
    assert.ok(v.args.length > 0, name + ": build args must be found");
  }
  assert.deepEqual(scanApi, pushApi, "api inputs differ between the scanned and the pushed build");
  assert.deepEqual(scanUi, pushUi, "ui inputs differ between the scanned and the pushed build");
  assert.match(pushUi.secrets, /sentry_auth_token/);
  assert.ok(pushApi.args.includes("RELEASE_COMMIT"));
});
