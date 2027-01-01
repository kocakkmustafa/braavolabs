import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { gzipSync } from "node:zlib";
import { once } from "node:events";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, lstatSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/deploy-platform.sh");
const RELEASE = "1".repeat(40);
const PREVIOUS_RELEASE = "0".repeat(40);
const ROLLBACK_RELEASE = "2".repeat(40);
const AUTHORITATIVE_PREVIOUS_RELEASE = "fd2b3c3ad7795f20a1cf93d3506c72cbf3a5424b";
const REAL_MIGRATION_CANDIDATE = "1a8e966c8739d05a917d90941c19ce18398f714e";
const API = "ghcr.io/kocakkmustafa/braavolabs/api@sha256:" + "a".repeat(64);
const UI = "ghcr.io/kocakkmustafa/braavolabs/ui@sha256:" + "b".repeat(64);
const SIDECAR = "ghcr.io/example/sidecar:1@sha256:" + "e".repeat(64);
const PREVIOUS_API = "ghcr.io/kocakkmustafa/braavolabs/api@sha256:" + "c".repeat(64);
const PREVIOUS_UI = "ghcr.io/kocakkmustafa/braavolabs/ui@sha256:" + "d".repeat(64);
const KEY_A = "AAAAC3NzaC1lZDI1NTE5AAAAIEtleUFTeXN0aGV0aWNLZXlB"; // gitleaks:allow — synthetic public key fixture
const KEY_B = "AAAAC3NzaC1lZDI1NTE5AAAAIEtleUJTeXN0aGV0aWNLZXlC"; // gitleaks:allow — synthetic public key fixture
const FINGERPRINT_A = "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const FINGERPRINT_B = "SHA256:BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const REVIEWED_ENUM_MIGRATION =
  "packages/db/prisma/migrations/20260820000000_subscription_plan_enum_values/migration.sql";
const REVIEWED_PROJECTION_MIGRATION =
  "packages/db/prisma/migrations/20260821_subscription_only_plans/migration.sql";
const REVIEWED_IAP_DELIVERY_MIGRATION =
  "packages/db/prisma/migrations/20260825233000_iap_delivery_dlq/migration.sql";
const REVIEWED_GOOGLE_ALIAS_MIGRATION =
  "packages/db/prisma/migrations/20260828_google_purchase_alias_ownership/migration.sql";
const REVIEWED_SUBSCRIPTION_DIFF =
  `A\t${REVIEWED_ENUM_MIGRATION}\n` +
  `A\t${REVIEWED_PROJECTION_MIGRATION}\n` +
  `A\t${REVIEWED_IAP_DELIVERY_MIGRATION}\n` +
  `A\t${REVIEWED_GOOGLE_ALIAS_MIGRATION}\n`;

function executable(path, body) {
  writeFileSync(path, `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
}
function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
function writeKnownHosts(h, lines, mode = 0o600) {
  writeFileSync(h.knownHosts, lines.join("\n") + "\n", { mode });
  chmodSync(h.knownHosts, mode);
}
function writeStatFixture(h, body) {
  executable(join(h.bin, "stat"), body);
}
function buildIncoming(h, migrationSql = "ALTER TABLE subscription ADD COLUMN settlement_version INTEGER;\n",
  { release = RELEASE, previous = PREVIOUS_RELEASE, api = API, ui = UI } = {}) {
  const incoming = join(h.appRoot, "incoming", `${release}.${process.pid}`);
  mkdirSync(join(incoming, "ENV"), { recursive: true });
  cpSync(join(ROOT, "packages/db/prisma/migrations"),
    join(incoming, "packages/db/prisma/migrations"), { recursive: true });
  mkdirSync(join(incoming, "packages/db/prisma/migrations/20991231000000_fixture"), { recursive: true });
  cpSync(join(ROOT, "ENV/compose.prod.yaml"), join(incoming, "ENV/compose.prod.yaml"));
  const deltaPath = "packages/db/prisma/migrations/20991231000000_fixture/migration.sql";
  writeFileSync(join(incoming, deltaPath), migrationSql);
  writeFileSync(join(incoming, "migration-delta.name-status"), `A\t${deltaPath}\n`);
  writeFileSync(join(incoming, "migration-delta.sha256"),
    `${sha256File(join(incoming, deltaPath))}  ${deltaPath}\n`);
  writeFileSync(join(incoming, "migration-delta.meta"), [
    `previousRelease=${previous}`,
    `candidateRelease=${release}`,
    `api=${api}`,
    `ui=${ui}`,
    `discoverySha256=${sha256File(join(incoming, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(incoming, "migration-delta.sha256"))}`,
    "",
  ].join("\n"));
  const files = [];
  const walk = (directory, prefix = "") => {
    for (const name of readdirSync(directory).sort()) {
      const absolute = join(directory, name);
      const relative = prefix ? `${prefix}/${name}` : name;
      try { files.push(...walk(absolute, relative)); } catch { files.push(relative); }
    }
    return [];
  };
  walk(incoming);
  const manifestFiles = [...new Set(files)].filter((path) => path !== "release-inputs.sha256").sort();
  writeFileSync(join(incoming, "release-inputs.sha256"),
    manifestFiles.map((path) => `${sha256File(join(incoming, path))}  ${path}`).join("\n") + "\n");
  h.incoming = incoming;
  return incoming;
}
function remoteEnvironment(h, overrides = {}) {
  return {
    ...process.env,
    PATH: `${h.bin}:/usr/bin:/bin`,
    DEPLOY_HERMETIC_TEST: "1",
    FAKE_CALL_LOG: h.log,
    FAKE_NODE: process.execPath,
    FAKE_STATE_ROOT: h.state,
    FAKE_GIT_SOURCE_ROOT: ROOT,
    FAKE_APP_ROOT: h.appRoot,
    PREVIOUS_RELEASE_COMMIT: PREVIOUS_RELEASE,
    RELEASE_COMMIT: RELEASE,
    API_IMAGE_REF: API,
    UI_IMAGE_REF: UI,
    PREVIOUS_API_REF: PREVIOUS_API,
    PREVIOUS_UI_REF: PREVIOUS_UI,
    FAKE_SIDECAR_IMAGE: SIDECAR,
    HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", NO_PROXY: "*", no_proxy: "*",
    ...overrides,
  };
}
// Historical deployment acceptance must stage the exact reviewed migration
// snapshot, not every migration later added to the current source checkout.
function useReviewedMigrationSnapshot(h, commit = REAL_MIGRATION_CANDIDATE, expected = 48) {
  const snapshot = join(h.root, "reviewed-source");
  const listed = spawnSync("git", ["-C", ROOT, "ls-tree", "-r", "--name-only", commit,
    "packages/db/prisma/migrations"], { encoding: "utf8" });
  assert.equal(listed.status, 0, listed.stderr);
  const paths = listed.stdout.trim().split("\n").filter((path) => path.endsWith("/migration.sql"));
  assert.equal(paths.length, expected);
  for (const path of paths) {
    const blob = spawnSync("git", ["-C", ROOT, "show", `${commit}:${path}`]);
    assert.equal(blob.status, 0, blob.stderr.toString());
    mkdirSync(dirname(join(snapshot, path)), { recursive: true });
    writeFileSync(join(snapshot, path), blob.stdout);
  }
  mkdirSync(join(snapshot, "ENV"), { recursive: true });
  cpSync(join(ROOT, "ENV/compose.prod.yaml"), join(snapshot, "ENV/compose.prod.yaml"));
  h.sourceRoot = snapshot;
}

function runDeploy(h, overrides = {}) {
  const result = spawnSync("bash", [SCRIPT], {
    cwd: h.sourceRoot ?? ROOT,
    encoding: "utf8",
    env: {
      ...remoteEnvironment(h, overrides),
      DEPLOY_HOST: "deploy.example.test",
      DEPLOY_PORT: "22",
      DEPLOY_USER: "deploy",
      SSH_IDENTITY_FILE: h.key,
      SSH_KNOWN_HOSTS_FILE: h.knownHosts,
      SSH_HOST_KEY_SHA256: FINGERPRINT_A,
      RELEASE_COMMIT: RELEASE,
      API_IMAGE_REF: API,
      UI_IMAGE_REF: UI,
      REMOTE_APP_ROOT: "/opt/braavolabs",
      FAKE_APP_ROOT: h.appRoot,
      ...overrides,
    },
  });
  return { ...result, calls: readFileSync(h.log, "utf8") };
}
function runRemote(h, overrides = {}, target = {}) {
  const { release = RELEASE, api = API, ui = UI } = target;
  const incoming = buildIncoming(h, overrides.MIGRATION_SQL, target);
  const result = spawnSync("bash", [SCRIPT, "--remote", release, api, ui, h.appRoot, incoming], {
    cwd: ROOT, encoding: "utf8", env: remoteEnvironment(h, overrides),
  });
  return {
    ...result,
    calls: readFileSync(h.log, "utf8"),
    network: readFileSync(join(h.state, "network-attempts.jsonl"), "utf8")
      .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)),
  };
}
function readCurrentRecord(h) {
  return JSON.parse(readFileSync(join(h.appRoot, "releases", RELEASE, "release.json"), "utf8"));
}
function readTransitions(h) {
  const directory = join(h.appRoot, "releases", RELEASE, "transitions");
  if (!existsSync(directory)) return [];
  return readdirSync(directory).sort().map((name) =>
    JSON.parse(readFileSync(join(directory, name), "utf8")));
}
function readCurrentTransition(h) {
  if (!existsSync(join(h.appRoot, "releases", RELEASE, "release.json"))) return null;
  const record = readCurrentRecord(h);
  return `${record.state}:${record.result}`;
}
function assertNoExternalNetwork(h) {
  const attempts = readFileSync(join(h.state, "network-attempts.jsonl"), "utf8")
    .trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(attempts.every((entry) => entry.policy === "fixture"), true, JSON.stringify(attempts));
  assert.equal(attempts.every((entry) => entry.socketOpened === false), true, JSON.stringify(attempts));
}
function seedSuccessfulJournal(h, { updatePreviousGood = true } = {}) {
  const incoming = buildIncoming(h);
  const manifestHash = sha256File(join(incoming, "release-inputs.sha256"));
  const deltaHash = sha256File(join(incoming, "migration-delta.sha256"));
  const releaseRoot = join(h.appRoot, "releases", RELEASE);
  mkdirSync(join(releaseRoot, "transitions"), { recursive: true });
  writeFileSync(join(releaseRoot, "compose.digest-override.yaml"), "services: {}\n");
  cpSync(join(h.appRoot, "releases/previous-good.json"),
    join(releaseRoot, "previous-good.before.json"));
  writeFileSync(join(releaseRoot, "release.json"), JSON.stringify({
    release: RELEASE,
    tuple: `${RELEASE}|${API}|${UI}|${manifestHash}|${deltaHash}`,
    api: API,
    ui: UI,
    previousApi: PREVIOUS_API,
    previousUi: PREVIOUS_UI,
    state: "COMMIT_RELEASE",
    result: "success",
  }) + "\n");
  writeFileSync(join(h.state, "active-compose-release"), RELEASE);
  if (updatePreviousGood) {
    writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
      release: RELEASE, previousRelease: PREVIOUS_RELEASE,
      tuple: `${RELEASE}|${API}|${UI}|${manifestHash}|${deltaHash}`,
      api: API, ui: UI, migrationDeltaSha256: deltaHash,
      result: "success",
    }) + "\n");
  }
}
function seedCommitRestartState(h, {
  state = "COMMIT_RELEASE",
  result = "pending",
  durable = "old",
} = {}) {
  const incoming = buildIncoming(h);
  const manifestHash = sha256File(join(incoming, "release-inputs.sha256"));
  const deltaHash = sha256File(join(incoming, "migration-delta.sha256"));
  const tuple = `${RELEASE}|${API}|${UI}|${manifestHash}|${deltaHash}`;
  const releaseRoot = join(h.appRoot, "releases", RELEASE);
  mkdirSync(join(releaseRoot, "transitions"), { recursive: true });
  writeFileSync(join(releaseRoot, "compose.digest-override.yaml"), "services: {}\n");
  cpSync(join(h.appRoot, "releases/previous-good.json"),
    join(releaseRoot, "previous-good.before.json"));
  writeFileSync(join(releaseRoot, "release.json"), JSON.stringify({
    release: RELEASE, tuple, api: API, ui: UI,
    previousApi: PREVIOUS_API, previousUi: PREVIOUS_UI,
    state, result,
  }) + "\n");
  const durablePath = join(h.appRoot, "releases/previous-good.json");
  if (durable === "candidate") {
    writeFileSync(durablePath, JSON.stringify({
      release: RELEASE, previousRelease: PREVIOUS_RELEASE, tuple,
      api: API, ui: UI, migrationDeltaSha256: deltaHash, result: "success",
    }) + "\n");
  } else if (durable === "missing") {
    rmSync(durablePath);
  } else if (durable === "mismatch") {
    writeFileSync(durablePath, JSON.stringify({
      release: RELEASE, previousRelease: PREVIOUS_RELEASE, tuple: "wrong-tuple",
      api: API, ui: UI, migrationDeltaSha256: deltaHash, result: "success",
    }) + "\n");
  }
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  writeFileSync(join(h.state, "active-compose-release"), RELEASE);
  return tuple;
}
function primitive(h, name, body) {
  executable(join(h.bin, name), `printf '%s\\n' "${name} $*" >> "$FAKE_CALL_LOG"\n${body}`);
}

function seedComposeIdentity(h, {
  release = PREVIOUS_RELEASE,
  state = "COMMIT_RELEASE",
  result = "success",
  api = PREVIOUS_API,
  ui = PREVIOUS_UI,
  previousApi = PREVIOUS_API,
  previousUi = PREVIOUS_UI,
} = {}) {
  const releaseRoot = join(h.appRoot, "releases", release);
  mkdirSync(join(releaseRoot, "input/ENV"), { recursive: true });
  writeFileSync(join(releaseRoot, "input/ENV/compose.prod.yaml"), "services: {}\n");
  writeFileSync(join(releaseRoot, "compose.digest-override.yaml"), "services: {}\n");
  writeFileSync(join(releaseRoot, "release.json"), JSON.stringify({
    release, state, result, api, ui, previousApi, previousUi,
  }) + "\n");
  writeFileSync(join(h.state, "active-compose-release"), release);
  return releaseRoot;
}

function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), "braavo-deploy-test-"));
  const h = {
    root,
    bin: join(root, "bin"),
    state: join(root, "state"),
    appRoot: join(root, "opt/braavolabs"),
    log: join(root, "calls.log"),
    key: join(root, "identity"),
    knownHosts: join(root, "known_hosts"),
  };
  mkdirSync(h.bin, { recursive: true });
  mkdirSync(h.state, { recursive: true });
  mkdirSync(join(h.appRoot, "app"), { recursive: true });
  mkdirSync(join(h.appRoot, "incoming"), { recursive: true });
  mkdirSync(join(h.appRoot, "releases"), { recursive: true });
  writeFileSync(h.log, "");
  writeFileSync(join(h.state, "network-attempts.jsonl"), "");
  writeFileSync(join(h.state, "active-api"), PREVIOUS_API);
  writeFileSync(join(h.state, "active-ui"), PREVIOUS_UI);
  writeFileSync(join(h.state, "migrate-count"), "0");
  writeFileSync(join(h.state, "cutover-count"), "0");
  writeFileSync(join(h.appRoot, "app/.env"), "MIGRATE_DATABASE_URL=postgresql://hermetic\n");
  writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
    release: PREVIOUS_RELEASE, previousRelease: PREVIOUS_RELEASE,
    tuple: "previous-tuple", api: PREVIOUS_API, ui: PREVIOUS_UI,
    migrationDeltaSha256: "e".repeat(64), result: "success",
  }) + "\n");
  seedComposeIdentity(h);
  writeFileSync(h.key, "synthetic-key\n", { mode: 0o600 });
  writeKnownHosts(h, [`deploy.example.test ssh-ed25519 ${KEY_A}`]);

  primitive(h, "gzip", `
if [ "${'${FAIL_PRIMITIVE:-}'}" = gzip-test ] && [ "${'${1:-}'}" = -t ]; then echo "gzip: ${'${2:-}'}: not in gzip format" >&2; exit 1; fi
real=/usr/bin/gzip; [ -x "$real" ] || real=/bin/gzip
[ "${'${FAIL_PRIMITIVE:-}'}" = gzip-pipe ] && [ "$#" -eq 0 ] && exit 1
exec "$real" "$@"`);
  primitive(h, "flock",`[ "${'${FAIL_PRIMITIVE:-}'}" = flock ] && exit 1; exit 0`);
  // Readiness uses the real bounded loop with injectable command primitives;
  // only explicit signal-test pauses sleep in wall-clock time.
  primitive(h, "sleep", `[ "$1" = 30 ] && exec /bin/sleep "$@"; exit 0`);
  // FAKE_TIMEOUT_MISSING=1: the command is not usable (127). FAKE_TIMEOUT_REAL=1: the duration is enforced (124 on expiry).
  primitive(h, "timeout", `case "$1" in --signal=KILL) d="$2"; shift 2 ;; -k) d="$3"; shift 3 ;; *) exit 98 ;; esac
[ "${'${FAKE_TIMEOUT_MISSING:-0}'}" = 1 ] && exit 127
if [ "${'${FAKE_TIMEOUT_REAL:-0}'}" = 1 ]; then
  # Reap the child directly. A shell watcher can outlive an early nonzero exit under set -e.
  exec "$FAKE_NODE" -e '
    const [seconds, command, ...args] = process.argv.slice(1);
    const child = require("node:child_process").spawnSync(command, args, {
      timeout: Number(seconds) * 1000, killSignal: "SIGKILL", stdio: "inherit",
    });
    if (child.error?.code === "ETIMEDOUT") {
      require("node:fs").appendFileSync(process.env.FAKE_CALL_LOG, "expired " + process.argv.slice(1).join(" ") + "\\n");
      process.exit(124);
    }
    if (child.error) throw child.error;
    process.exit(child.status ?? 137);
  ' "$d" "$@"
fi
exec "$@"`);
  primitive(h, "date", `case "$*" in *%Y%m%dT%H%M%SZ*) exec /bin/date "$@" ;; esac; printf '%s\\n' 2026-08-29T00:00:00Z`);
  primitive(h, "df", `
if [ -n "${'${FAKE_DF_KIB:-}'}" ]; then printf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\nfake 9999999 1 %s 1%% /\\n' "$FAKE_DF_KIB"; exit 0; fi
exec /bin/df "$@"`);
  primitive(h, "sync", `
[ "${'${PAUSE_AT:-}'}" = journal-finalize ] && case "${'${DEPLOY_WRITE_PHASE:-}'}" in commit-release-*) sleep 30 ;; esac
[ -n "${'${FAIL_WRITE_PHASE:-}'}" ] && [ "${'${FAIL_WRITE_PHASE:-}'}" = "${'${DEPLOY_WRITE_PHASE:-}'}" ] && exit 1
exit 0`);
  primitive(h, "sha256sum", `
if [ "${'${1:-}'}" = -c ]; then shift; exec /usr/bin/shasum -a 256 -c "$@"; fi
[ "${'${FAIL_PRIMITIVE:-}'}" = digest ] && case "$*" in *predeploy-*.sql.gz) exit 1 ;; esac
exec /usr/bin/shasum -a 256 "$@"`);
  for (const [tool, real] of [["cp", "/bin/cp"], ["mv", "/bin/mv"], ["rm", "/bin/rm"]]) {
    primitive(h, tool, `
[ -n "${'${FAIL_WRITE_PHASE:-}'}" ] && [ "${'${FAIL_WRITE_PHASE:-}'}" = "${'${DEPLOY_WRITE_PHASE:-}'}" ] && exit 1
if [ "${tool}" = mv ] && [ "${'${FAIL_PRIMITIVE:-}'}" = move ]; then case "$*" in *.sql.gz.part.*) exit 1 ;; esac; fi
${real} "$@"
if [ "${tool}" = cp ] && [ -n "${'${FAKE_STAGE_MUTATION_MODE:-}'}" ]; then
  target=''; for arg in "$@"; do target="$arg"; done
  case " $* " in
    *' packages/db/prisma/migrations '*)
      enum="$target/20260820000000_subscription_plan_enum_values/migration.sql"
      projection="$target/20260821_subscription_only_plans/migration.sql"
      case "$FAKE_STAGE_MUTATION_MODE" in
        hash) printf '%s\n' '-- tampered bytes' >> "$enum" ;;
        enum-label) /usr/bin/perl -0pi -e "s/'INDIVIDUAL'/'PERSONAL'/" "$enum" ;;
        mapping) /usr/bin/perl -0pi -e "s/WHEN 'CREATOR' THEN 'INDIVIDUAL'/WHEN 'CREATOR' THEN 'TEAM'/" "$projection" ;;
        default) /usr/bin/perl -0pi -e "s/SET DEFAULT 'MANUAL_REVIEW'/SET DEFAULT 'INDIVIDUAL'/" "$projection" ;;
        extra-statement) printf '%s\n' 'CREATE TABLE IF NOT EXISTS reviewed_looking_extra (id TEXT);' >> "$projection" ;;
        iap-delivery-hash) printf '%s\n' '-- tampered IAP delivery bytes' >> "$target/20260825233000_iap_delivery_dlq/migration.sql" ;;
        google-alias-hash) printf '%s\n' '-- tampered Google alias bytes' >> "$target/20260828_google_purchase_alias_ownership/migration.sql" ;;
        third-migration)
          /bin/mkdir -p "$target/20260820000001_unreviewed"
          printf '%s\n' 'ALTER TABLE tenants ADD COLUMN unreviewed TEXT;' > "$target/20260820000001_unreviewed/migration.sql" ;;
        unmanifested)
          other=$(find "$target" -type f -name migration.sql \
            ! -path "*/20260820000000_subscription_plan_enum_values/*" \
            ! -path "*/20260821_subscription_only_plans/*" | head -1)
          test -n "$other"; printf '%s\n' '-- unmanifested tamper' >> "$other" ;;
        *) exit 98 ;;
      esac ;;
  esac
fi
exit 0`);
  }
  primitive(h, "curl", `
url=''; for arg in "$@"; do case "$arg" in http://*|https://*) url="$arg" ;; esac; done
case "$url" in
  https://api.braavolabs.com/health|https://braavolabs.com/|https://www.braavolabs.com/|https://app.braavolabs.com/login)
    printf '{"primitive":"curl","url":"%s","policy":"fixture","socketOpened":false}\n' "$url" >> "$FAKE_STATE_ROOT/network-attempts.jsonl" ;;
  *)
    printf '{"primitive":"curl","url":"%s","policy":"denied","socketOpened":false}\n' "$url" >> "$FAKE_STATE_ROOT/network-attempts.jsonl"
    exit 97 ;;
esac
api=$(cat "$FAKE_STATE_ROOT/active-api")
[ "${'${PAUSE_AT:-}'}" = target-health ] && [ "$api" = "$API_IMAGE_REF" ] && sleep 30
if [ "$api" = "$API_IMAGE_REF" ] && [ "${'${FAIL_TARGET_HEALTH:-0}'}" = 1 ]; then exit 22; fi
if [ "$api" = "$PREVIOUS_API_REF" ] && [ "${'${FAIL_ROLLBACK_HEALTH:-0}'}" = 1 ]; then exit 22; fi
phase=ROLLBACK; [ "$api" = "$API_IMAGE_REF" ] && phase=TARGET
case "$url" in
  https://api.braavolabs.com/health) endpoint=API ;;
  https://app.braavolabs.com/login) endpoint=APP ;;
  *) endpoint=WWW ;;
esac
case "$phase:$endpoint" in
  TARGET:API) status="${'${FAKE_TARGET_HTTP_API:-200}'}" ;;
  TARGET:APP) status="${'${FAKE_TARGET_HTTP_APP:-200}'}" ;;
  TARGET:WWW) status="${'${FAKE_TARGET_HTTP_WWW:-200}'}" ;;
  ROLLBACK:API) status="${'${FAKE_ROLLBACK_HTTP_API:-200}'}" ;;
  ROLLBACK:APP) status="${'${FAKE_ROLLBACK_HTTP_APP:-200}'}" ;;
  ROLLBACK:WWW) status="${'${FAKE_ROLLBACK_HTTP_WWW:-200}'}" ;;
esac
[ "$status" = error ] && { printf 200; exit 7; }
case " $* " in *' --write-out '*) printf '%s' "$status" ;; esac
case "$status" in 4*|5*) exit 22 ;; esac
exit 0`);
  primitive(h, "docker", `
api=$(cat "$FAKE_STATE_ROOT/active-api"); ui=$(cat "$FAKE_STATE_ROOT/active-ui")
container=''; for arg in "$@"; do container="$arg"; done
identity_value() {
  expected="$1"; mismatch_name="$2"
  if [ "${'${FAKE_COMPOSE_IDENTITY_MISMATCH_CONTAINER:-}'}" = "$container" ]; then
    eval "value=\${$mismatch_name:-mismatch}"
    printf '%s\n' "$value"
  else
    printf '%s\n' "$expected"
  fi
}
case "$*" in
  *'com.docker.compose.project.config_files'*)
    rid=$(cat "$FAKE_STATE_ROOT/active-compose-release"); root="$FAKE_APP_ROOT/releases/$rid"
    if [ "$container" = aicos-postgres ] || [ "$container" = aicos-redis ]; then
      value="$FAKE_APP_ROOT/app/ENV/compose.prod.yaml"
    else
      case "${'${FAKE_COMPOSE_IDENTITY_MUTATION:-}'}" in
        canonical-mix) value="$FAKE_APP_ROOT/app/ENV/compose.prod.yaml,$root/compose.digest-override.yaml" ;;
        root-compose) value="$(dirname "$FAKE_APP_ROOT")/root-home/registry/compose.prod.yaml,$root/compose.digest-override.yaml" ;;
        root-digest) value="$root/input/ENV/compose.prod.yaml,$(dirname "$FAKE_APP_ROOT")/root-home/registry/compose.digest-override.yaml" ;;
        trailing-comma) value="$root/input/ENV/compose.prod.yaml,$root/compose.digest-override.yaml," ;;
        extra-config) value="$root/input/ENV/compose.prod.yaml,$root/compose.digest-override.yaml,/tmp/extra.yaml" ;;
        traversal) value="$FAKE_APP_ROOT/releases/$rid/../$rid/input/ENV/compose.prod.yaml,$root/compose.digest-override.yaml" ;;
        mismatched-release)
          if [ "$container" = aicos-ui ]; then other='3333333333333333333333333333333333333333'; value="$FAKE_APP_ROOT/releases/$other/input/ENV/compose.prod.yaml,$FAKE_APP_ROOT/releases/$other/compose.digest-override.yaml"
          else value="$root/input/ENV/compose.prod.yaml,$root/compose.digest-override.yaml"; fi ;;
        *) value="$root/input/ENV/compose.prod.yaml,$root/compose.digest-override.yaml" ;;
      esac
      # Host overrides (BRA-045 signing): appended after the release pair, as Docker records them. A compose
      # up of api and ui labels both with exactly the files it was given: from then on that list counts.
      if [ -f "$FAKE_STATE_ROOT/label-extras" ]; then
        FAKE_API_EXTRA_FILES=$(cat "$FAKE_STATE_ROOT/label-extras"); FAKE_UI_EXTRA_FILES="$FAKE_API_EXTRA_FILES"
      fi
      [ "$container" = aicos-api ] && [ -n "${'${FAKE_API_EXTRA_FILES:-}'}" ] && value="$value,$FAKE_API_EXTRA_FILES"
      [ "$container" = aicos-ui ] && [ -n "${'${FAKE_UI_EXTRA_FILES:-}'}" ] && value="$value,$FAKE_UI_EXTRA_FILES"
    fi
    identity_value "$value" FAKE_COMPOSE_CONFIG; exit 0 ;;
  *'com.docker.compose.project.working_dir'*)
    rid=$(cat "$FAKE_STATE_ROOT/active-compose-release")
    if [ "$container" = aicos-postgres ] || [ "$container" = aicos-redis ]; then value="$FAKE_APP_ROOT/app/ENV"
    else value="$FAKE_APP_ROOT/releases/$rid/input/ENV"; fi
    [ "${'${FAKE_COMPOSE_IDENTITY_MUTATION:-}'}" = work-mismatch ] && value="$FAKE_APP_ROOT/releases/$rid/input"
    identity_value "$value" FAKE_COMPOSE_WORKING_DIR; exit 0 ;;
  *'com.docker.compose.project'*)
    value=env; [ "${'${FAKE_COMPOSE_IDENTITY_MUTATION:-}'}" = project-mismatch ] && value=wrong
    identity_value "$value" FAKE_COMPOSE_PROJECT; exit 0 ;;
  *'com.docker.compose.service'*)
    case "$container" in aicos-api) service=api ;; aicos-ui) service=ui ;; aicos-worker) service=worker ;; aicos-postgres) service=postgres ;; aicos-redis) service=redis ;; *) service=unknown ;; esac
    [ "${'${FAKE_COMPOSE_IDENTITY_MUTATION:-}'}" = service-mismatch ] && service=wrong
    identity_value "$service" FAKE_COMPOSE_SERVICE; exit 0 ;;
  *'NetworkSettings.Networks'*)
    value=present; [ "${'${FAKE_COMPOSE_IDENTITY_MUTATION:-}'}" = network-mismatch ] && value=''
    identity_value "$value" FAKE_COMPOSE_NETWORK; exit 0 ;;
  *'config --images'*)
    [ "${'${FAKE_COMPOSE_IMAGES_HANG:-0}'}" = 1 ] && exec /bin/sleep 15
    [ "${'${FAKE_COMPOSE_IMAGES_DELAY:-0}'}" != 0 ] && /bin/sleep "$FAKE_COMPOSE_IMAGES_DELAY"
    if [ "${'${FAKE_COMPOSE_IMAGES+x}'}" = x ]; then printf '%b' "$FAKE_COMPOSE_IMAGES"; exit "${'${FAKE_COMPOSE_IMAGES_EXIT:-0}'}"; fi
    # like the real compose: the backup-profile services (and their images) are listed only with --profile backup
    case " $* " in
      *' --profile backup '*) printf '%s\\n%s\\n%s\\n' "$API_IMAGE_REF" "$UI_IMAGE_REF" "$FAKE_SIDECAR_IMAGE" ;;
      *) printf '%s\\n%s\\n' "$API_IMAGE_REF" "$UI_IMAGE_REF" ;;
    esac
    exit 0 ;;
  *'pull '*)
    [ "${'${PAUSE_AT:-}'}" = pull ] && sleep 30
    [ "${'${FAIL_PRIMITIVE:-}'}" = pull ] && exit 1
    if [ "$container" = "$FAKE_SIDECAR_IMAGE" ]; then
      [ "${'${FAKE_PREPULL_HANG:-0}'}" = 1 ] && exec /bin/sleep 15
      [ "${'${FAIL_PRIMITIVE:-}'}" = prepull ] && exit 1
      [ "${'${FAKE_SIDECAR_PULL_LEAVES_ABSENT:-0}'}" = 1 ] || printf '%s\\n' "$container" >> "$FAKE_STATE_ROOT/pulled-sidecar"
    fi
    exit 0 ;;
  *'image inspect'*sidecar*)
    [ "${'${FAKE_INSPECT_DELAY:-0}'}" != 0 ] && /bin/sleep "$FAKE_INSPECT_DELAY"
    case "${'${FAKE_INSPECT_HANG:-}'}" in
      first) [ -f "$FAKE_STATE_ROOT/pulled-sidecar" ] || exec /bin/sleep 15 ;;
      after) [ -f "$FAKE_STATE_ROOT/pulled-sidecar" ] && exec /bin/sleep 15 ;;
    esac
    # present only when already on the host (FAKE_SIDECAR_PRESENT=1) or pulled during this run
    if [ "${'${FAKE_SIDECAR_PRESENT:-0}'}" = 1 ] || [ -f "$FAKE_STATE_ROOT/pulled-sidecar" ]; then printf '%s\\n' "$container"; exit 0; fi
    exit 1 ;;
  *'image inspect'*"$API_IMAGE_REF"*) printf '%s\\n' "$API_IMAGE_REF"; exit 0 ;;
  *'image inspect'*"$UI_IMAGE_REF"*) printf '%s\\n' "$UI_IMAGE_REF"; exit 0 ;;
  *'image inspect'*"$PREVIOUS_API_REF"*) [ "${'${PREVIOUS_IMAGES_MISSING:-0}'}" = 1 ] && exit 1; printf '%s\\n' "$PREVIOUS_API_REF"; exit 0 ;;
  *'image inspect'*"$PREVIOUS_UI_REF"*) [ "${'${PREVIOUS_IMAGES_MISSING:-0}'}" = 1 ] && exit 1; printf '%s\\n' "$PREVIOUS_UI_REF"; exit 0 ;;
  *'inspect --format {{.Image}}'*aicos-api*) printf '%s\\n' api-active; exit 0 ;;
  *'inspect --format {{.Image}}'*aicos-ui*) printf '%s\\n' ui-active; exit 0 ;;
  *'image inspect'*api-active*) printf '%s\\n' "$api"; exit 0 ;;
  *'image inspect'*ui-active*) printf '%s\\n' "$ui"; exit 0 ;;
  *'inspect --format {{.Id}}'*aicos-api*) printf api-container; exit 0 ;;
  *'inspect --format {{.Id}}'*aicos-ui*) printf ui-container; exit 0 ;;
  *'inspect --format {{.Id}}'*aicos-worker*) [ -f "$FAKE_STATE_ROOT/active-worker" ] || exit 1; printf worker-container; exit 0 ;;
  *'inspect --format {{.Image}}'*aicos-worker*) [ -f "$FAKE_STATE_ROOT/active-worker" ] || exit 1; printf '%s\\n' worker-active; exit 0 ;;
  *'image inspect'*worker-active*) cat "$FAKE_STATE_ROOT/active-worker"; printf '\\n'; exit 0 ;;
  *'State.Health'*aicos-*)
    phase=ROLLBACK; [ "$api" = "$API_IMAGE_REF" ] && phase=TARGET
    service=UI; [ "$container" = aicos-api ] && service=API; [ "$container" = aicos-worker ] && service=WORKER
    case "$phase:$service" in
      TARGET:WORKER) health="${'${FAKE_TARGET_WORKER_HEALTH:-healthy}'}" ;;
      ROLLBACK:WORKER) health="${'${FAKE_ROLLBACK_WORKER_HEALTH:-healthy}'}" ;;
      TARGET:API) health="${'${FAKE_TARGET_API_HEALTH:-healthy}'}" ;;
      TARGET:UI) health="${'${FAKE_TARGET_UI_HEALTH:-healthy}'}" ;;
      ROLLBACK:API) health="${'${FAKE_ROLLBACK_API_HEALTH:-healthy}'}" ;;
      ROLLBACK:UI) health="${'${FAKE_ROLLBACK_UI_HEALTH:-healthy}'}" ;;
    esac
    counter="$FAKE_STATE_ROOT/$phase-$service-health-count"
    count=0; [ ! -f "$counter" ] || count=$(cat "$counter")
    count=$((count + 1)); printf '%s' "$count" > "$counter"
    if [ "$container" = aicos-ui ] && [ "${'${FAKE_REQUIRE_TRUSTED_UI_PROBE:-0}'}" = 1 ]; then
      [ "$(cat "$FAKE_STATE_ROOT/applied-ui-probe")" = trusted ] || health=unhealthy
    fi
    case "$health" in
      starting-once) [ "$count" = 1 ] && health=starting || health=healthy ;;
      starting-20) [ "$count" -le 20 ] && health=starting || health=healthy ;;
      empty) exit 0 ;;
      error) printf true:healthy; exit 1 ;;
      timeout) exit 124 ;;
      stopped) printf false:healthy; exit 0 ;;
    esac
    printf 'true:%s' "$health"; exit 0 ;;
  *'inspect --format {{.State.Running}}'*)
    phase=ROLLBACK; [ "$api" = "$API_IMAGE_REF" ] && phase=TARGET
    if [ "$phase" = TARGET ]; then running="${'${FAKE_TARGET_BACKUP_RUNNING:-true}'}"
    else running="${'${FAKE_ROLLBACK_BACKUP_RUNNING:-true}'}"; fi
    [ "$running" = error ] && { printf true; exit 1; }
    [ "$running" = empty ] || printf '%s' "$running"
    exit 0 ;;
  *'compose'*'exec -T postgres timeout 600 pg_dump --no-owner --no-acl -U aicos -d aicos_prod'*)
    case "${'${FAIL_PRIMITIVE:-}'}" in
      pg_dump) printf 'partial'; exit 1 ;;
      pg_dump-timeout) printf 'partial'; exit 124 ;;
      pg_dump-killed) printf 'partial'; exit 137 ;;
      pg_dump-tiny) printf 'x'; exit 0 ;;
      pg_dump-late) head -c 8192 /dev/urandom | base64; exit 1 ;;
      pg_dump-stderr) printf 'pg_dump: error: /opt/braavolabs/predeploy-backups/leak.sql.gz postgresql://u:p@h/db\\n' >&2; exit 1 ;;
    esac
    head -c 8192 /dev/urandom | base64; exit 0 ;;
  *'compose'*'exec -T postgres timeout 30 psql -X -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod '*)
    [ "${'${FAIL_PRIMITIVE:-}'}" = psql-timeout ] && exit 124
    [ -f "$FAKE_STATE_ROOT/applied-migrations" ] || { printf 'psql: error: postgresql://u:p@h/db\\n' >&2; exit 2; }
    cat "$FAKE_STATE_ROOT/applied-migrations"; exit 0 ;;
  *'compose'*'run --rm --no-deps api'*)
    count=$(( $(cat "$FAKE_STATE_ROOT/migrate-count") + 1 )); printf '%s' "$count" > "$FAKE_STATE_ROOT/migrate-count"
    [ "${'${FAIL_MIGRATION_LEDGER:-0}'}" = 1 ] && exit 1
    [ "${'${FAIL_PRIMITIVE:-}'}" = migrate ] && exit 1
    exit 0 ;;
  *'compose'*'up -d --no-deps api ui'*)
    override=''; compose_file=''; previous=''; extras=''
    for arg in "$@"; do
      if [ "$previous" = -f ]; then
        if [ -z "$compose_file" ]; then compose_file="$arg"
        elif [ -z "$override" ]; then override="$arg"
        else extras="$extras,$arg"; fi
        previous=''
      else previous="$arg"; fi
    done
    # A single -f is the override itself (direct fixture calls).
    [ -n "$override" ] || override="$compose_file"
    printf '%s\n' "${'${extras#,}'}" >> "$FAKE_STATE_ROOT/applied-extra-files"
    test -n "$override" && test -f "$override"
    if grep -q -- '--header=Host:www.braavolabs.com' "$compose_file"; then probe=trusted; else probe=untrusted; fi
    printf '%s' "$probe" > "$FAKE_STATE_ROOT/applied-ui-probe"
    next_api=$(awk '$1=="image:" && index($2,"/api@sha256:") {print $2}' "$override" | head -1)
    next_ui=$(awk '$1=="image:" && index($2,"/ui@sha256:") {print $2}' "$override")
    test -n "$next_api" && test -n "$next_ui"
    if [ "$container" = worker ]; then
      next_worker=$(awk '$1=="worker:" {w=1; next} w && $1=="image:" {print $2; exit}' "$override")
      test -n "$next_worker"
      [ "${'${FAKE_DIGEST_MISMATCH:-}'}" = worker ] && next_worker="$PREVIOUS_API_REF"
      printf '%s' "$next_worker" > "$FAKE_STATE_ROOT/active-worker"
    fi
    count=$(( $(cat "$FAKE_STATE_ROOT/cutover-count") + 1 )); printf '%s' "$count" > "$FAKE_STATE_ROOT/cutover-count"
    if [ "${'${FAIL_INITIAL_CUTOVER:-0}'}" = 1 ] && [ "$count" = 1 ]; then exit 1; fi
    if [ "${'${FAIL_PARTIAL_CUTOVER:-0}'}" = 1 ] && [ "$count" = 1 ]; then
      printf '%s' "$next_api" > "$FAKE_STATE_ROOT/active-api"; exit 1
    fi
    if [ "${'${FAIL_PARTIAL_UI_CUTOVER:-0}'}" = 1 ] && [ "$count" = 1 ]; then
      printf '%s' "$next_ui" > "$FAKE_STATE_ROOT/active-ui"; exit 1
    fi
    [ "${'${FAKE_DIGEST_MISMATCH:-}'}" = api ] && next_api="$PREVIOUS_API_REF"
    printf '%s' "$next_api" > "$FAKE_STATE_ROOT/active-api"
    printf '%s' "$next_ui" > "$FAKE_STATE_ROOT/active-ui"
    basename "$(dirname "$override")" > "$FAKE_STATE_ROOT/active-compose-release"
    printf '%s' "${'${extras#,}'}" > "$FAKE_STATE_ROOT/label-extras"
    exit 0 ;;
  *'compose'*' config -q'*) [ "${'${FAKE_RENDER_FAIL:-0}'}" = 1 ] && exit 1; exit 0 ;;
  *'compose'*'rm -sf worker'*) rm -f "$FAKE_STATE_ROOT/active-worker"; exit 0 ;;
  *'compose'*' --profile worker'*' config')
    # Rendered config of the candidate. Prints only what the topology check reads, never a secret.
    compose_file=''; override=''; previous=''
    for arg in "$@"; do
      if [ "$previous" = -f ]; then [ -n "$compose_file" ] || compose_file="$arg"; override="$arg"; previous=''; else previous="$arg"; fi
    done
    printf 'services:\\n'
    if [ "${'${FAKE_WORKER_SERVICE_MISSING:-0}'}" != 1 ] && grep -q '^  worker:$' "$compose_file"; then printf '  worker:\\n    image: x\\n'; fi
    printf '  api:\\n    environment:\\n'
    if [ "${'${FAKE_RENDER_API_CONSUMES:-0}'}" = 1 ]; then printf '      RUN_WORKER_ENABLED: "true"\\n'
    elif grep -q 'RUN_WORKER_ENABLED: "false"' "$override"; then printf '      RUN_WORKER_ENABLED: "false"\\n'; fi
    exit 0 ;;
  *'compose'*'postgres-backup'*) [ "${'${PAUSE_AT:-}'}" = backup ] && sleep 30; [ "${'${FAIL_PRIMITIVE:-}'}" = backup ] && exit 1; exit 0 ;;
  *) exit 0 ;;
esac`);
  primitive(h, "ssh-keygen", `
if [ "${'${FAKE_SSH_KEYGEN_OUTPUT+x}'}" = x ]; then
  printf '%b' "$FAKE_SSH_KEYGEN_OUTPUT"
  exit "${'${FAKE_SSH_KEYGEN_EXIT:-0}'}"
fi
data=$(awk '{print $2}' | tail -1)
case "$data" in ${KEY_A}) fp='${FINGERPRINT_A}' ;; ${KEY_B}) fp='${FINGERPRINT_B}' ;; *) exit 1 ;; esac
printf '256 %s no comment (ED25519)\\n' "$fp"`);
  primitive(h, "git", `
case "${'${1:-}'}" in
  cat-file) exit 0 ;;
  diff)
    [ "${'${USE_REAL_GIT_DIFF:-0}'}" = 1 ] && exec /usr/bin/git -C "$FAKE_GIT_SOURCE_ROOT" "$@"
    printf '%b' "${'${FAKE_GIT_DIFF:-}'}"
    [ "${'${FAKE_GIT_DIFF_IO_FAILURE:-0}'}" = 1 ] && exit 74
    exit "${'${FAKE_GIT_DIFF_EXIT:-0}'}" ;;
  *) exec /usr/bin/git "$@" ;;
esac`);
  primitive(h, "ssh", `
case " $* " in
  *' deploy@deploy.example.test '*)
    printf '{"primitive":"ssh","destination":"deploy@deploy.example.test","policy":"fixture","socketOpened":false}\\n' >> "$FAKE_STATE_ROOT/network-attempts.jsonl" ;;
  *)
    printf '{"primitive":"ssh","destination":"denied","policy":"denied","socketOpened":false}\\n' >> "$FAKE_STATE_ROOT/network-attempts.jsonl"; exit 97 ;;
esac
printf '%s\\n' ssh >> "$FAKE_STATE_ROOT/transport"
case "$*" in
  *' true') [ -z "${'${FAKE_SSH_TRUE_STDOUT:-}'}" ] || printf '%s\\n' "$FAKE_SSH_TRUE_STDOUT"; exit 0 ;;
  *'sudo cat /opt/braavolabs/releases/previous-good.json'*)
    exec /bin/cat "$FAKE_APP_ROOT/releases/previous-good.json" ;;
  *'sudo install -d'*) /bin/mkdir -p "$FAKE_APP_ROOT/incoming"; exit 0 ;;
  *'sudo bash -s -- --remote'*)
    script="$FAKE_STATE_ROOT/remote-script"; /bin/cat > "$script"; chmod 700 "$script"
    while [ "$#" -gt 0 ] && [ "$1" != --remote ]; do shift; done
    release="$2"; api="$3"; ui="$4"; remote_incoming="$6"
    mapped="$FAKE_APP_ROOT/incoming/$(basename "$remote_incoming")"
    exec /bin/bash "$script" --remote "$release" "$api" "$ui" "$FAKE_APP_ROOT" "$mapped" ;;
  *) exit 66 ;;
esac`);
  primitive(h, "rsync", `
case " $* " in
  *' deploy@deploy.example.test:/opt/braavolabs/incoming/'*)
    printf '{"primitive":"rsync","destination":"deploy@deploy.example.test","policy":"fixture","socketOpened":false}\\n' >> "$FAKE_STATE_ROOT/network-attempts.jsonl" ;;
  *)
    printf '{"primitive":"rsync","destination":"denied","policy":"denied","socketOpened":false}\\n' >> "$FAKE_STATE_ROOT/network-attempts.jsonl"; exit 97 ;;
esac
printf '%s\\n' rsync >> "$FAKE_STATE_ROOT/transport"
source=''; destination=''
for arg in "$@"; do case "$arg" in *:/opt/braavolabs/incoming/*) destination="$arg" ;; */) source="$arg" ;; esac; done
test -n "$source" && test -n "$destination"
target="$FAKE_APP_ROOT/incoming/$(basename "${'${destination#*:}'}")"
/bin/mkdir -p "$target"; /bin/cp -R "$source"/. "$target"/`);
  return h;
}

function withHarness(fn) {
  const h = makeHarness();
  return Promise.resolve()
    .then(() => fn(h))
    .finally(() => rmSync(h.root, { recursive: true, force: true }));
}

// As a file, not as `bash -c`: one argument may hold 128 KiB at most, and the script is longer.
function spawnBash(h, text, options) {
  const file = join(h.root, "isolated.sh");
  writeFileSync(file, text);
  return spawnSync("bash", [file], options);
}

function runHealth(h, overrides = {}, command = "verify_health") {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate function definitions, never run a deployment entrypoint");
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n${command}`, {
    cwd: ROOT, encoding: "utf8", env: remoteEnvironment(h, overrides), timeout: 10_000,
  });
  return { ...result, calls: readFileSync(h.log, "utf8") };
}

test("UI compose health probe retains loopback with a trusted public Host", () => {
  const compose = readFileSync(join(ROOT, "ENV/compose.prod.yaml"), "utf8");
  const ui = compose.slice(compose.indexOf("\n  ui:"), compose.indexOf("\n  otel-collector:"));
  assert.match(ui, /test: \["CMD", "wget", "-q", "--spider", "--header=Host:www\.braavolabs\.com", "http:\/\/127\.0\.0\.1:3000\/"\]/);
  assert.match(ui, /NODE_ENV: production/);
});

test("health readiness requires healthy API/UI and exact HTTPS 200 on all three surfaces", () => withHarness((h) => {
  const result = runHealth(h);
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.calls.match(/^timeout --signal=KILL 5 docker inspect/gm) ?? []).length, 3);
  for (const endpoint of ["https://api.braavolabs.com/health", "https://www.braavolabs.com/", "https://app.braavolabs.com/login"]) {
    const call = result.calls.split("\n").find((line) => line.startsWith("curl ") && line.endsWith(endpoint));
    assert.ok(call, endpoint);
    assert.match(call, /--proto =https/);
    assert.match(call, /--max-redirs 0/);
    assert.match(call, /--max-time 15/);
    assert.match(call, /--limit-rate 64K/);
    assert.match(call, /--output \/dev\/null --write-out %\{http_code\}/);
    assert.doesNotMatch(call, /--location|--insecure| -L\b| -k\b/);
  }
  assert.doesNotMatch(result.calls, /https:\/\/braavolabs\.com\/|^sleep /m);
  assertNoExternalNetwork(h);
}));

for (const service of ["API", "UI"]) {
  for (const state of ["unhealthy", "missing", "empty", "stopped", "error", "timeout", "unknown"]) {
    test(`health readiness rejects ${service} ${state} despite a running process`, () => withHarness((h) => {
      const result = runHealth(h, { [`FAKE_TARGET_${service}_HEALTH`]: state });
      assert.equal(result.status, 1, result.stderr);
      assert.doesNotMatch(result.calls, /^curl |^sleep /m);
      assertNoExternalNetwork(h);
    }));
  }
  test(`health readiness polls ${service} starting then healthy without a blind startup sleep`, () => withHarness((h) => {
    const result = runHealth(h, { [`FAKE_TARGET_${service}_HEALTH`]: "starting-once" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal((result.calls.match(/^sleep 2$/gm) ?? []).length, 1);
    assert.equal(readFileSync(join(h.state, `TARGET-${service}-health-count`), "utf8"), "2");
    assert.ok(result.calls.indexOf("sleep 2") < result.calls.indexOf("curl "));
  }));
}

test("health readiness times out permanently starting containers after 30 bounded attempts", () => withHarness((h) => {
  const result = runHealth(h, { FAKE_TARGET_UI_HEALTH: "starting" });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "TARGET-UI-health-count"), "utf8"), "30");
  assert.equal((result.calls.match(/^sleep 2$/gm) ?? []).length, 29);
  assert.doesNotMatch(result.calls, /^curl /m);
}));

test("health readiness accepts startup after twenty polling intervals (nominal 40 seconds)", () => withHarness((h) => {
  const result = runHealth(h, { FAKE_TARGET_API_HEALTH: "starting-20" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal((result.calls.match(/^sleep 2$/gm) ?? []).length, 20);
  assert.equal(readFileSync(join(h.state, "TARGET-API-health-count"), "utf8"), "21");
  assertNoExternalNetwork(h);
}));

test("health readiness deadline caps each command by the remaining fixed budget", () => withHarness((h) => {
  for (const [command, status, output] of [
    ['health_command_budget "$((SECONDS + 90))" 5', 0, "5"],
    ['health_command_budget "$((SECONDS + 2))" 15', 0, "2"],
    ['health_command_budget "$((SECONDS - 1))" 5', 1, ""],
  ]) {
    const result = runHealth(h, {}, command);
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout.trim(), output);
  }
  const exhausted = runHealth(h, {}, "health_command_budget() { return 1; }; verify_health");
  assert.equal(exhausted.status, 1, exhausted.stderr);
  assert.doesNotMatch(exhausted.calls, /^docker |^curl |^sleep /m);
}));

for (const running of ["false", "empty", "error"]) {
  test(`health readiness rejects backup running=${running}`, () => withHarness((h) => {
    const result = runHealth(h, { FAKE_TARGET_BACKUP_RUNNING: running });
    assert.equal(result.status, 1, result.stderr);
    assert.doesNotMatch(result.calls, /^curl /m);
  }));
}

for (const endpoint of ["API", "WWW", "APP"]) {
  for (const status of ["308", "500", "204", "error"]) {
    test(`health readiness rejects ${endpoint} HTTP ${status}`, () => withHarness((h) => {
      const result = runHealth(h, { [`FAKE_TARGET_HTTP_${endpoint}`]: status });
      assert.equal(result.status, 1, result.stderr);
      assertNoExternalNetwork(h);
    }));
  }
}

test("health rollback uses candidate compose trusted probe with previous image digests", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_REQUIRE_TRUSTED_UI_PROBE: "1", FAKE_TARGET_HTTP_APP: "500" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
  assert.equal(readFileSync(join(h.state, "applied-ui-probe"), "utf8"), "trusted");
  const expectedCompose = join(h.appRoot, "releases", RELEASE, "input/ENV/compose.prod.yaml");
  const cutovers = result.calls.split("\n").filter((line) => line.startsWith("docker compose ") && line.includes("up -d --no-deps api ui"));
  assert.equal(cutovers.length, 2);
  assert.ok(cutovers.every((line) => line.includes(`-f ${expectedCompose} -f `)));
  assert.equal(readCurrentTransition(h), "ROLLBACK_APPLICATION:restored");
  assertNoExternalNetwork(h);
}));

for (const [state, expected] of [["starting-once", 70], ["unhealthy", 71], ["missing", 71], ["starting", 71]]) {
  test(`health rollback ${state} is verified by the same readiness helper`, () => withHarness((h) => {
    const result = runRemote(h, { FAIL_TARGET_HEALTH: "1", FAKE_ROLLBACK_UI_HEALTH: state });
    assert.equal(result.status, expected, result.stderr);
    assert.equal(readCurrentTransition(h), `ROLLBACK_APPLICATION:${expected === 70 ? "restored" : "failed"}`);
    assertNoExternalNetwork(h);
  }));
}

test("cutover persists candidate digests and success journal", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0);
  assert.match(result.calls, /docker compose -p env /);
  assert.doesNotMatch(result.calls, /docker compose -p braavolabs /);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), API);
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), UI);
  assert.equal(readCurrentRecord(h).result, "success");
  assertNoExternalNetwork(h);
}));

test("a missing side-service image is pulled BEFORE migration and cutover", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.calls.split("\n");
  const pull = lines.findIndex((line) => line.includes(`docker pull -- ${SIDECAR}`));
  const migrate = lines.findIndex((line) => line.includes("run --rm --no-deps api"));
  const cutover = lines.findIndex((line) => line.includes("up -d --no-deps api ui"));
  assert.ok(pull >= 0, "sidecar image was pulled");
  assert.ok(migrate > pull && cutover > pull, "pull precedes migration and cutover");
  assert.equal(readFileSync(join(h.state, "pulled-sidecar"), "utf8").trim(), SIDECAR);
}));

test("the image list is read with the backup profile and api/ui are not pulled a second time", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /docker compose .*--profile backup config --images/);
  assert.equal(result.calls.split("\n").filter((line) => line.includes(`docker pull ${API}`)).length, 1);
  assert.equal(result.calls.split("\n").filter((line) => line.includes(`docker pull ${UI}`)).length, 1);
}));

test("images already on the host are inspected and not pulled again", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_SIDECAR_PRESENT: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, new RegExp(`docker image inspect -- ${SIDECAR.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(result.calls.split("\n").filter((line) => line.includes(`docker pull -- ${SIDECAR}`)).length, 0);
}));

test("a pull that succeeds but leaves the image absent still stops the release (67)", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_SIDECAR_PULL_LEAVES_ABSENT: "1" });
  assert.equal(result.status, 67, result.stderr);
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
}));

test("a failed side-image pull stops the release before migration and cutover (67)", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "prepull" });
  assert.equal(result.status, 67, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.doesNotMatch(result.calls, /docker compose .* up -d/m);
}));

test("an unreadable or empty compose image list stops the release before migration and cutover (67)", async () => {
  for (const env of [{ FAKE_COMPOSE_IMAGES: "" }, { FAKE_COMPOSE_IMAGES: "\n \n" }, { FAKE_COMPOSE_IMAGES: "x\n", FAKE_COMPOSE_IMAGES_EXIT: "1" }]) {
    await withHarness((h) => {
      const result = runRemote(h, env);
      assert.equal(result.status, 67, JSON.stringify(env) + result.stderr);
      assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
      assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    });
  }
});

// BRA-178 r2: time limits, resume path, behaviour of a failed pre-pull, `--` before image names.
const reEscape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PREPULL_LIMITS = { FAKE_TIMEOUT_REAL: "1", PREPULL_LIST_TIMEOUT: "60", PREPULL_PULL_TIMEOUT: "1", PREPULL_TOTAL_TIMEOUT: "900" };
test("prepull timeout fixture distinguishes expiry from a child exiting 137", () => withHarness((h) => {
  const run = (...args) => spawnSync(join(h.bin, "timeout"), ["-k", "10", "1", ...args], {
    env: remoteEnvironment(h, PREPULL_LIMITS), encoding: "utf8",
  });
  assert.equal(run("/bin/sh", "-c", "exit 137").status, 137);
  assert.equal(run("/bin/sleep", "15").status, 124);
  assert.deepEqual(readFileSync(h.log, "utf8").split("\n").filter(line => line.startsWith("expired ")),
    ["expired 1 /bin/sleep 15"]);
}));
function assertStoppedBeforeAnything(h, result, status = 67) {
  assert.equal(result.status, status, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
}
test("D1: a hanging pull is cut at its limit, inspected anyway, and stops the release (67)", () => withHarness((h) => {
  const result = runRemote(h, { ...PREPULL_LIMITS, FAKE_PREPULL_HANG: "1" });
  assertStoppedBeforeAnything(h, result);
  const lines = result.calls.split("\n");
  assert.match(result.calls, new RegExp(`timeout -k 10 1 docker pull -- ${reEscape(SIDECAR)}`));
  const pull = lines.indexOf(`expired 1 docker pull -- ${SIDECAR}`);
  const after = lines.findIndex((line, i) => i > pull && line === `docker image inspect -- ${SIDECAR}`);
  assert.ok(pull >= 0 && after > pull, "image inspect still runs after the timed-out pull");
}));
test("D1: the whole step is bounded by the total limit even when each pull limit is larger (67)", () => withHarness((h) => {
  const result = runRemote(h, { ...PREPULL_LIMITS, PREPULL_PULL_TIMEOUT: "30", PREPULL_TOTAL_TIMEOUT: "1", FAKE_PREPULL_HANG: "1" });
  // The budget may already be gone before the pull begins. Each command that did run must be capped.
  const timeouts = result.calls.split("\n").filter(line => line.startsWith("timeout -k "));
  assert.match(timeouts[0], /^timeout -k 10 1 docker compose .*config --images$/);
  for (const line of timeouts) assert.match(line, /^timeout -k 10 1 docker /);
  if (result.calls.split("\n").includes(`docker pull -- ${SIDECAR}`)) {
    assert.ok(result.calls.split("\n").includes(`expired 1 docker pull -- ${SIDECAR}`));
  }
  assertStoppedBeforeAnything(h, result);
}));
test("D1: a hanging image-list command is cut at its limit (67)", () => withHarness((h) => {
  const result = runRemote(h, { ...PREPULL_LIMITS, PREPULL_LIST_TIMEOUT: "1", FAKE_COMPOSE_IMAGES_HANG: "1" });
  assert.match(result.calls, /^expired 1 docker compose .*config --images$/m);
  assertStoppedBeforeAnything(h, result);
}));
test("D1: default limits are 60 s for the list and 300 s per pull", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /timeout -k 10 60 docker compose .*config --images/);
  assert.match(result.calls, new RegExp(`timeout -k 10 300 docker pull -- ${reEscape(SIDECAR)}`));
}));
test("D1: a missing or unusable timeout command is a stop (67), never a pass", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_TIMEOUT_MISSING: "1" });
  assertStoppedBeforeAnything(h, result);
}));
// BRA-178 r3: every image inspection is bounded by min(remaining budget, PREPULL_INSPECT_TIMEOUT); the total deadline is checked before every return.
const inspectCalls = (result, image) => result.calls.split("\n").filter((line) => line === `docker image inspect -- ${image}`).length;
test("D5: a hanging first inspection is cut at its limit, counted as absent, and the pull is tried", () => withHarness((h) => {
  const result = runRemote(h, { ...PREPULL_LIMITS, PREPULL_INSPECT_TIMEOUT: "1", FAKE_INSPECT_HANG: "first" });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, new RegExp(`timeout -k 10 1 docker image inspect -- ${reEscape(SIDECAR)}`));
  const inspect = `docker image inspect -- ${SIDECAR}`;
  const pull = `docker pull -- ${SIDECAR}`;
  const expired = `expired 1 ${inspect}`;
  // Measure the cut itself, independent of how long the subsequent successful release takes.
  assert.deepEqual(result.calls.split("\n").filter(line => [inspect, pull, expired].includes(line)),
    [inspect, expired, pull, inspect]);
}));
test("D5: a hanging inspection after the pull stops the release (67) without cutover or migration", () => withHarness((h) => {
  const result = runRemote(h, { ...PREPULL_LIMITS, PREPULL_INSPECT_TIMEOUT: "1", FAKE_INSPECT_HANG: "after" });
  assert.ok(result.calls.split("\n").includes(`expired 1 docker image inspect -- ${SIDECAR}`));
  assertStoppedBeforeAnything(h, result);
  assert.doesNotMatch(result.calls, /docker compose .* up -d/m);
}));
test("D5: an inspection that outlives the total limit is a stop (67) even though the image is present", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_SIDECAR_PRESENT: "1", FAKE_INSPECT_DELAY: "2", PREPULL_LIST_TIMEOUT: "60", PREPULL_PULL_TIMEOUT: "300", PREPULL_TOTAL_TIMEOUT: "1" });
  assertStoppedBeforeAnything(h, result);
}));
test("D5: with every image present and fast, behaviour and call list are as before", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_SIDECAR_PRESENT: "1" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.calls.split("\n").filter((line) => line.includes("docker pull -- ")).length, 0);
  assert.equal(inspectCalls(result, API), 1);
  assert.equal(inspectCalls(result, UI), 1);
  assert.equal(inspectCalls(result, SIDECAR), 1);
  assert.match(result.calls, new RegExp(`timeout -k 10 30 docker image inspect -- ${reEscape(SIDECAR)}`));
}));
test("D5: no budget left after the image list means no inspection at all (67)", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_COMPOSE_IMAGES_DELAY: "2", PREPULL_LIST_TIMEOUT: "60", PREPULL_PULL_TIMEOUT: "300", PREPULL_TOTAL_TIMEOUT: "1" });
  assertStoppedBeforeAnything(h, result);
  assert.equal(inspectCalls(result, API) + inspectCalls(result, UI) + inspectCalls(result, SIDECAR), 0);
  assert.doesNotMatch(result.calls, /docker pull -- /);
}));
// BRA-346 Y4: a limit of 0 must stop the release (67), never run unbounded (GNU `timeout 0` means "no limit").
// The fake timeout (no FAKE_TIMEOUT_REAL) runs the command with no limit, as `timeout 0` would.
for (const name of ["PREPULL_LIST_TIMEOUT", "PREPULL_PULL_TIMEOUT", "PREPULL_TOTAL_TIMEOUT", "PREPULL_INSPECT_TIMEOUT"]) {
  test(`Y4: ${name}=0 stops the release before anything is changed (67), it never runs without a limit`, () => withHarness((h) => {
    const result = runRemote(h, { [name]: "0" });
    assertStoppedBeforeAnything(h, result);
    assert.doesNotMatch(result.calls, /docker compose .* up -d/m);
    assert.equal(result.calls.split("\n").filter((line) => line.includes("docker pull -- ")).length, 0, "no pull is started");
  }));
}
test("D2: on the resume path the pre-pull is skipped (no image-list read, no side-image call)", () => withHarness((h) => {
  const result = resumeCandidate(h);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /config --images/);
  assert.equal(result.calls.split("\n").filter((line) => line.includes(SIDECAR)).length, 0);
}));
test("D2: a failing pre-pull cannot roll back a healthy resumed candidate", () => withHarness((h) => {
  const result = resumeCandidate(h, { FAIL_PRIMITIVE: "prepull" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), API);
}));
test("D2: on the normal path the pre-pull does run", () => withHarness((h) => {
  const result = runRemote(h);
  assert.match(result.calls, /config --images/);
  assert.ok(result.calls.includes(`docker pull -- ${SIDECAR}`));
}));
test("D3: a failed pre-pull touches nothing: no backup, migration, journal step, rollback or live-container command", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "prepull" });
  assertStoppedBeforeAnything(h, result);
  assert.doesNotMatch(result.calls, /pg_dump/);
  assert.doesNotMatch(result.calls, /run --rm --no-deps api/);
  assert.deepEqual(readTransitions(h), []);
  for (const line of result.calls.split("\n")) {
    assert.doesNotMatch(line, /^docker compose .*\s(up|stop|rm|down|restart|kill|start|create)\s/, line);
    assert.doesNotMatch(line, /^docker (stop|rm|kill|restart|start|rename|update)\s/, line);
  }
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
}));
test("D4: docker pull and docker image inspect take `--` before every image name", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const lines = result.calls.split("\n");
  assert.ok(lines.some((line) => line === `docker image inspect -- ${API}`), "api inspected with --");
  assert.ok(lines.some((line) => line === `docker image inspect -- ${UI}`), "ui inspected with --");
  for (const line of lines.filter((l) => l.includes(SIDECAR))) assert.match(line, /^(timeout .* )?docker (pull|image inspect) -- /, line);
}));

for (const [name, container, env] of [
  ["project", "aicos-api", { FAKE_COMPOSE_PROJECT: "braavolabs" }],
  ["service", "aicos-ui", { FAKE_COMPOSE_SERVICE: "api" }],
  ["config path", "aicos-postgres", { FAKE_COMPOSE_CONFIG: "/tmp/compose.prod.yaml" }],
  ["working directory", "aicos-redis", { FAKE_COMPOSE_WORKING_DIR: "/tmp" }],
  ["network", "aicos-api", { FAKE_COMPOSE_NETWORK: "" }],
]) test(`compose identity denies ${name} mismatch before migration and cutover`, () => withHarness((h) => {
  const result = runRemote(h, {
    FAKE_COMPOSE_IDENTITY_MISMATCH_CONTAINER: container,
    ...env,
  });
  assert.equal(result.status, 66, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /docker compose .* run --rm --no-deps api|docker compose .* up -d/m);
  assertNoExternalNetwork(h);
}));

test("release-scoped identity accepts a proven restored rollback journal", () =>
  withHarness((h) => {
    seedComposeIdentity(h, {
      release: ROLLBACK_RELEASE,
      state: "ROLLBACK_APPLICATION",
      result: "restored",
      api: API,
      ui: UI,
    });
    const result = runRemote(h);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "1");
  }));

for (const mutation of [
  "canonical-mix",
  "extra-config",
  "traversal",
  "mismatched-release",
  "work-mismatch",
  "project-mismatch",
  "service-mismatch",
  "network-mismatch",
]) test(`compose identity denies ${mutation} before migration or cutover`, () =>
  withHarness((h) => {
    const result = runRemote(h, { FAKE_COMPOSE_IDENTITY_MUTATION: mutation });
    assert.equal(result.status, 66, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
  }));

// BRA-045 / EKP-01: the live API was created with a third, root-only, API-only signing override.
// A deploy keeps every host override from the API's config_files label, passed with -f in order.
const SIGNING_OVERRIDE = "services:\n  api:\n    environment:\n      SKILL_REGISTRY_PRIVATE_KEY: synthetic-not-a-key\n";
function hostOverride(h, name = "host/signing-override.yaml", body = SIGNING_OVERRIDE, mode = 0o600) {
  const path = join(h.appRoot, name);
  mkdirSync(dirname(path), { recursive: true });
  // Folders from the app root down are 0755 whatever the runner's umask (the parent check reads them).
  for (let dir = dirname(path); dir.startsWith(h.appRoot); dir = dirname(dir)) chmodSync(dir, 0o755);
  writeFileSync(path, body);
  chmodSync(path, mode);
  return path;
}
// The live place: the protected signing override lies in the root account's home, beside its key. In the test
// root "<parent of the app root>/root-home" plays /root. Folders are 0700 and the file 0600, as root keeps them.
const rootHome = (h) => join(dirname(h.appRoot), "root-home");
const signingBody = (value = randomUUID()) => `services:\n  api:\n    environment:\n      SKILL_REGISTRY_PRIVATE_KEY: ${value}\n`;
// The live file (2026-12-23) is one line of JSON; compose reads it like the indented form.
const jsonBody = (value = randomUUID()) => JSON.stringify({ services: { api: { environment: {
  SKILL_REGISTRY_PRIVATE_KEY: `-----BEGIN SYNTHETIC-----\n${value}\n-----END SYNTHETIC-----\n` } } } });
const FORMS = [["indented", signingBody], ["one line of JSON", jsonBody]];
function rootOverride(h, name = "registry/signing.yaml", body = signingBody(), mode = 0o600) {
  const path = join(rootHome(h), name);
  mkdirSync(dirname(path), { recursive: true });
  for (let dir = dirname(path); dir.startsWith(rootHome(h)); dir = dirname(dir)) chmodSync(dir, 0o700);
  writeFileSync(path, body);
  chmodSync(path, mode);
  return path;
}
// The read-only look before a deploy: the same functions, one answer; a stop names its check. The script comes on stdin, as the deploy sends it.
function runLook(h, overrides = {}, root = h.appRoot) {
  return spawnSync("bash", ["-s", "--", "--look-api-override", root], {
    cwd: ROOT, encoding: "utf8", env: remoteEnvironment(h, overrides), input: readFileSync(SCRIPT),
  });
}
function assertLook(h, overrides, answer) {
  const look = runLook(h, overrides);
  assert.deepEqual([look.status, look.stdout, look.stderr], [0, answer + "\n", ""]);
}
// A second release after RELEASE.
const NEXT = {
  release: "4".repeat(40), previous: RELEASE,
  api: "ghcr.io/kocakkmustafa/braavolabs/api@sha256:" + "4".repeat(64),
  ui: "ghcr.io/kocakkmustafa/braavolabs/ui@sha256:" + "5".repeat(64),
};
const nextEnvironment = (extra = {}) => ({ PREVIOUS_RELEASE_COMMIT: RELEASE, RELEASE_COMMIT: NEXT.release,
  API_IMAGE_REF: NEXT.api, UI_IMAGE_REF: NEXT.ui, PREVIOUS_API_REF: API, PREVIOUS_UI_REF: UI, ...extra });
const readPreviousGood = (h) => JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json"), "utf8"));
function composeCalls(calls) {
  return calls.split("\n").filter((line) => line.startsWith("docker compose "));
}
test("no compose up of the deploy script can follow depends_on to the database container", () => {
  const script = readFileSync(join(ROOT, "scripts/deploy-platform.sh"), "utf8");
  const ups = script.split("\n").filter((line) => /^\s*compose .*\bup -d\b/.test(line));
  assert.ok(ups.length >= 4);
  for (const line of ups) assert.match(line, /up -d --no-deps /, line);
});
function assertOverridesKept(result, extras) {
  const tail = extras.map((path) => `-f ${path}`).join(" ");
  const calls = composeCalls(result.calls).filter((line) => line.includes("compose.digest-override.yaml"));
  assert.ok(calls.some((line) => line.includes(" up -d --no-deps api ui")), "cutover ran");
  assert.ok(calls.some((line) => line.includes(" run --rm --no-deps api")), "migration ran");
  assert.ok(calls.some((line) => line.includes(" config --images")), "prepull listed images");
  assert.ok(calls.some((line) => line.includes(" exec -T postgres ")), "backup ran");
  assert.ok(calls.some((line) => line.endsWith(" up -d --no-deps postgres-backup-offsite postgres-backup")), "backup services started");
  for (const line of calls) {
    assert.ok(line.includes(`/compose.digest-override.yaml ${tail} `), `every compose call keeps the overrides in order: ${line}`);
  }
}

test("deploy keeps the API's host signing override on every compose call and prints only the count", () =>
  withHarness((h) => {
    const signing = hostOverride(h);
    const result = runRemote(h, { FAKE_API_EXTRA_FILES: signing });
    assert.equal(result.status, 0, result.stderr);
    assertOverridesKept(result, [signing]);
    assert.equal(readFileSync(join(h.state, "applied-extra-files"), "utf8"), signing + "\n");
    assert.match(result.stdout, /^deploy-platform: api_compose_files=3$/m);
    assert.ok(!result.stdout.includes("host/") && !result.stderr.includes("host/"), "override path never printed");
    assert.ok(!result.stdout.includes("synthetic-not-a-key") && !result.stderr.includes("synthetic-not-a-key"));
  }));

test("deploy without host overrides keeps the historical two-file compose calls", () =>
  withHarness((h) => {
    const result = runRemote(h);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^deploy-platform: api_compose_files=2$/m);
    assert.equal(readFileSync(join(h.state, "applied-extra-files"), "utf8"), "\n");
    for (const line of composeCalls(result.calls).filter((l) => l.includes("compose.digest-override.yaml"))) {
      assert.equal((line.match(/ -f /g) ?? []).length, 2, line);
    }
  }));

test("deploy keeps several host overrides in their recorded order, and a UI already carrying them", () =>
  withHarness((h) => {
    const second = hostOverride(h, "host/b-later.yml", "services:\n  api:\n    environment:\n      SECOND: x\n", 0o644);
    const first = hostOverride(h, "host/z-first.yaml");
    const extras = `${first},${second}`;
    const result = runRemote(h, { FAKE_API_EXTRA_FILES: extras, FAKE_UI_EXTRA_FILES: extras });
    assert.equal(result.status, 0, result.stderr);
    assertOverridesKept(result, [first, second]);
    assert.match(result.stdout, /^deploy-platform: api_compose_files=4$/m);
  }));

test("a rollback after failed target health recreates with the same host overrides", () =>
  withHarness((h) => {
    const signing = hostOverride(h);
    const result = runRemote(h, { FAKE_API_EXTRA_FILES: signing, FAIL_TARGET_HEALTH: "1" });
    assert.notEqual(result.status, 0);
    const ups = readFileSync(join(h.state, "applied-extra-files"), "utf8").trim().split("\n");
    assert.ok(ups.length >= 2, "cutover and rollback both recreated");
    assert.deepEqual([...new Set(ups)], [signing]);
    assertOverridesKept(result, [signing]);
  }));

// The first live update (2026-12-23) stopped here: the file lies in the root account's home, outside the app root.
for (const [form, body] of FORMS) test(`a signing override in the root account's home (${form}) is kept by a deploy and by the next deploy, and the look passes before both`, () =>
  withHarness((h) => {
    const value = randomUUID();
    const signing = rootOverride(h, undefined, body(value));
    const live = { FAKE_API_EXTRA_FILES: signing };
    assertLook(h, live, "go-on");
    const first = runRemote(h, live);
    assert.equal(first.status, 0, first.stderr);
    assertOverridesKept(first, [signing]);
    assert.match(first.stdout, /^deploy-platform: api_compose_files=3$/m);
    assert.equal(readCurrentTransition(h), "COMMIT_RELEASE:success");
    // From here on the labels are what compose up recorded: API and UI both carry the file.
    assert.equal(readFileSync(join(h.state, "label-extras"), "utf8"), signing);
    writeFileSync(h.log, "");
    assertLook(h, nextEnvironment(), "go-on");
    const second = runRemote(h, nextEnvironment(), NEXT);
    assert.equal(second.status, 0, second.stderr);
    assertOverridesKept(second, [signing]);
    assert.match(second.stdout, /^deploy-platform: api_compose_files=3$/m);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), NEXT.api);
    assert.equal(readPreviousGood(h).release, NEXT.release);
    assert.equal(readPreviousGood(h).previousRelease, RELEASE);
    for (const text of [first.stdout, first.stderr, second.stdout, second.stderr]) {
      assert.ok(!text.includes(value) && !text.includes("root-home") && !text.includes("signing.yaml"), "no value, no path");
    }
  }));

for (const [form, body] of FORMS) test(`the way back keeps the override in the root account's home (${form}), and the next deploy starts from there`, () =>
  withHarness((h) => {
    const signing = rootOverride(h, undefined, body());
    const failed = runRemote(h, { FAKE_API_EXTRA_FILES: signing, FAIL_TARGET_HEALTH: "1" });
    assert.equal(failed.status, 70, failed.stderr);
    assert.equal(readCurrentTransition(h), "ROLLBACK_APPLICATION:restored");
    assert.equal(readFileSync(join(h.state, "applied-extra-files"), "utf8"), `${signing}\n${signing}\n`);
    assertOverridesKept(failed, [signing]);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readPreviousGood(h).release, PREVIOUS_RELEASE);
    writeFileSync(h.log, "");
    const live = nextEnvironment({ PREVIOUS_RELEASE_COMMIT: PREVIOUS_RELEASE, PREVIOUS_API_REF: PREVIOUS_API, PREVIOUS_UI_REF: PREVIOUS_UI });
    assertLook(h, live, "go-on");
    const retry = runRemote(h, live, { ...NEXT, previous: PREVIOUS_RELEASE });
    assert.equal(retry.status, 0, retry.stderr);
    assertOverridesKept(retry, [signing]);
  }));

test("an override in the root account's home and one below the app root are kept together in order", () =>
  withHarness((h) => {
    const signing = rootOverride(h, "deep/er/signing.yml");
    const other = hostOverride(h, "host/other.yaml", "services:\n  api:\n    environment:\n      OTHER: x\n");
    const result = runRemote(h, { FAKE_API_EXTRA_FILES: `${signing},${other}` });
    assert.equal(result.status, 0, result.stderr);
    assertOverridesKept(result, [signing, other]);
  }));

test("the look prints one answer, changes nothing and calls only reading docker commands", () =>
  withHarness((h) => {
    const live = { FAKE_API_EXTRA_FILES: rootOverride(h) };
    const tree = () => [h.appRoot, rootHome(h)].flatMap((root) => [root, ...readdirSync(root, { recursive: true }).map((name) => join(root, name))])
      .map((path) => { const s = lstatSync(path); return [path, s.mode, s.size, s.mtimeMs, s.ctimeMs, s.ino].join(" "); }).sort().join("\n");
    const before = tree();
    assertLook(h, live, "go-on");
    assertLook(h, {}, "go-on");
    assert.equal(tree(), before);
    const calls = readFileSync(h.log, "utf8").split("\n").filter((line) => line.startsWith("docker "));
    assert.ok(calls.some((line) => line.endsWith(`-f ${live.FAKE_API_EXTRA_FILES} config -q`)), "the live files are rendered");
    for (const line of calls) assert.match(line, /^docker (inspect |image inspect |compose .* config -q$)/);
    assertLook(h, { ...live, PREVIOUS_IMAGES_MISSING: "1" }, "stop previous-good");
    assertLook(h, { ...live, FAKE_COMPOSE_IDENTITY_MUTATION: "work-mismatch" }, "stop identity");
    writeFileSync(join(h.state, "active-ui"), UI);
    assertLook(h, live, "stop journal");
    writeFileSync(join(h.state, "active-ui"), PREVIOUS_UI);
    setEnvLines(h, ["SEPARATE_WORKER=perhaps"]);
    assertLook(h, live, "stop worker-mode");
    rmSync(join(h.appRoot, "app/.env"));
    assertLook(h, live, "stop env-file");
    // Outside a test only the production root is accepted.
    assert.equal(runLook(h, { ...live, DEPLOY_HERMETIC_TEST: "" }).stdout, "stop app-root\n");
    assert.equal(runLook(h, live, "").stdout, "stop env-file\n");
  }));

test("the look names every reason at once, each once, while a deploy ends at the first and cannot be told to go on", () =>
  withHarness((h) => {
    const bad = rootOverride(h, undefined, "services:\n  api:\n    environment:\n      A: a$PART\n      NODE_OPTIONS: x\n      B: ${DATABASE_URL}\n    volumes:\n      - /etc:/etc\n", 0o640);
    chmodSync(rootHome(h), 0o750);
    const live = { FAKE_API_EXTRA_FILES: bad, FAKE_RENDER_FAIL: "1" };
    assertLook(h, live, "stop owner parent shape-key shape-section shape-line database-url dollar");
    // A refused file is read by these checks only, never by compose, which would follow what it names.
    assert.doesNotMatch(readFileSync(h.log, "utf8"), /docker compose /);
    assertLook(h, { FAKE_API_EXTRA_FILES: hostOverride(h), FAKE_RENDER_FAIL: "1" }, "stop render");
    writeFileSync(h.log, "");
    // Two files, one good and one of another place, and a UI that carries another list.
    const good = hostOverride(h);
    const away = join(h.root, "elsewhere.yaml"); writeFileSync(away, SIGNING_OVERRIDE); chmodSync(away, 0o600);
    assertLook(h, { FAKE_API_EXTRA_FILES: `${away},${good}`, FAKE_UI_EXTRA_FILES: good }, "stop ui-mismatch place");
    assertLook(h, { FAKE_API_EXTRA_FILES: away }, "stop place");
    assert.doesNotMatch(readFileSync(h.log, "utf8"), /docker compose /);
    // A noted refusal never hides a later step, and a step behind it is named as well.
    writeFileSync(join(h.state, "active-ui"), UI);
    assertLook(h, { FAKE_API_EXTRA_FILES: away }, "stop place journal");
    writeFileSync(join(h.state, "active-ui"), PREVIOUS_UI);
    for (const extra of [{}, { look_mode: "1", LOOK_MODE: "1" }]) {
      writeFileSync(h.log, "");
      const result = runRemote(h, { ...live, ...extra });
      assert.equal(result.status, 66, result.stderr);
      assert.deepEqual(result.stderr.match(/check=[a-z-]+/g), ["check=owner"], "one refusal, the first");
      assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    }
    const script = readFileSync(SCRIPT, "utf8");
    assert.deepEqual(script.match(/^\s*look_mode=.*$/gm), ["look_mode=0", "  look_mode=1"]);
    assert.ok(script.indexOf("\n  look_mode=1\n") > script.indexOf("\nlook_api_override() {\n") && script.indexOf("\n  look_mode=1\n") < script.indexOf("\nfile_mode() {\n"));
    assert.equal(script.split("look_api_override ").length, 2, "started from one place only");
  }));

for (const mutation of ["root-compose", "root-digest"]) test(`the release's own files never come from the root account's home (${mutation})`, () =>
  withHarness((h) => {
    rootOverride(h, "registry/compose.prod.yaml"); rootOverride(h, "registry/compose.digest-override.yaml");
    assertLook(h, { FAKE_COMPOSE_IDENTITY_MUTATION: mutation }, "stop identity");
    const result = runRemote(h, { FAKE_COMPOSE_IDENTITY_MUTATION: mutation });
    assert.equal(result.status, 66, result.stderr);
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
  }));

test("the root account's home needs root-only rights on the file and on every folder up to it, each bit alone", () =>
  withHarness((h) => {
    const path = rootOverride(h, "registry/deep/signing.yaml");
    const uid = process.getuid();
    const verify = (env = {}) => runHealth(h, env, `app_root="${h.appRoot}"; verify_api_overrides "${path}" && printf ok`);
    assert.equal(verify().stdout, "ok");
    assert.match(verify({ DEPLOY_TEST_ROOT_UID: String(uid + 1) }).stderr, /check=owner$/m);
    const places = [[path, 0o600, "owner"], ...["registry/deep", "registry", ""].map((dir) => [join(rootHome(h), dir), 0o700, "parent"])];
    for (const [place, mode, check] of places) {
      for (const bit of [0o040, 0o020, 0o010, 0o004, 0o002, 0o001]) {
        chmodSync(place, mode | bit);
        const result = verify();
        assert.equal(result.stdout, "", `${check} ${bit.toString(8)}`);
        assert.match(result.stderr, new RegExp(`check=${check}$`, "m"));
      }
      chmodSync(place, mode);
    }
    assert.equal(verify().stdout, "ok");
    assert.equal(runHealth(h, {}, `override_root_only "${dirname(path)}" d ${uid}`).status, 0);
    assert.equal(runHealth(h, {}, `override_root_only "${dirname(path)}" d ${uid + 1}`).status, 1, "a folder of another owner");
  }));

test("on the server the root account's home is /root, the owner is root, and only a test root may change either", () => {
  const body = readFileSync(SCRIPT, "utf8").match(/\nverify_api_overrides\(\) \{\n([\s\S]*?)\n\}\n/)[1];
  assert.match(body, / owner_uid=0 /);
  assert.match(body, /^ {2}local secret_root=\/root base base_real$/m);
  assert.equal(body.match(/owner_uid=/g).length, 2);
  assert.equal(body.match(/secret_root=/g).length, 2);
  assert.match(body, /\n {2}if test "\$\{DEPLOY_HERMETIC_TEST:-0\}" = 1 && test "\$app_root" != \/opt\/braavolabs; then\n {4}owner_uid=[^\n]*; secret_root=[^\n]*\n {2}fi\n/);
});

test("the JSON form is accepted with spaces, several variables and the plain escapes, and says the same as JSON.parse", () =>
  withHarness((h) => {
    for (const text of [jsonBody(), jsonBody("k".repeat(6000)), jsonBody() + "\n", ' { "services" : { "api" : { "environment" : { "A" : "b" , "C_1":"" } } } } ',
      '{"services": {"api": {"environment": {"A": "q\\"q", "B": "s\\\\", "C": "t\\tn\\nr\\r"}}}}', '{"services":{"api":{"environment":{"A":"}}}}","B":"\\\\\\"}{"}}}}']) {
      const path = rootOverride(h, undefined, text);
      const result = runHealth(h, {}, `app_root="${h.appRoot}"; verify_api_overrides "${path}" && printf ok`);
      assert.deepEqual([result.stdout, result.stderr], ["ok", ""], text);
      const parsed = JSON.parse(text);
      assert.deepEqual([Object.keys(parsed), Object.keys(parsed.services), Object.keys(parsed.services.api)], [["services"], ["api"], ["environment"]]);
      for (const value of Object.values(parsed.services.api.environment)) assert.equal(typeof value, "string");
    }
  }));

test("a dollar sign in the root account's home is only a doubled one or a braced name", () =>
  withHarness((h) => {
    const verify = (value) => {
      const path = rootOverride(h, undefined, "# made for $5\n" + signingBody(value));
      return runHealth(h, {}, `app_root="${h.appRoot}"; verify_api_overrides "${path}" && printf ok`);
    };
    for (const value of ["a$$b", "${OTHER_NAME}", "${OTHER_NAME:-}", "|\n        a$$b", '"a\\nb"']) assert.equal(verify(value).stdout, "ok", value);
    for (const value of ["a$PART-x", "a$", "a$$$PART", "a${part}", "${NAME:?text}", "${A:-$B}", "|\n        a$PART", "|\n        # a$PART", "|\n       # a$PART", '"a\n      # b$PART\n      OTHER: c"', '"a\\x24PART"', '"a\\u0024PART"']) {
      const result = verify(value);
      assert.deepEqual([result.stdout, result.stderr.trim()], ["", "deploy-platform: host override refused check=dollar"], value);
    }
  }));

for (const [name, check, setup] of [
  ["a root-home override with a bare dollar sign", "dollar", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined, signingBody("a$PART-x")) })],
  ["a root-home override in JSON with a bare dollar sign", "dollar", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined, jsonBody("a$PART-x")) })],
  ["a root-home override in JSON reading DATABASE_URL", "database-url", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined, jsonBody("${DATABASE_URL}")) })],
  ["a root-home override of another owner", "owner", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h), DEPLOY_TEST_ROOT_UID: String(process.getuid() + 1) })],
  ["a root-home override its group may read", "owner", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined, undefined, 0o640) })],
  ["a root home others may enter", "parent", (h) => {
    const path = rootOverride(h); chmodSync(rootHome(h), 0o701); return { FAKE_API_EXTRA_FILES: path }; }],
  ["a symlink in the root home", "file", (h) => {
    const link = join(rootHome(h), "registry/link.yaml"); symlinkSync(rootOverride(h), link); return { FAKE_API_EXTRA_FILES: link }; }],
  ["a root-home override below a symlinked folder", "parent", (h) => {
    rootOverride(h); symlinkSync(join(rootHome(h), "registry"), join(rootHome(h), "linked"));
    return { FAKE_API_EXTRA_FILES: join(rootHome(h), "linked/signing.yaml") }; }],
  ["a root home that is itself a symlink", "parent", (h) => {
    const path = rootOverride(h); renameSync(rootHome(h), rootHome(h) + "-real"); symlinkSync(rootHome(h) + "-real", rootHome(h));
    return { FAKE_API_EXTRA_FILES: path }; }],
  ["a duplicate root-home override", "duplicate", (h) => { const p = rootOverride(h); return { FAKE_API_EXTRA_FILES: `${p},${p}` }; }],
  ["a missing root-home override", "file", (h) => { rootOverride(h); return { FAKE_API_EXTRA_FILES: join(rootHome(h), "registry/none.yaml") }; }],
  ["a root-home override setting DATABASE_URL", "shape-key", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined,
    "services:\n  api:\n    environment:\n      DATABASE_URL: x\n") })],
  ["a root-home override reading DATABASE_URL", "database-url", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined,
    "services:\n  api:\n    environment:\n      OTHER: ${DATABASE_URL}\n") })],
  ["a root-home override with a volume", "shape-section", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined,
    signingBody() + "    volumes:\n      - /etc:/etc\n") })],
  ["a root-home file that is not yaml", "path", (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, "registry/signing.env") })],
  ["a traversal out of the root home", "path", (h) => { rootOverride(h); hostOverride(h);
    return { FAKE_API_EXTRA_FILES: join(rootHome(h), "registry") + "/../../braavolabs/host/signing-override.yaml" }; }],
  ["a neighbour whose name begins like the root home", "place", (h) => {
    mkdirSync(rootHome(h) + "2", { mode: 0o700 }); const path = rootHome(h) + "2/x.yaml";
    writeFileSync(path, signingBody(), { mode: 0o600 }); return { FAKE_API_EXTRA_FILES: path }; }],
  ["a UI with a root-home override the API lacks", "ui-mismatch", (h) => ({ FAKE_UI_EXTRA_FILES: rootOverride(h) })],
  ["a UI with different overrides", "ui-mismatch", (h) => {
    const a = hostOverride(h, "host/a.yaml"); const b = hostOverride(h, "host/b.yaml");
    return { FAKE_API_EXTRA_FILES: a, FAKE_UI_EXTRA_FILES: b };
  }],
  ["a UI with overrides the API lacks", "ui-mismatch", (h) => ({ FAKE_UI_EXTRA_FILES: hostOverride(h) })],
  ["a missing override", "file", (h) => ({ FAKE_API_EXTRA_FILES: join(h.appRoot, "host/missing.yaml") })],
  ["an override outside the app root", "place", (h) => {
    const path = join(h.root, "elsewhere.yaml"); writeFileSync(path, SIGNING_OVERRIDE); chmodSync(path, 0o600);
    return { FAKE_API_EXTRA_FILES: path };
  }],
  ["an override inside a release directory", "path", (h) => ({
    FAKE_API_EXTRA_FILES: hostOverride(h, `releases/${PREVIOUS_RELEASE}/extra.yaml`) })],
  ["an override inside the deploy user's incoming directory", "path", (h) => ({
    FAKE_API_EXTRA_FILES: hostOverride(h, "incoming/extra.yaml") })],
  ["a symlinked override", "file", (h) => {
    const real = hostOverride(h, "host/real.yaml");
    const link = join(h.appRoot, "host/link.yaml"); symlinkSync(real, link);
    return { FAKE_API_EXTRA_FILES: link };
  }],
  ["an override below a symlinked directory", "parent", (h) => {
    hostOverride(h, "host/real.yaml");
    symlinkSync(join(h.appRoot, "host"), join(h.appRoot, "linked"));
    return { FAKE_API_EXTRA_FILES: join(h.appRoot, "linked/real.yaml") };
  }],
  ["an override in a group-writable folder", "parent", (h) => {
    const path = hostOverride(h, "host/deep/signing.yaml"); chmodSync(join(h.appRoot, "host"), 0o775);
    return { FAKE_API_EXTRA_FILES: path };
  }],
  ["a group-writable override", "owner", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, undefined, undefined, 0o620) })],
  ["an other-writable override", "owner", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, undefined, undefined, 0o602) })],
  ["a directory", "file", (h) => { mkdirSync(join(h.appRoot, "host/dir.yaml"), { recursive: true });
    return { FAKE_API_EXTRA_FILES: join(h.appRoot, "host/dir.yaml") }; }],
  ["a duplicate override", "duplicate", (h) => { const p = hostOverride(h); return { FAKE_API_EXTRA_FILES: `${p},${p}` }; }],
  ["an override that sets an image", "shape-section", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/image.yaml",
    "services:\n  api:\n    image: ghcr.io/kocakkmustafa/braavolabs/api@sha256:" + "e".repeat(64) + "\n") })],
  ["an override that sets an image in flow style", "shape-service", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/flow.yaml",
    "services:\n  api: {image: x}\n") })],
  ["an override with env_file", "shape-section", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/envfile.yaml",
    "services:\n  api:\n    env_file: /etc/other.env\n    environment:\n      A: b\n") })],
  ["an override with include", "shape-top", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/include.yaml",
    "include:\n  - /etc/other.yaml\n" + SIGNING_OVERRIDE) })],
  ["an override touching postgres", "shape-section", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/pg.yaml",
    SIGNING_OVERRIDE + "  postgres:\n    environment:\n      A: b\n") })],
  ["an override using a YAML alias", "shape-value", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/alias.yaml",
    "services:\n  api:\n    environment:\n      A: *other\n") })],
  ["an override with no variable", "shape-empty", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/empty.yaml",
    "services:\n  api:\n    environment:\n") })],
  ["an override setting DATABASE_URL", "shape-key", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/db.yaml",
    "services:\n  api:\n    environment:\n      DATABASE_URL: postgresql://synthetic\n") })],
  ["an override taking the API off the queue", "shape-key", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/worker.yaml",
    "services:\n  api:\n    environment:\n      RUN_WORKER_ENABLED: \"false\"\n") })],
  ["an override setting NODE_OPTIONS", "shape-key", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/node.yaml",
    "services:\n  api:\n    environment:\n      - NODE_OPTIONS=--require=/x\n") })],
  ...[["in JSON with a second service", "json-frame", '{"services":{"ui":{"environment":{"A":"b"}}}}'], ["in JSON with a name first", "json-frame", '{"name":"x","services":{"api":{"environment":{"A":"b"}}}}'],
    ["in JSON with an image first", "json-frame", '{"services":{"api":{"image":"x","environment":{"A":"b"}}}}'], ["in JSON with an image behind", "json-tail", '{"services":{"api":{"environment":{"A":"b"},"image":"x"}}}'],
    ["in JSON with a volume beside", "json-tail", '{"services":{"api":{"environment":{"A":"b"}}},"volumes":{}}'], ["in JSON with a bracket too few", "json-tail", '{"services":{"api":{"environment":{"A":"b"}}}'],
    ["in JSON with text behind", "json-tail", '{"services":{"api":{"environment":{"A":"b"}}}} x'], ["in JSON with a list", "json-list", '{"services":{"api":{"environment":["A=b"]}}}'],
    ["in JSON without a variable", "json-pair", '{"services":{"api":{"environment":{}}}}'], ["in JSON with a number", "json-pair", '{"services":{"api":{"environment":{"A":1}}}}'],
    ["in JSON with an object as value", "json-pair", '{"services":{"api":{"environment":{"A":{"B":"c"}}}}}'], ["in JSON with a name in small letters", "json-pair", '{"services":{"api":{"environment":{"a":"b"}}}}'],
    ["in JSON with another escape", "json-pair", '{"services":{"api":{"environment":{"A":"\\u0041"}}}}'], ["in JSON with an escape YAML does not know", "json-pair", '{"services":{"api":{"environment":{"A":"a\\/b"}}}}'], ["in JSON with a tab in a value", "json-pair", '{"services":{"api":{"environment":{"A":"b\tc"}}}}'],
    ["in JSON with a comma at the end", "json-pair", '{"services":{"api":{"environment":{"A":"b",}}}}'], ["in JSON over two lines", "json-line", '{"services":{"api":{"environment":{"A":"b"}}}}\n{}\n'],
    ["in JSON setting DATABASE_URL", "key", '{"services":{"api":{"environment":{"A":"b","DATABASE_URL":"x"}}}}'], ["in JSON setting NODE_OPTIONS", "key", '{"services":{"api":{"environment":{"NODE_OPTIONS":"x"}}}}'],
    ["in JSON taking the API off the queue", "key", '{"services":{"api":{"environment":{"RUN_WORKER_ENABLED":"false"}}}}'],
    ...["\u0085", "\u2028", "\u2029"].flatMap((end) => [
      [`in JSON with a comment that hides a line behind U+${end.codePointAt(0).toString(16)}`, "cr", `${jsonBody()}\n# a${end}---${end}{"services":{"postgres":{"image":"x"}}}\n`],
      [`with a comment that hides a line behind U+${end.codePointAt(0).toString(16)}`, "cr", `# a${end}name: x\n${signingBody()}`]]),
    ["with quoted names", "json", '"services":\n  "api":\n'],
    ["indented by four", "indent", "services:\n    api:\n        environment:\n            A: b\n"], ["with line ends of Windows", "cr", SIGNING_OVERRIDE.replaceAll("\n", "\r\n")],
    ["with a name in small letters", "line", "services:\n  api:\n    environment:\n      small: b\n"], ["with a quoted variable name", "line", 'services:\n  api:\n    environment:\n      "A": b\n'],
    ["with a second service first", "service", "services:\n  ui:\n    environment:\n      A: b\n"], ["with a version line", "top", 'version: "3"\n' + SIGNING_OVERRIDE],
  ].map(([name, word, body]) => [`a root-home override ${name}`, `shape-${word}`, (h) => ({ FAKE_API_EXTRA_FILES: rootOverride(h, undefined, body) })]),
  ["an override reading DATABASE_URL", "database-url", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/dbref.yaml",
    "services:\n  api:\n    environment:\n      OTHER: ${DATABASE_URL}\n") })],
  ["a non-yaml override", "path", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h, "host/override.env") })],
  ["a traversal path", "path", (h) => { hostOverride(h); return { FAKE_API_EXTRA_FILES: join(h.appRoot, "host") + "/../host/signing-override.yaml" }; }],
  ["an empty list entry", "label", (h) => ({ FAKE_API_EXTRA_FILES: `${hostOverride(h)},` })],
  ["a release pair with a trailing comma", "label", () => ({ FAKE_COMPOSE_IDENTITY_MUTATION: "trailing-comma" })],
  ["seven overrides", "count", (h) => ({ FAKE_API_EXTRA_FILES: Array.from({ length: 7 }, (_, i) => hostOverride(h, `host/o${i}.yaml`)).join(",") })],
  ["overrides that no longer render", "render", (h) => ({ FAKE_API_EXTRA_FILES: hostOverride(h), FAKE_RENDER_FAIL: "1" })],
]) test(`host overrides deny ${name} before migration or cutover`, () =>
  withHarness((h) => {
    const live = setup(h);
    const look = runLook(h, live);
    assert.deepEqual([look.status, look.stderr], [0, ""]);
    assert.match(look.stdout, /^stop( [a-z]+(-[a-z]+)*)+\n$/);
    assert.ok(look.stdout.trim().split(" ").includes(check), look.stdout);
    const result = runRemote(h, live);
    assert.ok(!result.stdout.includes("root-home") && !result.stderr.includes("root-home"), "no root path printed");
    assert.equal(result.status, 66, result.stderr);
    assert.match(result.stderr, new RegExp(`^deploy-platform: host override refused check=${check}$`, "m"));
    assert.doesNotMatch(result.stdout, /api_compose_files=/);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
    assert.ok(!result.stdout.includes(h.appRoot) && !result.stderr.includes(h.appRoot), "no path printed");
  }));

test("host override shape accepts list form, block scalars and comments, and is rendered before any write", () =>
  withHarness((h) => {
    const path = hostOverride(h, "host/shapes.yaml", [
      "# protected signing override", "services:", "  api:", "    environment:",
      "      SKILL_REGISTRY_PRIVATE_KEY: |", "        -----BEGIN SYNTHETIC-----", "        abc", "",
      "        -----END SYNTHETIC-----", "      QUOTED: \"x: y\"  # comment", "",
    ].join("\n"));
    const list = hostOverride(h, "host/list.yml", "services:\n  api:\n    environment:\n      - LISTED=value\n");
    const result = runRemote(h, { FAKE_API_EXTRA_FILES: `${path},${list}` });
    assert.equal(result.status, 0, result.stderr);
    assertOverridesKept(result, [path, list]);
    assert.match(result.calls, new RegExp(`docker compose .*compose\\.digest-override\\.yaml -f ${path} -f ${list} config -q`));
  }));

for (const [name, mutate] of [
  ["absent journal", (h, root) => rmSync(join(root, "release.json"))],
  ["mismatched journal release", (h, root) => {
    const path = join(root, "release.json");
    const journal = JSON.parse(readFileSync(path, "utf8"));
    journal.release = ROLLBACK_RELEASE;
    writeFileSync(path, JSON.stringify(journal) + "\n");
  }],
  ["untrusted journal state", (h, root) => {
    const path = join(root, "release.json");
    const journal = JSON.parse(readFileSync(path, "utf8"));
    journal.state = "CUTOVER";
    writeFileSync(path, JSON.stringify(journal) + "\n");
  }],
  ["mismatched journal digest", (h, root) => {
    const path = join(root, "release.json");
    const journal = JSON.parse(readFileSync(path, "utf8"));
    journal.api = API;
    writeFileSync(path, JSON.stringify(journal) + "\n");
  }],
  ["symlinked override escape", (h, root) => {
    const escape = join(h.root, "escape.override.yaml");
    writeFileSync(escape, "services: {}\n");
    rmSync(join(root, "compose.digest-override.yaml"));
    symlinkSync(escape, join(root, "compose.digest-override.yaml"));
  }],
  ["symlinked compose-file escape", (h, root) => {
    const escape = join(h.root, "escape.compose.yaml");
    writeFileSync(escape, "services: {}\n");
    rmSync(join(root, "input/ENV/compose.prod.yaml"));
    symlinkSync(escape, join(root, "input/ENV/compose.prod.yaml"));
  }],
]) test(`compose identity denies ${name} before migration or cutover`, () =>
  withHarness((h) => {
    const root = join(h.appRoot, "releases", PREVIOUS_RELEASE);
    mutate(h, root);
    const result = runRemote(h);
    assert.equal(result.status, 66, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
  }));

test("candidate identity denies an active API outside its journal digest pair", () =>
  withHarness((h) => {
    seedCommitRestartState(h, { state: "CUTOVER", result: "pending" });
    writeFileSync(join(h.state, "active-api"),
      `ghcr.io/kocakkmustafa/braavolabs/api@sha256:${"f".repeat(64)}`);
    const result = runRemote(h);
    assert.equal(result.status, 66, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
  }));

test("candidate identity denies an impossible durable transition result", () =>
  withHarness((h) => {
    seedCommitRestartState(h, { state: "CUTOVER", result: "success" });
    const result = runRemote(h);
    assert.equal(result.status, 66, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps api ui|curl /);
  }));

for (const [name, env, status] of [
  ["target health", { FAIL_TARGET_HEALTH: "1" }, 70],
  ["rollback health", { FAIL_TARGET_HEALTH: "1", FAIL_ROLLBACK_HEALTH: "1" }, 71],
  ["digest mismatch", { FAKE_DIGEST_MISMATCH: "api" }, 70],
]) test(`${name} derives rollback from real state`, () => withHarness((h) => {
  const result = runRemote(h, env);
  assert.equal(result.status, status);
  if (status === 70) {
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
  }
  assertNoExternalNetwork(h);
}));

test("default-deny network primitive records and rejects an unapproved destination", () =>
  withHarness((h) => {
    const result = spawnSync(join(h.bin, "curl"), ["https://provider.example.invalid/"], {
      encoding: "utf8", env: remoteEnvironment(h),
    });
    assert.equal(result.status, 97);
    const entry = JSON.parse(readFileSync(join(h.state, "network-attempts.jsonl"), "utf8").trim());
    assert.deepEqual(entry, {
      primitive: "curl", url: "https://provider.example.invalid/",
      policy: "denied", socketOpened: false,
    });
  }));

for (const [name, env, expectedStatus] of [
  ["initial cutover failure", { FAIL_INITIAL_CUTOVER: "1" }, 69],
  ["partial API cutover failure", { FAIL_PARTIAL_CUTOVER: "1" }, 69],
  ["partial UI cutover failure", { FAIL_PARTIAL_UI_CUTOVER: "1" }, 69],
  ["complete cutover then target-health failure", { FAIL_TARGET_HEALTH: "1" }, 70],
]) test(`${name} restores from the generated previous-digest override`, () =>
  withHarness((h) => {
    const result = runRemote(h, env);
    assert.equal(result.status, expectedStatus);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
    assert.equal(readTransitions(h).some((entry) =>
      entry.state === "ROLLBACK_APPLICATION" && entry.result === "restored"), true);
    assertNoExternalNetwork(h);
  }));

for (const [state, seed] of [
  ["previous/previous", [PREVIOUS_API, PREVIOUS_UI]],
  ["candidate/previous", [API, PREVIOUS_UI]],
  ["previous/candidate", [PREVIOUS_API, UI]],
  ["candidate/candidate", [API, UI]],
]) test(`rollback override restores both digests from state ${state}`, () =>
  withHarness((h) => {
    writeFileSync(join(h.state, "active-api"), seed[0]);
    writeFileSync(join(h.state, "active-ui"), seed[1]);
    const override = join(h.root, "rollback.override.yaml");
    writeFileSync(override, `services:\n  api:\n    image: ${PREVIOUS_API}\n  ui:\n    image: ${PREVIOUS_UI}\n`);
    const result = spawnSync(join(h.bin, "docker"), [
      "compose", "-f", override, "up", "-d", "--no-deps", "api", "ui",
    ], { encoding: "utf8", env: remoteEnvironment(h) });
    assert.equal(result.status, 0);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
  }));

for (const [state, seed] of [
  ["candidate API / previous UI", [API, PREVIOUS_UI]],
  ["previous API / candidate UI", [PREVIOUS_API, UI]],
  ["candidate API / candidate UI without success", [API, UI]],
]) test(`real remote restart restores durable previous-good from ${state}`, () =>
  withHarness((h) => {
    seedCommitRestartState(h, { state: "CUTOVER", result: "pending" });
    writeFileSync(join(h.state, "active-api"), seed[0]);
    writeFileSync(join(h.state, "active-ui"), seed[1]);
    const result = runRemote(h);
    assert.equal(result.status, 66);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
  }));

test("real remote restart reports 71 when durable recovery health fails", () =>
  withHarness((h) => {
    seedCommitRestartState(h, { state: "CUTOVER", result: "pending" });
    writeFileSync(join(h.state, "active-api"), API);
    writeFileSync(join(h.state, "active-ui"), PREVIOUS_UI);
    const result = runRemote(h, { FAIL_ROLLBACK_HEALTH: "1" });
    assert.equal(result.status, 71);
  }));

test("resumed release rejects tampered staged bytes before migration health or rollback", () =>
  withHarness((h) => {
    assert.equal(runRemote(h).status, 0);
    const staged = join(h.appRoot, "releases", RELEASE, "input", "ENV", "compose.prod.yaml");
    writeFileSync(staged, "services:\n  api:\n    image: tampered\n");
    const before = readFileSync(h.log, "utf8").split("\n").length;
    const result = runRemote(h);
    assert.equal(result.status, 67);
    assert.doesNotMatch(result.calls.split("\n").slice(before).join("\n"),
      /migrate|curl|up -d|ROLLBACK_APPLICATION/);
  }));

for (const [name, gitDiff] of [
  ["deleted migration", "D\\tpackages/db/prisma/migrations/20200101000000_old/migration.sql\\n"],
  ["renamed migration", "R100\\tpackages/db/prisma/migrations/old/migration.sql\\tpackages/db/prisma/migrations/new/migration.sql\\n"],
]) test(`${name} fails locally before ssh staging`, () => withHarness((h) => {
  const result = runDeploy(h, { FAKE_GIT_DIFF: gitDiff });
  assert.equal(result.status, 68);
  assert.doesNotMatch(result.calls, /sudo install -d|rsync|--remote/);
}));

test("unmanifested staged migration fails exact membership before migration", () =>
  withHarness((h) => {
    const incoming = buildIncoming(h);
    writeFileSync(join(incoming, "packages/db/prisma/migrations/unmanifested.sql"), "SELECT 1;\n");
    const result = spawnSync("bash", [SCRIPT, "--remote", RELEASE, API, UI, h.appRoot, incoming], {
      cwd: ROOT, encoding: "utf8", env: remoteEnvironment(h),
    });
    assert.equal(result.status, 67);
    assert.doesNotMatch(readFileSync(h.log, "utf8"), /migrate|up -d/);
  }));

test("idempotent tuple proves candidate digests migration no-op and health", () => withHarness((h) => {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  const result = runRemote(h);
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
  assert.doesNotMatch(result.calls, /up -d --no-deps api ui/);
}));

test("predeploy backup runs before migration and logs only size and sha256", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0);
  const dump = result.calls.indexOf("pg_dump --no-owner --no-acl -U aicos -d aicos_prod");
  const migrate = result.calls.indexOf("run --rm --no-deps api");
  assert.ok(dump >= 0 && migrate > dump, "pg_dump must precede migration");
  const dir = join(h.appRoot, "predeploy-backups");
  const files = readdirSync(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], new RegExp(`^predeploy-${RELEASE}-.*\\.sql\\.gz$`));
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, files[0])).mode & 0o777, 0o600);
  const size = statSync(join(dir, files[0])).size;
  const line = result.stdout.split("\n").find((l) => l.startsWith("predeploy backup:"));
  assert.equal(line, `predeploy backup: size_mib=${Math.floor(size / 1048576)} sha256=${sha256File(join(dir, files[0]))} first_of_release=yes`);
  assert.doesNotMatch(result.stdout, /size_bytes/);
  assert.equal(result.stdout.includes(files[0]), false);
  assert.equal(result.stdout.includes(dir), false);
  assert.equal(existsSync(join(h.appRoot, "releases", RELEASE, "input", "predeploy-backups")), false);
  assertNoExternalNetwork(h);
}));

for (const [name, primitiveName, reason] of [
  ["pg_dump failure", "pg_dump", "dump"],
  ["gzip integrity failure", "gzip-test", "gzip"],
  ["too-small dump", "pg_dump-tiny", "size"],
]) test(`${name} stops deploy with 73 before migration and cutover`, () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: primitiveName });
  assert.equal(result.status, 73);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /run --rm --no-deps api|up -d --no-deps api ui|curl /);
  assert.deepEqual(result.stdout.split("\n").filter((l) => l.startsWith("predeploy backup:")),
    [`predeploy backup: failed reason=${reason}`]);
  assert.doesNotMatch(result.stdout, /size_mib|sha256=/);
  assert.deepEqual(readdirSync(join(h.appRoot, "predeploy-backups")), []);
  const last = readTransitions(h).at(-1);
  assert.equal(last.state, "MIGRATE_CANDIDATE");
  assert.equal(last.result, "rejected");
  assert.equal(last.migration, "backup-failed");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
}));

test("predeploy backup retention keeps the newest three dumps", () => withHarness((h) => {
  const dir = join(h.appRoot, "predeploy-backups");
  mkdirSync(dir, { recursive: true });
  for (let i = 1; i <= 4; i += 1) {
    const file = join(dir, backupName(HEX_A, `20260101T00000${i}Z`));
    writeFileSync(file, "old");
    const when = new Date(2026, 0, 1, 0, 0, i);
    utimesSync(file, when, when);
  }
  writeFileSync(join(dir, "keep-me.txt"), "unrelated");
  assert.equal(runRemote(h).status, 0);
  const names = readdirSync(dir).sort();
  assert.equal(names.filter((n) => n.startsWith("predeploy-")).length, 3);
  assert.ok(names.includes("keep-me.txt"));
  assert.ok(!names.includes(backupName(HEX_A, "20260101T000001Z")));
  assert.ok(!names.includes(backupName(HEX_A, "20260101T000002Z")));
}));

test("resume path reuses the release's verified fresh-path backup instead of dumping a migrated database", () => withHarness((h) => {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  const dir = join(h.appRoot, "predeploy-backups");
  mkdirSync(dir, { recursive: true });
  const existing = join(dir, `predeploy-${RELEASE}-20260101T000000Z.sql.gz`);
  writeFileSync(existing, gzipSync(randomBytes(4096)));
  const result = runRemote(h);
  assert.equal(result.status, 0);
  assert.doesNotMatch(result.calls, /pg_dump --no-owner/);
  assert.match(result.stdout, /^predeploy backup: size_mib=\d+ sha256=[0-9a-f]{64} reused=yes$/m);
  assert.doesNotMatch(result.stdout, /predeploy-|\.sql\.gz/);
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("predeploy-")).length, 1);
  assert.match(result.calls, /run --rm --no-deps api/);
}));

test("T1: fresh path takes a NEW dump even when this release has a verified 1 h old backup", () => withHarness((h) => {
  const dir = backupDir(h);
  const existing = join(dir, backupName(RELEASE, "20260101T000000Z"));
  writeFileSync(existing, gzipSync(randomBytes(4096)));
  setAge(existing, 1);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /pg_dump --no-owner/);
  assert.doesNotMatch(result.stdout, /reused=/);
  assert.match(result.stdout, /^predeploy backup: size_mib=\d+ sha256=[0-9a-f]{64} first_of_release=no$/m);
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("predeploy-")).length, 2);
  assert.ok(existsSync(existing));
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
}));

test("S2: a backup older than 24 h is not reused; a new one is taken", () => withHarness((h) => {
  const dir = backupDir(h);
  const existing = join(dir, backupName(RELEASE, "20260101T000000Z"));
  writeFileSync(existing, gzipSync(randomBytes(4096)));
  setAge(existing, 30);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /pg_dump --no-owner/);
  assert.doesNotMatch(result.stdout, /reused=yes/);
  assert.equal(readdirSync(dir).filter((n) => n.startsWith("predeploy-")).length, 2);
}));

const releaseDumps = (dir, stamps, { corruptFirst = false } = {}) => stamps.map((st, i) => {
  const name = backupName(RELEASE, st);
  writeFileSync(join(dir, name), corruptFirst && i === 0 ? randomBytes(4096) : gzipSync(randomBytes(4096)));
  return name;
});
const otherDumps = (dir, stamps) => stamps.map((st) => {
  const name = backupName(HEX_A, st);
  writeFileSync(join(dir, name), gzipSync(randomBytes(4096)));
  return name;
});
const newDumps = (dir, before) => readdirSync(dir).filter((n) => /^predeploy-[0-9a-f]{40}-\d{8}T\d{6}Z\.sql\.gz$/.test(n) && !before.includes(n));

test("T2: retention keeps the newest three plus this release's oldest verified dump (exact list)", () => withHarness((h) => {
  const dir = backupDir(h);
  const mine = releaseDumps(dir, ["20250101T000001Z", "20250101T000002Z", "20250101T000003Z", "20250101T000004Z"]);
  const other = otherDumps(dir, ["20260101T000001Z", "20260101T000002Z"]);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const fresh = newDumps(dir, [...mine, ...other]);
  assert.equal(fresh.length, 1);
  assert.deepEqual(readdirSync(dir).sort(), [mine[0], other[0], other[1], fresh[0]].sort());
  assert.match(result.stdout, /first_of_release=no$/m);
}));

test("T2: a corrupt oldest dump is not protected; the next verified one is", () => withHarness((h) => {
  const dir = backupDir(h);
  const mine = releaseDumps(dir, ["20250101T000001Z", "20250101T000002Z", "20250101T000003Z", "20250101T000004Z"], { corruptFirst: true });
  const other = otherDumps(dir, ["20260101T000001Z", "20260101T000002Z"]);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const fresh = newDumps(dir, [...mine, ...other]);
  assert.deepEqual(readdirSync(dir).sort(), [mine[1], other[0], other[1], fresh[0]].sort());
}));

test("T2: the dump taken in this run is never deleted and four files is the worst case", () => withHarness((h) => {
  const dir = backupDir(h);
  const mine = releaseDumps(dir, ["20250101T000001Z", "20250101T000002Z"]);
  const other = otherDumps(dir, ["20260101T000001Z", "20260101T000002Z", "20260101T000003Z"]);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const fresh = newDumps(dir, [...mine, ...other]);
  assert.equal(fresh.length, 1);
  const left = readdirSync(dir).filter((n) => n.startsWith("predeploy-"));
  assert.equal(left.length, 4);
  assert.ok(left.includes(fresh[0]) && left.includes(mine[0]));
}));

test("T3: first_of_release=yes when this release has no verified backup (other release / corrupt / tiny do not count)", () => withHarness((h) => {
  const dir = backupDir(h);
  otherDumps(dir, ["20260101T000001Z"]);
  writeFileSync(join(dir, backupName(RELEASE, "20260101T000002Z")), randomBytes(4096));
  writeFileSync(join(dir, backupName(RELEASE, "20260101T000003Z")), gzipSync("tiny"));
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^predeploy backup: size_mib=\d+ sha256=[0-9a-f]{64} first_of_release=yes$/m);
}));

test("S7: the compose exec call is wrapped in an outer timeout -k 10 660 (call text only)", () => withHarness((h) => {
  const ok = runRemote(h);
  assert.match(ok.calls, /^timeout -k 10 660 docker compose .* exec -T postgres timeout 600 pg_dump /m);
}));

test("dump timeout (timeout 600 exits 124) stops deploy with 73 before migration", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "pg_dump-timeout" });
  assert.equal(result.status, 73);
  assert.match(result.calls, /exec -T postgres timeout 600 pg_dump /);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.deepEqual(readdirSync(join(h.appRoot, "predeploy-backups")), []);
  assert.match(result.stdout, /^predeploy backup: failed reason=timeout$/m);
}));

test("T5: exit 137 from the dump pipeline is reported as reason=timeout (exit code really tested)", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "pg_dump-killed" });
  assert.equal(result.status, 73);
  assert.match(result.stdout, /^predeploy backup: failed reason=timeout$/m);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.deepEqual(readdirSync(join(h.appRoot, "predeploy-backups")), []);
}));

for (const [primitiveName, reason] of [["move", "move"], ["digest", "digest"], ["gzip-pipe", "gzip"]]) {
  test(`T5: failing ${primitiveName} step reports reason=${reason}, exits 73 and leaves no file`, () => withHarness((h) => {
    const result = runRemote(h, { FAIL_PRIMITIVE: primitiveName });
    assert.equal(result.status, 73);
    assert.deepEqual(result.stdout.split("\n").filter((l) => l.startsWith("predeploy backup:")),
      [`predeploy backup: failed reason=${reason}`]);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.deepEqual(readdirSync(join(h.appRoot, "predeploy-backups")), []);
  }));
}

test("T5: df that returns no number stops with 73 reason=disk and takes no dump", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_DF_KIB: "garbage" });
  assert.equal(result.status, 73);
  assert.match(result.stdout, /^predeploy backup: failed reason=disk$/m);
  assert.doesNotMatch(result.calls, /pg_dump/);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
}));

test("unwritable backup target stops deploy with 73 before migration", () => withHarness((h) => {
  // A regular file where the backup directory must be makes `install -d` fail.
  writeFileSync(join(h.appRoot, "predeploy-backups"), "not a directory");
  const result = runRemote(h);
  assert.equal(result.status, 73);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /pg_dump|run --rm --no-deps api/);
  assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /predeploy-backups/);
  assert.match(result.stdout, /^predeploy backup: failed reason=dir$/m);
  assert.equal(readTransitions(h).at(-1).migration, "backup-failed");
}));

for (const mode of ["pg_dump", "pg_dump-tiny", "pg_dump-timeout", "gzip-test"]) {
  test(`failed backup (${mode}) leaks no dump path, file name or connection string`, () => withHarness((h) => {
    const result = runRemote(h, { FAIL_PRIMITIVE: mode });
    assert.equal(result.status, 73);
    const output = `${result.stdout}\n${result.stderr}`;
    assert.doesNotMatch(output, /predeploy-|\.sql\.gz|\.part\.|predeploy-backups/);
    assert.doesNotMatch(output, /postgres(?:ql)?:\/\/|DATABASE_URL=/);
  }));
}

test("backup is taken on every deploy that reaches the migration step (no pending-migration detection)", () => withHarness((h) => {
  // The gate does not try to detect whether `prisma migrate deploy` has work to
  // do: a dump is taken before every migration invocation, even a no-op one.
  const result = runRemote(h);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^predeploy backup: size_mib=\d+ sha256=[0-9a-f]{64} first_of_release=yes$/m);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
}));

// ---- BRA-123 review closure (S1, S2, S3, S5, S7, S8) ----
const HEX_A = "a".repeat(40);
const backupName = (commit, stamp) => `predeploy-${commit}-${stamp}.sql.gz`;
const setAge = (file, hoursAgo) => {
  const when = new Date(Date.now() - hoursAgo * 3600 * 1000);
  utimesSync(file, when, when);
};
const seedResume = (h) => {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
};
const backupDir = (h) => {
  const dir = join(h.appRoot, "predeploy-backups");
  mkdirSync(dir, { recursive: true });
  return dir;
};

test("S1: resume path never takes a backup and a failing dump neither rolls back nor exits 73", () => withHarness((h) => {
  seedResume(h);
  const result = runRemote(h, { FAIL_PRIMITIVE: "pg_dump" });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /pg_dump/);
  assert.doesNotMatch(result.calls, /up -d --no-deps api ui/);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), API);
  assert.match(result.stdout, /^predeploy backup: none \(resume\)$/m);
  assert.equal(existsSync(join(h.appRoot, "predeploy-backups")), false);
}));

test("S3: backup is not attempted below 1 GiB free and exits 73 with reason=disk", () => withHarness((h) => {
  const result = runRemote(h, { FAKE_DF_KIB: "1048575" });
  assert.equal(result.status, 73);
  assert.match(result.stdout, /^predeploy backup: failed reason=disk$/m);
  assert.doesNotMatch(result.calls, /pg_dump|run --rm --no-deps api|up -d --no-deps api ui/);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
}));

test("S3: free space must also cover three times the newest existing backup", () => withHarness((h) => {
  const dir = backupDir(h);
  const big = join(dir, backupName(HEX_A, "20260101T000000Z"));
  writeFileSync(big, "");
  truncateSync(big, 400 * 1024 * 1024); // sparse: 400 MiB, needs 1200 MiB free
  const low = runRemote(h, { FAKE_DF_KIB: String(1100 * 1024) });
  assert.equal(low.status, 73);
  assert.match(low.stdout, /^predeploy backup: failed reason=disk$/m);
  assert.doesNotMatch(low.calls, /pg_dump/);
}));

test("S3: enough free space lets the backup proceed", () => withHarness((h) => {
  const dir = backupDir(h);
  const big = join(dir, backupName(HEX_A, "20260101T000000Z"));
  writeFileSync(big, "");
  truncateSync(big, 400 * 1024 * 1024);
  const ok = runRemote(h, { FAKE_DF_KIB: String(1300 * 1024) });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.calls, /pg_dump/);
}));

test("S5: retention and .part cleanup only touch exact-pattern plain files", () => withHarness((h) => {
  const dir = backupDir(h);
  const stamps = ["20260101T000001Z", "20260101T000002Z", "20260101T000003Z", "20260101T000004Z"];
  const valid = stamps.map((st) => backupName(HEX_A, st));
  valid.forEach((name, i) => { writeFileSync(join(dir, name), "old"); setAge(join(dir, name), 400 - i); });
  const bystanders = ["predeploy-elle.sql.gz", "predeploy-*.sql.gz", "predeploy-a b.sql.gz", "predeploy-elle.sql.gz.part.1", "keep-me.txt"];
  for (const name of bystanders) { writeFileSync(join(dir, name), "keep"); setAge(join(dir, name), 1000); }
  mkdirSync(join(dir, "predeploy-subdir.sql.gz"));
  writeFileSync(join(dir, "predeploy-subdir.sql.gz", "inside"), "keep");
  const stalePart = `${backupName(HEX_A, "20250101T000000Z")}.part.4242`;
  writeFileSync(join(dir, stalePart), "x"); setAge(join(dir, stalePart), 72);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const names = readdirSync(dir);
  for (const name of bystanders) assert.ok(names.includes(name), `${name} must survive`);
  assert.ok(names.includes("predeploy-subdir.sql.gz"));
  assert.ok(existsSync(join(dir, "predeploy-subdir.sql.gz", "inside")));
  assert.ok(!names.includes(stalePart), "exact-pattern stale .part is removed");
  const kept = names.filter((n) => /^predeploy-[0-9a-f]{40}-\d{8}T\d{6}Z\.sql\.gz$/.test(n));
  assert.equal(kept.length, 3);
  assert.ok(!names.includes(valid[0]) && !names.includes(valid[1]));
  assert.ok(names.includes(valid[3]) && names.includes(valid[2]));
}));

test("S5b: an exact-pattern NAMED symbolic link is never a retention candidate (it and its target stay)", () => withHarness((h) => {
  const dir = backupDir(h);
  const target = join(h.state, "symlink-target.bin");
  writeFileSync(target, "target");
  const link = backupName(HEX_A, "20200101T000000Z");
  symlinkSync(target, join(dir, link));
  const valid = ["20260101T000001Z", "20260101T000002Z", "20260101T000003Z", "20260101T000004Z"].map((st) => backupName(HEX_A, st));
  valid.forEach((name, i) => { writeFileSync(join(dir, name), "old"); setAge(join(dir, name), 400 - i); });
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(readdirSync(dir).includes(link), "the named symbolic link must stay");
  assert.ok(lstatSync(join(dir, link)).isSymbolicLink());
  assert.ok(existsSync(target), "its target must stay");
  assert.ok(!readdirSync(dir).includes(valid[0]), "plain files beyond the newest three are still removed");
}));

test("S5c: the dump taken in this run survives three future-stamped dumps of another release (clock skew)", () => withHarness((h) => {
  const dir = backupDir(h);
  const mine = releaseDumps(dir, ["20250101T000001Z"]);
  const future = otherDumps(dir, ["20990101T000001Z", "20990101T000002Z", "20990101T000003Z"]);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const fresh = newDumps(dir, [...mine, ...future]);
  assert.equal(fresh.length, 1, "this run's dump must not be deleted");
  assert.deepEqual(readdirSync(dir).sort(), [mine[0], ...future, fresh[0]].sort());
}));

test("S8 (M5): a dump that is large enough but exits 1 is rejected with 73 reason=dump", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "pg_dump-late" });
  assert.equal(result.status, 73);
  assert.match(result.stdout, /^predeploy backup: failed reason=dump$/m);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.deepEqual(readdirSync(join(h.appRoot, "predeploy-backups")), []);
}));

test("S8 (M7): a valid backup of another release is never reused", () => withHarness((h) => {
  seedResume(h);
  const dir = backupDir(h);
  writeFileSync(join(dir, backupName("9".repeat(40), "20260101T000000Z")), gzipSync(randomBytes(4096)));
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /reused=yes/);
  assert.match(result.stdout, /^predeploy backup: none \(resume\)$/m);
}));

test("S8 (M8): a corrupt or tiny backup of this release is never reused", () => withHarness((h) => {
  seedResume(h);
  const dir = backupDir(h);
  writeFileSync(join(dir, backupName(RELEASE, "20260101T000000Z")), randomBytes(4096));
  writeFileSync(join(dir, backupName(RELEASE, "20260101T000001Z")), gzipSync("tiny"));
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, /reused=yes/);
  assert.match(result.stdout, /^predeploy backup: none \(resume\)$/m);
}));

test("S8 (M9): dump stderr carrying paths and connection strings never reaches the output", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "pg_dump-stderr" });
  assert.equal(result.status, 73);
  const output = `${result.stdout}\n${result.stderr}`;
  assert.doesNotMatch(output, /leak\.sql\.gz|postgres(?:ql)?:\/\/|\/opt\/braavolabs|predeploy-/);
}));

test("backup-shaped unmanifested release input is still rejected on retry",() => withHarness((h) => {
  assert.equal(runRemote(h).status, 0);
  const backups = join(h.appRoot, "releases", RELEASE, "input", "ENV", "backups");
  mkdirSync(backups);
  writeFileSync(join(backups, "aicos_prod_probe.sql.gz"), "unmanifested fixture");
  const before = readFileSync(h.log, "utf8").split("\n").length;
  const result = runRemote(h);
  assert.equal(result.status, 67);
  assert.doesNotMatch(result.calls.split("\n").slice(before).join("\n"), /migrate|curl|up -d|ROLLBACK_APPLICATION/);
}));

test("mutable backup state outside input does not invalidate exact-tuple retry", () => withHarness((h) => {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  const outsideInput = join(h.state, "postgres_backup_data");
  mkdirSync(outsideInput);
  writeFileSync(join(outsideInput, "aicos_prod_fixture.sql.gz"), "external volume fixture");
  const result = runRemote(h);
  assert.equal(result.status, 0);
  assert.equal(readFileSync(join(outsideInput, "aicos_prod_fixture.sql.gz"), "utf8"), "external volume fixture");
  assert.doesNotMatch(result.calls, /up -d --no-deps api ui/);
}));

for (const [name, field, value] of [
  ["missing release", "release", undefined],
  ["mismatched release", "release", "f".repeat(40)],
  ["missing API digest", "api", undefined],
  ["mismatched API digest", "api", `ghcr.io/kocakkmustafa/braavolabs/api@sha256:${"f".repeat(64)}`],
  ["missing UI digest", "ui", undefined],
  ["mismatched UI digest", "ui", `ghcr.io/kocakkmustafa/braavolabs/ui@sha256:${"f".repeat(64)}`],
]) test(`idempotent success denies ${name} before downstream effects`, () => withHarness((h) => {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  const journalPath = join(h.appRoot, "releases", RELEASE, "release.json");
  const journal = JSON.parse(readFileSync(journalPath, "utf8"));
  if (value === undefined) delete journal[field]; else journal[field] = value;
  writeFileSync(journalPath, JSON.stringify(journal) + "\n");
  const durablePath = join(h.appRoot, "releases", "previous-good.json");
  const durableBefore = readFileSync(durablePath, "utf8");

  const result = runRemote(h);

  assert.equal(result.status, 66);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /migrate deploy|curl |commit-release-success|COMMIT_RELEASE success/);
  assert.equal(readFileSync(durablePath, "utf8"), durableBefore);
  assert.equal(readFileSync(journalPath, "utf8"), JSON.stringify(journal) + "\n");
}));

for (const [name, resultState, field, value] of [
  ["pending missing release", "pending", "release", undefined],
  ["pending mismatched release", "pending", "release", "f".repeat(40)],
  ["pending missing API digest", "pending", "api", undefined],
  ["pending mismatched API digest", "pending", "api", `ghcr.io/kocakkmustafa/braavolabs/api@sha256:${"f".repeat(64)}`],
  ["pending missing UI digest", "pending", "ui", undefined],
  ["pending mismatched UI digest", "pending", "ui", `ghcr.io/kocakkmustafa/braavolabs/ui@sha256:${"f".repeat(64)}`],
]) test(`${name} resume is denied before migration health durable rewrite or success`, () =>
  withHarness((h) => {
    seedCommitRestartState(h, { result: resultState, durable: "candidate" });
    const journalPath = join(h.appRoot, "releases", RELEASE, "release.json");
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    if (value === undefined) delete journal[field]; else journal[field] = value;
    writeFileSync(journalPath, JSON.stringify(journal) + "\n");
    const durablePath = join(h.appRoot, "releases", "previous-good.json");
    const durableBefore = readFileSync(durablePath, "utf8");

    const result = runRemote(h);

    assert.equal(result.status, 66);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.doesNotMatch(result.calls, /migrate deploy|curl |commit-release-success|COMMIT_RELEASE success/);
    assert.equal(readFileSync(durablePath, "utf8"), durableBefore);
    assert.equal(readFileSync(journalPath, "utf8"), JSON.stringify(journal) + "\n");
  }));

for (const [name, resultState, durableState] of [
  ["crash before durable previous-good write", "pending", "old"],
  ["crash after durable write before success journal", "pending", "candidate"],
  ["legacy success with stale durable tuple", "success", "old"],
  ["legacy success with missing durable tuple", "success", "missing"],
  ["legacy success with mismatched durable tuple", "success", "mismatch"],
]) test(`${name} deterministically completes the verified commit`, () => withHarness((h) => {
  const tuple = seedCommitRestartState(h, { result: resultState, durable: durableState });
  const resumed = runRemote(h);
  assert.equal(resumed.status, 0);
  const durable = JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json"), "utf8"));
  assert.deepEqual(
    { release: durable.release, tuple: durable.tuple, api: durable.api, ui: durable.ui, result: durable.result },
    { release: RELEASE, tuple, api: API, ui: UI, result: "success" },
  );
  assert.equal(readCurrentTransition(h), "COMMIT_RELEASE:success");
}));

test("durable write failure restores sealed old tuple and never journals success", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_WRITE_PHASE: "commit-release-success:copy" });
  assert.equal(result.status, 72);
  const durable = JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json"), "utf8"));
  assert.equal(durable.release, PREVIOUS_RELEASE);
  assert.notEqual(readCurrentTransition(h), "COMMIT_RELEASE:success");
}));

test("success-journal failure after durable write restores old tuple and exits 72", () =>
  withHarness((h) => {
    seedCommitRestartState(h, { result: "pending", durable: "candidate" });
    const result = runRemote(h, { FAIL_WRITE_PHASE: "transition-COMMIT_RELEASE-record:copy" });
    assert.equal(result.status, 72);
    const durable = JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json"), "utf8"));
    assert.equal(durable.release, PREVIOUS_RELEASE);
  }));

for (const [name, mutate, env, status, updatePreviousGood = true] of [
  ["stale success previous digests", (h) => {}, {}, 67, false],
  ["mixed active digests", (h) => writeFileSync(join(h.state, "active-api"), API), {}, 66, false],
  ["migration ledger failure", (h) => { writeFileSync(join(h.state, "active-api"), API); writeFileSync(join(h.state, "active-ui"), UI); }, { FAIL_MIGRATION_LEDGER: "1" }, 68],
]) test(`idempotent ${name} fails closed`, () => withHarness((h) => {
  seedSuccessfulJournal(h, { updatePreviousGood }); mutate(h);
  assert.equal(runRemote(h, env).status, status);
}));

for (const [name, env] of [
  ["git diff exits 91", { FAKE_GIT_DIFF_EXIT: "91" }],
  ["git diff reports output I/O failure", { FAKE_GIT_DIFF_IO_FAILURE: "1" }],
]) test(`${name} is exit 68 before every transport and release side effect`, () =>
  withHarness((h) => {
    const result = runDeploy(h, env);
    assert.equal(result.status, 68);
    assert.doesNotMatch(result.calls,
      /^ssh |^rsync |migrate deploy|up -d|curl |COMMIT_RELEASE|previous-good committed/m);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
    assert.equal(existsSync(join(h.state, "transport")), false);
  }));
async function signalAt(h, pauseAt, extra = {}) {
  const incoming = buildIncoming(h);
  const child = spawn("bash", [SCRIPT, "--remote", RELEASE, API, UI, h.appRoot, incoming], {
    cwd: ROOT,
    detached: true,
    env: remoteEnvironment(h, { PAUSE_AT: pauseAt, ...extra }),
    // Synchronous marker polling cannot drain pipes. Manifest verification prints
    // each migration twice before pull. Keep diagnostics and use the call log as before.
    stdio: ["ignore", "ignore", "inherit"],
  });
  const marker = pauseAt === "pull" ? "docker pull" :
    pauseAt === "backup" ? "postgres-backup" :
    pauseAt === "target-health" ? "curl " : "sync ";
  let reached = false;
  for (let attempt = 0; attempt < 3000; attempt += 1) {
    if (readFileSync(h.log, "utf8").includes(marker)) {
      reached = true;
      break;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
  }
  assert.equal(reached, true, `timed out waiting for ${pauseAt} marker ${marker}`);
  process.kill(-child.pid, "SIGTERM");
  const [status] = await once(child, "exit");
  return status;
}

test("SIGTERM before cutover preserves 66 and task-only cleanup", () => withHarness(async (h) => {
  writeFileSync(join(h.appRoot, "unrelated.keep"), "keep\n");
  assert.equal(await signalAt(h, "pull"), 66);
  assert.equal(existsSync(join(h.appRoot, "unrelated.keep")), true);
}));
for (const phase of ["backup", "target-health", "journal-finalize"]) {
  test(`SIGTERM at ${phase} performs verified rollback and preserves 66`, () =>
    withHarness(async (h) => {
      assert.equal(await signalAt(h, phase), 66);
      assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
      assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
    }));
}
test("SIGTERM rollback-health failure exits 71", () => withHarness(async (h) => {
  assert.equal(await signalAt(h, "target-health", { FAIL_ROLLBACK_HEALTH: "1" }), 71);
}));
test("restart after interrupted cutover recovers and completes from sealed staged bytes", () =>
  withHarness(async (h) => {
    assert.equal(await signalAt(h, "backup"), 66);
    assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
    assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
    const resumed = runRemote(h);
    assert.equal(resumed.status, 0);
    assert.equal(readCurrentRecord(h).result, "success");
  }));

const deniedHosts = [
  ["wildcard", ["*.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o600],
  ["hashed", ["|1|salt|hash ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o600],
  ["unexpected", ["other.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o600],
  ["marker", ["@revoked deploy.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o600],
  ["malformed", ["deploy.example.test ssh-ed25519"], FINGERPRINT_A, 0o600],
  ["wrong type", ["deploy.example.test ssh-rsa " + KEY_A], FINGERPRINT_A, 0o600],
  ["duplicate", ["deploy.example.test ssh-ed25519 " + KEY_A, "deploy.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o600],
  ["mode", ["deploy.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_A, 0o644],
  ["fingerprint", ["deploy.example.test ssh-ed25519 " + KEY_A], FINGERPRINT_B, 0o600],
  ["duplicate expected fingerprint", ["deploy.example.test ssh-ed25519 " + KEY_A], `${FINGERPRINT_A},${FINGERPRINT_A}`, 0o600],
  ["partial rotation", ["deploy.example.test ssh-ed25519 " + KEY_A], `${FINGERPRINT_A},${FINGERPRINT_B}`, 0o600],
  ["more than two rotation keys", [
    "deploy.example.test ssh-ed25519 " + KEY_A,
    "deploy.example.test ssh-ed25519 " + KEY_B,
    "deploy.example.test ssh-ed25519 " + KEY_A + "A",
  ], `${FINGERPRINT_A},${FINGERPRINT_B},SHA256:CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC`, 0o600],
];
test("GNU stat mode probe is preferred over the incompatible -f form", () => withHarness((h) => {
  writeStatFixture(h, `
if [ "${'${1:-}'}" = -c ]; then printf '%s\n' 600; exit 0; fi
if [ "${'${1:-}'}" = -f ]; then printf '%s\n' unexpected-filesystem-report; exit 0; fi
exit 2`);
  const result = runDeploy(h);
  assert.equal(result.status, 0, result.stderr);
}));
test("BSD stat mode probe is used only after GNU stat is unsupported", () => withHarness((h) => {
  writeStatFixture(h, `
if [ "${'${1:-}'}" = -c ]; then exit 1; fi
if [ "${'${1:-}'}" = -f ]; then printf '%s\n' 600; exit 0; fi
exit 2`);
  const result = runDeploy(h);
  assert.equal(result.status, 0, result.stderr);
}));
test("stat mode probe failure denies before transport", () => withHarness((h) => {
  writeStatFixture(h, "exit 1");
  const result = runDeploy(h);
  assert.equal(result.status, 64);
  assert.match(result.stderr, /identity mode must be 0600/);
  assert.doesNotMatch(result.calls, /^ssh |^rsync /m);
}));
for (const [name, lines, fingerprints, mode] of deniedHosts) {
  test(`known_hosts ${name} denies before transport`, () => withHarness((h) => {
    writeKnownHosts(h, lines, mode);
    const result = runDeploy(h, { SSH_HOST_KEY_SHA256: fingerprints });
    assert.equal(result.status, 65);
    assert.doesNotMatch(result.calls, /^ssh |^rsync /m);
  }));
}
test("known_hosts exact host is accepted", () => withHarness((h) => {
  useReviewedMigrationSnapshot(h);
  const historicalMigrations = readdirSync(join(h.sourceRoot, "packages/db/prisma/migrations"))
    .filter((name) => existsSync(join(h.sourceRoot, "packages/db/prisma/migrations", name, "migration.sql")));
  assert.equal(historicalMigrations.length, 48);
  for (const acceptedMigration of [
    "20260820000000_subscription_plan_enum_values",
    "20260821_subscription_only_plans",
    "20260825233000_iap_delivery_dlq",
    "20260828_google_purchase_alias_ownership",
  ]) {
    assert.ok(historicalMigrations.includes(acceptedMigration), `missing accepted migration: ${acceptedMigration}`);
  }
  const result = runDeploy(h);
  assert.equal(result.status, 0);
  assert.match(result.calls, /StrictHostKeyChecking=yes/);
  assertNoExternalNetwork(h);
}));
test("system ssh-keygen emits a commentless ED25519 record accepted by the parser contract", () => {
  const keyRoot = mkdtempSync(join(tmpdir(), "braavo-commentless-key-"));
  try {
    const keyPath = join(keyRoot, "id_ed25519");
    const generated = spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "", "-f", keyPath], {
      encoding: "utf8",
    });
    assert.equal(generated.status, 0);
    const result = spawnSync("ssh-keygen", ["-lf", "-", "-E", "sha256"], {
      encoding: "utf8",
      input: readFileSync(`${keyPath}.pub`, "utf8"),
    });
    assert.equal(result.status, 0);
    assert.match(result.stdout.trim(), /^\d+ SHA256:[A-Za-z0-9+/]+=? no comment \(ED25519\)$/);
  } finally {
    rmSync(keyRoot, { recursive: true, force: true });
  }
});
for (const [name, output] of [
  ["malformed fingerprint output", "256 not-a-fingerprint no comment (ED25519)\\n"],
  ["multiple fingerprint records", `256 ${FINGERPRINT_A} no comment (ED25519)\\n256 ${FINGERPRINT_A} no comment (ED25519)\\n`],
]) {
  test(`known_hosts ${name} denies before transport`, () => withHarness((h) => {
    const result = runDeploy(h, { FAKE_SSH_KEYGEN_OUTPUT: output });
    assert.equal(result.status, 65);
    assert.doesNotMatch(result.calls, /^ssh |^rsync /m);
  }));
}
test("known_hosts exact two-key rotation is accepted", () => withHarness((h) => {
  writeKnownHosts(h, [
    `deploy.example.test ssh-ed25519 ${KEY_A}`,
    `deploy.example.test ssh-ed25519 ${KEY_B}`,
  ]);
  const result = runDeploy(h, { SSH_HOST_KEY_SHA256: `${FINGERPRINT_A},${FINGERPRINT_B}` });
  assert.equal(result.status, 0);
  assert.match(result.calls, /StrictHostKeyChecking=yes/);
  assertNoExternalNetwork(h);
}));
test("known_hosts bracketed non-default port is accepted", () => withHarness((h) => {
  writeKnownHosts(h, [`[deploy.example.test]:2222 ssh-ed25519 ${KEY_A}`]);
  const result = runDeploy(h, { DEPLOY_PORT: "2222" });
  assert.equal(result.status, 0);
  assert.match(result.calls, /StrictHostKeyChecking=yes/);
  assertNoExternalNetwork(h);
}));

test("real main-to-candidate four-path migration discovery reaches the mocked Prisma sink", () =>
  withHarness((h) => {
    useReviewedMigrationSnapshot(h);
    seedComposeIdentity(h, { release: AUTHORITATIVE_PREVIOUS_RELEASE });
    writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
      release: AUTHORITATIVE_PREVIOUS_RELEASE,
      previousRelease: AUTHORITATIVE_PREVIOUS_RELEASE,
      tuple: "previous-tuple", api: PREVIOUS_API, ui: PREVIOUS_UI,
      migrationDeltaSha256: "e".repeat(64), result: "success",
    }) + "\n");
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: AUTHORITATIVE_PREVIOUS_RELEASE,
      RELEASE_COMMIT: REAL_MIGRATION_CANDIDATE,
      USE_REAL_GIT_DIFF: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stderr.includes("FAKE_GIT_DIFF"), false);
    assert.match(result.calls, /^ssh /m);
    assert.match(result.calls, /^rsync /m);
    assert.match(result.calls, /docker compose .* run --rm --no-deps api/);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
  }));

for (const [name, mutation, gitDiff = REVIEWED_SUBSCRIPTION_DIFF] of [
  ["byte hash", "hash"],
  ["enum label", "enum-label"],
  ["legacy mapping", "mapping"],
  ["default", "default"],
  ["extra reviewed-looking statement", "extra-statement"],
  ["IAP delivery byte hash", "iap-delivery-hash"],
  ["Google alias byte hash", "google-alias-hash"],
  ["third migration", "third-migration",
    `${REVIEWED_SUBSCRIPTION_DIFF}A\tpackages/db/prisma/migrations/20260820000001_unreviewed/migration.sql\n`],
  ["unmanifested historical migration", "unmanifested"],
]) test(`reviewed subscription bundle denies ${name} mutation before transport`, () =>
  withHarness((h) => {
    const result = runDeploy(h, {
      FAKE_GIT_DIFF: gitDiff,
      FAKE_STAGE_MUTATION_MODE: mutation,
    });
    assert.equal(result.status, 68);
    assert.doesNotMatch(result.calls, /^ssh |^rsync |migrate deploy|up -d|curl /m);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
    assert.equal(existsSync(join(h.state, "transport")), false);
  }));

test("reviewed subscription bundle denies a changed path before transport", () =>
  withHarness((h) => {
    const result = runDeploy(h, {
      FAKE_GIT_DIFF:
        `A\tpackages/db/prisma/migrations/20260820000000_changed_path/migration.sql\n` +
        `A\t${REVIEWED_PROJECTION_MIGRATION}\n` +
        `A\t${REVIEWED_IAP_DELIVERY_MIGRATION}\n` +
        `A\t${REVIEWED_GOOGLE_ALIAS_MIGRATION}\n`,
    });
    assert.equal(result.status, 68);
    assert.doesNotMatch(result.calls, /^ssh |^rsync |migrate deploy|up -d|curl /m);
  }));

for (const [name, gitDiff] of [
  ["modified status", REVIEWED_SUBSCRIPTION_DIFF.replace(`A\t${REVIEWED_PROJECTION_MIGRATION}`, `M\t${REVIEWED_PROJECTION_MIGRATION}`)],
  ["omitted path", REVIEWED_SUBSCRIPTION_DIFF.replace(`A\t${REVIEWED_IAP_DELIVERY_MIGRATION}\n`, "")],
  ["reordered paths",
    `A\t${REVIEWED_PROJECTION_MIGRATION}\n` +
    `A\t${REVIEWED_ENUM_MIGRATION}\n` +
    `A\t${REVIEWED_IAP_DELIVERY_MIGRATION}\n` +
    `A\t${REVIEWED_GOOGLE_ALIAS_MIGRATION}\n`],
  ["duplicate path", REVIEWED_SUBSCRIPTION_DIFF + `A\t${REVIEWED_ENUM_MIGRATION}\n`],
  ["rename-copy status", `R100\t${REVIEWED_ENUM_MIGRATION}\t${REVIEWED_PROJECTION_MIGRATION}\n`],
]) test(`reviewed subscription bundle denies ${name} before transport`, () =>
  withHarness((h) => {
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: AUTHORITATIVE_PREVIOUS_RELEASE,
      FAKE_GIT_DIFF: gitDiff,
    });
    assert.equal(result.status, 68);
    assert.doesNotMatch(result.calls, /^ssh |^rsync |migrate deploy|up -d|curl /m);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  }));

test("non-authoritative previous-good base lease is rejected before SSH", () =>
  withHarness((h) => {
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: "f".repeat(40),
      FAKE_GIT_DIFF: REVIEWED_SUBSCRIPTION_DIFF,
    });
    assert.equal(result.status, 68);
    assert.doesNotMatch(result.calls, /^ssh |^rsync |migrate deploy|up -d|curl /m);
  }));

test("remote previous-good drift is rejected before transfer and migration", () =>
  withHarness((h) => {
    useReviewedMigrationSnapshot(h);
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: AUTHORITATIVE_PREVIOUS_RELEASE,
      FAKE_GIT_DIFF: REVIEWED_SUBSCRIPTION_DIFF,
    });
    assert.equal(result.status, 68);
    assert.match(result.calls, /^ssh /m);
    assert.doesNotMatch(result.calls, /^rsync |migrate deploy|up -d|curl /m);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  }));

// BRA-096: --resolve-previous derives the effective previous release from the
// server record, under ancestry + v* tag checks. Real git in a throwaway repo.
function resolveFixtureRepo(h) {
  const repo = join(h.root, "resolve-repo");
  mkdirSync(repo, { recursive: true });
  const git = (...args) => {
    const r = spawnSync("/usr/bin/git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.test",
      "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "main");
  const commit = (name) => { writeFileSync(join(repo, name), name); git("add", name); git("commit", "-q", "-m", name); return git("rev-parse", "HEAD"); };
  const a = commit("a");
  const b = commit("b");
  const c = commit("c");
  git("checkout", "-q", "-b", "side", a);
  const side = commit("side");
  return { repo, git, a, b, c, side };
}
function runResolve(h, fx, server, overrides = {}) {
  mkdirSync(join(h.appRoot, "releases"), { recursive: true });
  const record = typeof server === "string" && server.startsWith("{") ? server
    : JSON.stringify({ release: server, ...(overrides.RECORD_EXTRA ?? {}) });
  delete overrides.RECORD_EXTRA;
  writeFileSync(join(h.appRoot, "releases/previous-good.json"), record);
  const result = spawnSync("bash", [SCRIPT, "--resolve-previous"], {
    cwd: fx.repo, encoding: "utf8",
    env: {
      ...remoteEnvironment(h, { PREVIOUS_RELEASE_COMMIT: fx.a, RELEASE_COMMIT: fx.c, ...overrides }),
      DEPLOY_HOST: "deploy.example.test", DEPLOY_PORT: "22", DEPLOY_USER: "deploy",
      SSH_IDENTITY_FILE: h.key, SSH_KNOWN_HOSTS_FILE: h.knownHosts, SSH_HOST_KEY_SHA256: FINGERPRINT_A,
      API_IMAGE_REF: API, UI_IMAGE_REF: UI, REMOTE_APP_ROOT: "/opt/braavolabs", FAKE_APP_ROOT: h.appRoot,
    },
  });
  return result;
}

test("resolve-previous keeps the variable when the server record equals it", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  const r = runResolve(h, fx, fx.a);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.a);
}));

test("resolve-previous adopts a newer v*-tagged server release between variable and candidate", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "v0.0.1", fx.b);
  const r = runResolve(h, fx, fx.b);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.b);
  assert.match(r.stderr, /resolved from server record/);
}));

test("resolve-previous rejects an untagged server release", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  const r = runResolve(h, fx, fx.b);
  assert.equal(r.status, 68);
  assert.equal(r.stdout.trim(), "");
  assert.match(r.stderr, /no v\[0-9\]\* tag/);
}));

test("resolve-previous ignores non-release tags such as vendor-x", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "vendor-x", fx.b);
  const r = runResolve(h, fx, fx.b);
  assert.equal(r.status, 68);
  assert.match(r.stderr, /no v\[0-9\]\* tag/);
}));

test("resolve-previous accepts an annotated release tag", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "-a", "v0.0.3", "-m", "release", fx.b);
  const r = runResolve(h, fx, fx.b);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.b);
}));

test("resolve-previous idempotent retry (server==candidate) uses the record's previousRelease under the same policy", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "v0.0.4", fx.b);
  // record previousRelease == variable: keep the variable
  let r = runResolve(h, fx, fx.c, { RECORD_EXTRA: { previousRelease: fx.a } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.a);
  // record previousRelease is a tagged release ahead of the variable: adopt it (stale variable retry)
  r = runResolve(h, fx, fx.c, { RECORD_EXTRA: { previousRelease: fx.b } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.b);
  // record previousRelease missing: fail closed
  r = runResolve(h, fx, fx.c);
  assert.equal(r.status, 66);
  // record previousRelease untagged/outside lineage: fail closed
  r = runResolve(h, fx, fx.c, { RECORD_EXTRA: { previousRelease: fx.side } });
  assert.equal(r.status, 68);
}));

test("resolve-previous rejects a variable that is ahead of or disjoint from the server release", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "v0.0.5", fx.b);
  // variable ahead of server: server=a(old), variable=b
  let r = runResolve(h, fx, fx.a, { PREVIOUS_RELEASE_COMMIT: fx.b });
  assert.equal(r.status, 68);
  assert.match(r.stderr, /variable is not an ancestor/);
  // variable on a disjoint branch
  r = runResolve(h, fx, fx.b, { PREVIOUS_RELEASE_COMMIT: fx.side });
  assert.equal(r.status, 68);
  assert.match(r.stderr, /variable is not an ancestor/);
}));

test("resolve-previous rejects a record without a release field or with broken JSON", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  assert.equal(runResolve(h, fx, JSON.stringify({ other: 1 })).status, 66);
  assert.equal(runResolve(h, fx, "{broken").status, 66);
}));

test("resolve-previous keeps stdout clean when the remote preflight prints a banner", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  const r = runResolve(h, fx, fx.a, { FAKE_SSH_TRUE_STDOUT: "Welcome banner" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), fx.a);
}));

test("resolve-previous rejects a tagged server release outside the variable..candidate lineage", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  fx.git("tag", "v0.0.2", fx.side);
  const r = runResolve(h, fx, fx.side);
  assert.equal(r.status, 68);
  assert.match(r.stderr, /not an ancestor/);
}));

test("resolve-previous rejects an unknown server commit and a malformed record", () => withHarness((h) => {
  const fx = resolveFixtureRepo(h);
  assert.equal(runResolve(h, fx, "9".repeat(40)).status, 68);
  assert.equal(runResolve(h, fx, "not-a-commit").status, 66);
}));

const migrationCases = [
  ["nullable add", "ALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 0],
  ["safe index", "CREATE INDEX IF NOT EXISTS subscription_tenant_idx ON subscription(tenant_id);", 0],
  ["comments multiline casing", "/* expand */\nalter table subscription\n add column settlement_note TEXT; -- nullable", 0],
  ["rename", "ALTER TABLE subscription RENAME COLUMN plan TO plan_tier;", 68],
  ["type narrowing", "ALTER TABLE subscription ALTER COLUMN quota TYPE SMALLINT;", 68],
  ["not null", "ALTER TABLE subscription ADD COLUMN owner TEXT NOT NULL;", 68],
  ["drop index", "DROP INDEX subscription_tenant_idx;", 68],
  ["constraint", "ALTER TABLE subscription ADD CONSTRAINT tenant_fk FOREIGN KEY (tenant_id) REFERENCES tenant(id);", 68],
  ["unknown", "DO $$ BEGIN RAISE NOTICE 'manual'; END $$;", 68],
  ["unterminated comment", "/* broken", 68],
  // Leading timeouts (required by the CI migration-safety gate) are admitted only as the
  // first statements of the file, only as SET LOCAL (it ends with the file's implicit
  // transaction), only for lock_timeout/statement_timeout, only as a quoted positive integer
  // with an explicit ms, s or min unit. Everything else stays refused.
  ["leading timeouts", "SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '60s';\n-- expand\nCREATE TABLE IF NOT EXISTS user_extra (id TEXT NOT NULL PRIMARY KEY);", 0],
  ["leading timeouts lower case TO", "set local lock_timeout to '5000ms';\nset local statement_timeout to '1min';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 0],
  ["leading timeout before plain index", "SET LOCAL statement_timeout = '1min';\nCREATE INDEX IF NOT EXISTS subscription_tenant_idx ON subscription(tenant_id);", 0],
  ["session-level timeout", "SET lock_timeout = '5s';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["explicit session timeout", "SET SESSION lock_timeout = '5s';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["bare number timeout", "SET LOCAL statement_timeout = 2000;\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["unitless quoted timeout", "SET LOCAL statement_timeout = '2000';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["timeout after ddl", "ALTER TABLE subscription ADD COLUMN settlement_version INTEGER;\nSET LOCAL lock_timeout = '5s';", 68],
  ["timeout between ddl", "SET LOCAL lock_timeout = '5s';\nALTER TABLE subscription ADD COLUMN a INTEGER;\nSET LOCAL statement_timeout = '60s';\nALTER TABLE subscription ADD COLUMN b INTEGER;", 68],
  ["zero quoted timeout", "SET LOCAL statement_timeout = '0ms';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["leading-zero timeout", "SET LOCAL statement_timeout = '05s';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["default timeout", "SET LOCAL lock_timeout TO DEFAULT;\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["hour timeout", "SET LOCAL statement_timeout = '1h';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["other setting", "SET LOCAL search_path = public;\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["set role", "SET ROLE postgres;\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["timeout with trailing clause", "SET LOCAL lock_timeout = '5s' SELECT 1;", 68],
  ["timeout without semicolon before drop", "SET LOCAL lock_timeout = '5s'\nDROP TABLE users;", 68],
  ["other timeout setting", "SET LOCAL idle_in_transaction_session_timeout = '5s';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["upper-case unit", "SET LOCAL lock_timeout = '5S';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["timeout with trailing quote text", "SET LOCAL lock_timeout = '5s' || 'x';\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["reset timeout", "SET LOCAL lock_timeout = '5s';\nRESET lock_timeout;\nALTER TABLE subscription ADD COLUMN settlement_version INTEGER;", 68],
  ["timeout with concurrent index", "SET LOCAL lock_timeout = '5s';\nCREATE INDEX CONCURRENTLY IF NOT EXISTS subscription_tenant_idx ON subscription(tenant_id);", 68],
  // Comment stripping must follow SQL lexing: comment markers inside literals are not
  // comments, and a line comment hides a later block opener. Anything the gate cannot
  // lex with certainty (dollar quotes, quoted identifiers, backslashes, nested or stray
  // comment markers, risky characters inside a literal) is refused.
  ["string default", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'it''s ok';", 0],
  ["comment after statement with quote", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'x'; -- it's fine; really", 0],
  ["block markers inside a line comment", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'x'; -- fine /* really */", 68],
  ["drop hidden by dashes in a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT '--'; DROP TABLE users; --'\nALTER TABLE subscription ADD COLUMN b INTEGER;", 68],
  ["drop hidden by block markers in literals", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT '/*'; DROP TABLE users; ALTER TABLE subscription ADD COLUMN b TEXT DEFAULT '*/';", 68],
  ["drop hidden by block opener inside a line comment", "ALTER TABLE subscription ADD COLUMN a INTEGER -- /*\n;DROP TABLE users;\n-- */\n;", 68],
  ["drop hidden by dashes in a dollar quote", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT $q$--$q$; DROP TABLE users;\nALTER TABLE subscription ADD COLUMN b INTEGER;", 68],
  ["drop hidden by dashes in a quoted identifier, valid tail", "CREATE TABLE IF NOT EXISTS extra (a TEXT, \"b--\" TEXT); DROP TABLE users;\nCREATE TABLE IF NOT EXISTS extra2 (c TEXT);", 68],
  ["statement text inside a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a;ALTER TABLE subscription ADD COLUMN b TEXT';", 68],
  ["dashes inside a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a--b';", 68],
  // Expand statements cannot carry a query, row data or a per-row function call.
  ["create table as query", "CREATE TABLE IF NOT EXISTS extra (a) AS (WITH d AS (DELETE FROM users RETURNING 1) SELECT count(*) FROM d);", 68],
  ["create table inherits", "CREATE TABLE IF NOT EXISTS extra (a TEXT) INHERITS (users);", 68],
  ["create table with defaults", "CREATE TABLE IF NOT EXISTS extra (id TEXT NOT NULL PRIMARY KEY, n INTEGER DEFAULT 0, at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, u TEXT REFERENCES users (id) ON DELETE CASCADE ON UPDATE NO ACTION);", 0],
  ["index with query word", "CREATE INDEX IF NOT EXISTS extra_idx ON subscription (tenant_id) WITH (fillfactor = 70);", 68],
  ["volatile default", "ALTER TABLE subscription ADD COLUMN a INTEGER DEFAULT pg_terminate_backend(0);", 68],
  ["parenthesised default", "ALTER TABLE subscription ADD COLUMN a INTEGER DEFAULT(random());", 68],
  ["default then another clause", "ALTER TABLE subscription ADD COLUMN a INTEGER DEFAULT 1 NULL;", 68],
  ["two defaults", "ALTER TABLE subscription ADD COLUMN a INTEGER DEFAULT random() DEFAULT 1;", 68],
  // One case per fail-closed lexer branch, each admitted if that branch alone were removed.
  ["block opener inside a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a/*b';", 68],
  ["block close inside a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a*/b';", 68],
  ["backslash inside a plain literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a\\b';", 68],
  ["backslash outside a literal", "ALTER TABLE subscription ADD COLUMN a INTEGER \\;", 68],
  ["stray block close alone", "ALTER TABLE subscription ADD COLUMN a INTEGER */;", 68],
  ["nested block opener alone", "/* a /* b */ALTER TABLE subscription ADD COLUMN a INTEGER;", 68],
  ["unterminated literal at end", "CREATE TABLE IF NOT EXISTS extra (a TEXT, b TEXT DEFAULT 'x)", 68],
  ["block close inside a line comment", "ALTER TABLE subscription ADD COLUMN a INTEGER; -- note */", 68],
  ["block opener inside a line comment", "ALTER TABLE subscription ADD COLUMN a INTEGER; -- note /*", 68],
  ["drop hidden by dashes in a dollar quote, create table", "CREATE TABLE IF NOT EXISTS x (a TEXT DEFAULT $$ -- $$); DROP TABLE users; CREATE TABLE IF NOT EXISTS y (b TEXT\n);", 68],
  ["statement split inside a literal, create table", "CREATE TABLE IF NOT EXISTS x (a TEXT DEFAULT '(b);CREATE TABLE IF NOT EXISTS y (c)');", 68],
  // The result never depends on the last command's status: every file ends with a terminated statement.
  ["unterminated last index", "CREATE INDEX IF NOT EXISTS subscription_tenant_idx ON subscription(tenant_id)", 68],
  ["unterminated last column", "ALTER TABLE subscription ADD COLUMN settlement_version INTEGER", 68],
  ["comment-only file", "-- nothing to do\n/* still nothing */", 68],
  ["terminated last column", "ALTER TABLE subscription ADD COLUMN settlement_version INTEGER;\n", 0],
  ["plain defaults", "ALTER TABLE subscription ADD COLUMN a INTEGER DEFAULT -1;\nALTER TABLE subscription ADD COLUMN b BOOLEAN DEFAULT false;\nALTER TABLE subscription ADD COLUMN c TIMESTAMPTZ(3) DEFAULT CURRENT_TIMESTAMP;\nALTER TABLE subscription ADD COLUMN d TEXT DEFAULT 'x'::text;", 0],
  ["generated column", "ALTER TABLE subscription ADD COLUMN a INTEGER GENERATED ALWAYS AS (quota * 2) STORED;", 68],
  ["dollar quote alone", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT $q$x$q$;", 68],
  ["drop hidden after a bare CR", "ALTER TABLE subscription ADD COLUMN a INTEGER; -- note\rDROP TABLE users;", 68],
  ["CRLF line ends", "-- expand\r\nALTER TABLE subscription ADD COLUMN a INTEGER;\r\n", 0],
  // Constraint words are matched on word boundaries: a following "(" counts, a column NAME that merely contains one does not.
  ["check without a space", "ALTER TABLE subscription ADD COLUMN a INTEGER CHECK(pg_sleep(1) IS NULL);", 68],
  ["named constraint with check", "ALTER TABLE subscription ADD COLUMN a INTEGER CONSTRAINT c CHECK(a > 0);", 68],
  ["named constraint alone", "ALTER TABLE subscription ADD COLUMN a INTEGER CONSTRAINT c NULL;", 68],
  ["unique with parenthesis", "ALTER TABLE subscription ADD COLUMN a INTEGER UNIQUE(a);", 68],
  ["references with parenthesis", "ALTER TABLE subscription ADD COLUMN a INTEGER REFERENCES(id);", 68],
  ["references table column", "ALTER TABLE subscription ADD COLUMN a INTEGER REFERENCES tenant(id);", 68],
  ["primary key with parenthesis", "ALTER TABLE subscription ADD COLUMN a INTEGER PRIMARY KEY(a);", 68],
  ["not null before a parenthesis", "ALTER TABLE subscription ADD COLUMN a INTEGER NOT NULL(x);", 68],
  ["serial", "ALTER TABLE subscription ADD COLUMN a SERIAL;", 68],
  ["smallserial", "ALTER TABLE subscription ADD COLUMN a SMALLSERIAL;", 68],
  ["lower case bigserial", "ALTER TABLE subscription ADD COLUMN a bigserial;", 68],
  ["serial2", "ALTER TABLE subscription ADD COLUMN a SERIAL2;", 68],
  ["serial4", "ALTER TABLE subscription ADD COLUMN a SERIAL4;", 68],
  ["serial8", "ALTER TABLE subscription ADD COLUMN a SERIAL8;", 68],
  ["column names containing constraint words", "ALTER TABLE subscription ADD COLUMN checked_at TIMESTAMPTZ(3);\nALTER TABLE subscription ADD COLUMN serial_no INTEGER;\nALTER TABLE subscription ADD COLUMN unique_key TEXT;\nALTER TABLE subscription ADD COLUMN references_count INTEGER;", 0],
  ["unterminated last statement after a semicolon", "ALTER TABLE a ADD COLUMN x INTEGER;\nALTER TABLE b ADD COLUMN y INTEGER", 68],
  ["second action chained by a comma","ALTER TABLE subscription ADD COLUMN a INTEGER, DROP COLUMN tenant_id;", 68],
  ["drop hidden by dashes in a quoted identifier", "CREATE TABLE IF NOT EXISTS extra (a TEXT, \"b--\" TEXT); DROP TABLE users; CREATE TABLE IF NOT EXISTS extra2 (\"c\" TEXT);", 68],
  ["nested block comment", "/* outer /* inner */ DROP TABLE users; */\nALTER TABLE subscription ADD COLUMN a INTEGER;", 68],
  ["stray block close", "ALTER TABLE subscription ADD COLUMN a INTEGER; */", 68],
  ["semicolon in a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'a;b';", 68],
  ["backslash in a literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT E'\\\\'';", 68],
  ["unterminated literal", "ALTER TABLE subscription ADD COLUMN note TEXT DEFAULT 'x;", 68],
];
for (const [name, sql, status] of migrationCases) test(`migration policy ${name}`, () => withHarness((h) => {
  const result = runRemote(h, { MIGRATION_SQL: sql });
  assert.equal(result.status, status);
  if (status === 68) assert.doesNotMatch(result.calls, /migrate deploy|up -d --no-deps/);
}));

const COREPACK_ARCHIVE_SHA256 = "d389715b4d2966e8c84103387f83d2ea698d797bf678f56b6895f179be7db6a5";
const COREPACK_EMBEDDED_SHA512 = "b2dc20e2fc72b3e18848459b37359a32064663e5627a51e4c74b2c29dd8e8e0491483c3abb40789cfd578bf362fb6ba8261b05f0387d76792ed6e23ea3b1b6a0";
const COREPACK_ORIGIN = "https://registry.npmjs.org/pnpm/-/pnpm-9.15.4.tgz";
const LOCKFILE_SHA256 = "7c9e73f60bc2bfed4abf091eab49c03d897dc1801afa1c679d242e275a48c4c1";
const NODE_BASE_IMAGE = "node:24-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f";

function assertOfflineCorepackContract(source, label) {
  assert.match(source, /^# syntax=docker\/dockerfile:1\.7@sha256:a57df69d0ea827fb7266491f2813635de6f17269be881f696fbfdf2d83dda33e$/m, `${label}: frontend digest`);
  assert.match(source, /^FROM scratch AS corepack_archive$/m, `${label}: empty named-context fallback`);
  const bootstrapBases = [...source.matchAll(/^FROM (\S+) AS corepack_(online|offline)$/gm)]
    .map(([, image, stage]) => [stage, image]);
  assert.deepEqual(bootstrapBases, [
    ["online", NODE_BASE_IMAGE],
    ["offline", NODE_BASE_IMAGE],
  ], `${label}: both bootstrap stages use the exact pinned Node base`);
  assert.match(source, /RUN --network=none --mount=type=bind,from=corepack_archive,source=\/,target=\/run\/corepack-archive,ro/, `${label}: read-only networkless bind`);
  assert.match(source, /find \/run\/corepack-archive -mindepth 1 -maxdepth 1/, `${label}: exact membership`);
  assert.match(source, /test "\$count" -eq 2/, `${label}: two-file context`);
  assert.match(source, /test -f "\$archive" && test ! -L "\$archive"/, `${label}: archive is regular non-link`);
  assert.match(source, /test -f "\$manifest" && test ! -L "\$manifest"/, `${label}: manifest is regular non-link`);
  assert.match(source, /3882495/, `${label}: archive size`);
  assert.match(source, new RegExp(COREPACK_ARCHIVE_SHA256), `${label}: archive SHA-256`);
  assert.match(source, new RegExp(COREPACK_EMBEDDED_SHA512), `${label}: embedded SHA-512`);
  assert.match(source, new RegExp(COREPACK_ORIGIN.replaceAll(".", "\\.")), `${label}: npm origin`);
  assert.match(source, /corepack install -g --cache-only "\$archive"/, `${label}: cache-only install`);
  assert.match(source, /test "\$\(pnpm --version\)" = 9\.15\.4/, `${label}: activated version`);
  assert.match(source, /rm -rf \/root\/\.cache\/node\/corepack/, `${label}: Corepack cache removed before snapshot`);
  assert.match(source, new RegExp(`id=braavo-pnpm-9\\.15\\.4-${LOCKFILE_SHA256}`), `${label}: lockfile-bound pnpm cache`);
  assert.match(source, /pnpm fetch --frozen-lockfile/, `${label}: acquisition fills the complete offline store`);
  assert.match(source, /pnpm install --offline --frozen-lockfile/, `${label}: offline install branch`);
  assert.match(source, /pnpm install --frozen-lockfile/, `${label}: context-absent network install branch`);
  assert.doesNotMatch(source, /(?:COPY|ADD).*corepack-pnpm|(?:ARG|ENV).*COREPACK_ARCHIVE|type=secret,id=corepack_archive|--build-arg[^\n]*corepack/i, `${label}: archive transport must remain ephemeral`);
}

test("API and UI Dockerfiles enforce the exact offline Corepack contract", () => {
  const api = readFileSync(join(ROOT, "ENV/Dockerfile.api"), "utf8");
  assertOfflineCorepackContract(api, "api");
  assert.match(
    api,
    /id=braavo-prisma-6\.19\.2-linux-musl-arm64,target=\/root\/\.cache\/prisma,sharing=locked[\s\\]*\n\s*pnpm --filter @ai-company-os\/db exec prisma generate/,
    "api: acquisition-bound Prisma engine cache",
  );
  assert.match(
    api,
    /find "\/app\/node_modules\/\.pnpm\/thread-stream@3\.1\.0\/node_modules\/thread-stream\/test" -type f -name '\*\.zip' -delete/,
    "api: all unsupported upstream test archives are absent before the install layer commits",
  );
  assertOfflineCorepackContract(readFileSync(join(ROOT, "ENV/Dockerfile.ui"), "utf8"), "ui");
});

test("API image bakes the release commit for /health and deploy passes github.sha only to api", () => {
  const api = readFileSync(join(ROOT, "ENV/Dockerfile.api"), "utf8");
  const runner = api.slice(api.indexOf("AS runner"));
  assert.match(runner, /^ARG RELEASE_COMMIT=unknown$/m, "api: runner-stage ARG with unknown default");
  assert.match(runner, /^ENV RELEASE_COMMIT=\$RELEASE_COMMIT$/m, "api: runner-stage ENV");
  assert.doesNotMatch(api.slice(0, api.indexOf("AS runner")), /RELEASE_COMMIT/, "api: ARG must not precede cached build layers");
  assert.ok(runner.indexOf("ARG RELEASE_COMMIT") > runner.lastIndexOf("COPY --from=build"), "api: ARG after the last runner COPY (SHA must not invalidate node_modules/dist layers)");
  assert.ok(runner.indexOf("ARG RELEASE_COMMIT") > runner.indexOf("RUN chmod -R a+rX /app"), "api: ARG after the permission-normalising layer");
  assert.ok(runner.indexOf("ARG RELEASE_COMMIT") < runner.indexOf("USER aicos"), "api: ARG before dropping privileges");
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
  const apiStep = workflow.slice(workflow.indexOf("Build and push api image"), workflow.indexOf("Build and push ui image"));
  const uiStep = workflow.slice(workflow.indexOf("Build and push ui image"), workflow.indexOf("Record immutable service digest"));
  assert.match(apiStep, /build-args: \|\n\s+RELEASE_COMMIT=\$\{\{ github\.sha \}\}\n/, "deploy: api build-arg RELEASE_COMMIT=github.sha");
  assert.doesNotMatch(uiStep, /RELEASE_COMMIT/, "deploy: ui image does not receive RELEASE_COMMIT");
  assert.match(uiStep, /NEXT_PUBLIC_SENTRY_RELEASE=\$\{\{ github\.sha \}\}/, "deploy: ui sentry release arg intact");
});

test("offline Corepack security-property mutations are rejected", () => {
  const source = readFileSync(join(ROOT, "ENV/Dockerfile.ui"), "utf8");
  const mutations = [
    ...["online", "offline"].flatMap((stage) => [
      source.replace(`${NODE_BASE_IMAGE} AS corepack_${stage}`, `node:20-alpine@sha256:fb4cd12c85ee03686f6af5362a0b0d56d50c58a04632e6c0fb8363f609372293 AS corepack_${stage}`),
      source.replace(`${NODE_BASE_IMAGE} AS corepack_${stage}`, `node:24-alpine AS corepack_${stage}`),
    ]),
    source.replace(`FROM ${NODE_BASE_IMAGE} AS corepack_offline`, `FROM ${NODE_BASE_IMAGE} AS corepack_online`),
    source.replace("FROM scratch AS corepack_archive", "FROM scratch AS missing_context"),
    source.replace("--network=none ", ""),
    source.replace(",ro", ",rw"),
    source.replaceAll(COREPACK_ARCHIVE_SHA256, "0".repeat(64)),
    source.replace(COREPACK_ORIGIN, "https://example.invalid/pnpm.tgz"),
    source.replace("rm -rf /root/.cache/node/corepack", ":"),
    source.replace(`braavo-pnpm-9.15.4-${LOCKFILE_SHA256}`, "braavo-pnpm-unbound"),
    source.replace("pnpm fetch --frozen-lockfile", ":"),
  ];
  for (const [index, mutation] of mutations.entries()) {
    assert.throws(
      () => assertOfflineCorepackContract(mutation, `mutation-${index}`),
      `security-property mutation ${index} must be rejected`,
    );
  }
});

// Keep the current Google draft out of the historical deploy allowlist.
test("current Google lineage migration still requires manual review before transport", () => withHarness((h) => {
  assert.ok(existsSync(join(ROOT, "packages/db/prisma/migrations/20261003000000_google_verified_lineage/migration.sql")));
  const result = runDeploy(h, {
    PREVIOUS_RELEASE_COMMIT: AUTHORITATIVE_PREVIOUS_RELEASE,
    FAKE_GIT_DIFF: REVIEWED_SUBSCRIPTION_DIFF,
  });
  assert.equal(result.status, 68);
  assert.match(result.stderr, /migration requires manual review/);
  assert.doesNotMatch(result.calls, /^ssh |^rsync |migrate deploy|up -d|curl /m);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assertNoExternalNetwork(h);
}));


// The exception is reviewed against this complete SQL tree and previous-good;
// synthetic immutable images keep every execution inside the existing harness.
const LINEAGE_PREVIOUS_RELEASE = "f92626f77bd2e94ece64de29031a2b481b881119";
const LINEAGE_CANDIDATE = "bdf311692241911d1f91ed51beea42c4bacfc7ab";
const LINEAGE_PATH = "packages/db/prisma/migrations/20261003000000_google_verified_lineage/migration.sql";
function sealLineageDelta(input, { previous = LINEAGE_PREVIOUS_RELEASE, candidate = RELEASE,
  api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
// The reviewed exception is bound to the candidate's exact SQL tree; later
// migrations in the current checkout must not change this historical fixture.
const LINEAGE_CANDIDATE_MIGRATIONS = 49;
function buildLineageInput(h) {
  const input = join(h.root, "lineage-input");
  useReviewedMigrationSnapshot(h, LINEAGE_CANDIDATE, LINEAGE_CANDIDATE_MIGRATIONS);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"),
    join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeFileSync(join(input, "migration-delta.name-status"), `A\t${LINEAGE_PATH}\n`);
  writeFileSync(join(input, "migration-delta.sha256"),
    `${sha256File(join(input, LINEAGE_PATH))}  ${LINEAGE_PATH}\n`);
  sealLineageDelta(input);
  return input;
}
function runLineageGuard(h, input, { remote = false, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  const context = remote ? {
    delta_previous_release: LINEAGE_PREVIOUS_RELEASE, release_commit: RELEASE,
    api_ref: API, ui_ref: UI,
  } : { PREVIOUS_RELEASE_COMMIT: LINEAGE_PREVIOUS_RELEASE };
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n` +
    'migration_is_eligible "$LINEAGE_INPUT" "$LINEAGE_INPUT/migration-delta.sha256"', {
    cwd: ROOT, encoding: "utf8", timeout: 10_000,
    env: remoteEnvironment(h, { ...context, LINEAGE_INPUT: input, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}
for (const remote of [false, true]) {
  test(`lineage exact reviewed tuple passes ${remote ? "remote" : "local"} admission`, () =>
    withHarness((h) => {
      assert.equal(runLineageGuard(h, buildLineageInput(h), { remote }).status, 0);
    }));
}
test("lineage real previous-to-candidate discovery reaches only the mocked migration sink", () =>
  withHarness((h) => {
    seedComposeIdentity(h, { release: LINEAGE_PREVIOUS_RELEASE });
    useReviewedMigrationSnapshot(h, LINEAGE_CANDIDATE, LINEAGE_CANDIDATE_MIGRATIONS);
    writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
      release: LINEAGE_PREVIOUS_RELEASE, previousRelease: LINEAGE_PREVIOUS_RELEASE,
      tuple: "previous-tuple", api: PREVIOUS_API, ui: PREVIOUS_UI,
      migrationDeltaSha256: "e".repeat(64), result: "success",
    }) + "\n");
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: LINEAGE_PREVIOUS_RELEASE,
      RELEASE_COMMIT: LINEAGE_CANDIDATE, USE_REAL_GIT_DIFF: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
    const committed = JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json")));
    assert.equal(committed.release, LINEAGE_CANDIDATE);
    assert.equal(committed.previousRelease, LINEAGE_PREVIOUS_RELEASE);
    assert.equal(committed.api, API);
    assert.equal(committed.ui, UI);
    assertNoExternalNetwork(h);
  }));

for (const [name, mutate, overrides = {}] of [
  ["different previous-good", (input) => sealLineageDelta(input, { previous: PREVIOUS_RELEASE }),
    { PREVIOUS_RELEASE_COMMIT: PREVIOUS_RELEASE }],
  ["candidate tuple mismatch", (input) => sealLineageDelta(input, { candidate: "2".repeat(40) })],
  ["API tuple mismatch", (input) => sealLineageDelta(input, { api: PREVIOUS_API })],
  ["UI tuple mismatch", (input) => sealLineageDelta(input, { ui: PREVIOUS_UI })],
  ["swapped image roles", (input) => sealLineageDelta(input, { api: UI, ui: API }),
    { API_IMAGE_REF: UI, UI_IMAGE_REF: API }],
  ["lookalike registry host", (input) => sealLineageDelta(input, { api: API.replace("ghcr.io", "ghcrXio") }),
    { API_IMAGE_REF: API.replace("ghcr.io", "ghcrXio") }],
  ["invalid candidate", (input) => sealLineageDelta(input, { candidate: "not-a-sha" }),
    { RELEASE_COMMIT: "not-a-sha" }],
  ["safe-looking changed SQL", (input) => {
    writeFileSync(join(input, LINEAGE_PATH), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
    writeFileSync(join(input, "migration-delta.sha256"), `${sha256File(join(input, LINEAGE_PATH))}  ${LINEAGE_PATH}\n`);
    sealLineageDelta(input);
  }],
  ["SQL whitespace drift", (input) => writeFileSync(join(input, LINEAGE_PATH),
    readFileSync(join(input, LINEAGE_PATH), "utf8") + "\n")],
  ["historical SQL drift", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION),
    readFileSync(join(input, REVIEWED_ENUM_MIGRATION), "utf8") + "\n")],
  ["additional unmanifested SQL", (input) => {
    mkdirSync(join(input, "packages/db/prisma/migrations/20991231000000_extra"));
    writeFileSync(join(input, "packages/db/prisma/migrations/20991231000000_extra/migration.sql"),
      "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  }],
  ["missing historical SQL", (input) => rmSync(join(input, REVIEWED_ENUM_MIGRATION))],
  ["SQL symlink", (input) => {
    rmSync(join(input, LINEAGE_PATH)); symlinkSync(join(ROOT, LINEAGE_PATH), join(input, LINEAGE_PATH));
  }],
  ["migration-directory symlink", (input) => {
    rmSync(join(input, "packages/db/prisma/migrations"), { recursive: true });
    symlinkSync(join(ROOT, "packages/db/prisma/migrations"), join(input, "packages/db/prisma/migrations"));
  }],
  ["manifest symlink", (input) => {
    const content = readFileSync(join(input, "migration-delta.sha256"));
    writeFileSync(join(input, "linked-manifest"), content); rmSync(join(input, "migration-delta.sha256"));
    symlinkSync(join(input, "linked-manifest"), join(input, "migration-delta.sha256"));
  }],
  ["manifest hash drift", (input) => {
    writeFileSync(join(input, "migration-delta.sha256"), `${"0".repeat(64)}  ${LINEAGE_PATH}\n`);
    sealLineageDelta(input);
  }],
  ["duplicate manifest path", (input) => {
    const file = join(input, "migration-delta.sha256"); writeFileSync(file, readFileSync(file, "utf8").repeat(2));
    sealLineageDelta(input);
  }],
  ["blank manifest suffix", (input) => {
    const file = join(input, "migration-delta.sha256"); writeFileSync(file, readFileSync(file, "utf8") + "\n");
    sealLineageDelta(input);
  }],
  ["NUL manifest byte", (input) => {
    const file = join(input, "migration-delta.sha256"); writeFileSync(file, readFileSync(file, "utf8").replace("  ", "\0  "));
    sealLineageDelta(input);
  }],
  ["modified discovery status", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), `M\t${LINEAGE_PATH}\n`); sealLineageDelta(input);
  }],
  ["duplicate discovery path", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), `A\t${LINEAGE_PATH}\n`.repeat(2)); sealLineageDelta(input);
  }],
  ["omitted delta", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), "");
    writeFileSync(join(input, "migration-delta.sha256"), ""); sealLineageDelta(input);
  }],
  ["second manifested path", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), `A\t${LINEAGE_PATH}\nA\t${REVIEWED_ENUM_MIGRATION}\n`);
    writeFileSync(join(input, "migration-delta.sha256"), readFileSync(join(input, "migration-delta.sha256"), "utf8") +
      `${sha256File(join(input, REVIEWED_ENUM_MIGRATION))}  ${REVIEWED_ENUM_MIGRATION}\n`); sealLineageDelta(input);
  }],
  ["conflicting duplicate metadata", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8") + `candidateRelease=${"2".repeat(40)}\n`);
  }],
  ["stale metadata seal", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8").replace("discoverySha256=", "discoverySha256=0"));
  }],
]) test(`lineage denies ${name} without generic policy fallback`, () => withHarness((h) => {
  const input = buildLineageInput(h); mutate(input);
  const result = runLineageGuard(h, input, overrides);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
}));

// Y6: F02 push ownership + notification locale + erasure tombstones, reviewed
// against the 87290e0 production release, plus the data-only device-name
// erasure (Y17, owner decision 2026-10-27). Bound to the 53-file SQL tree of the
// first candidate that carries all four (later migrations need a new review).
const F02_PREVIOUS_RELEASE = "87290e0c743b94293b2f23be4f7fda0b84cc780d";
const F02_CANDIDATE = "0b03b5bd7c707732ac775f57cb6d4c1c7e04eb13";
const F02_CANDIDATE_MIGRATIONS = 53;
const F02_PATHS = [
  "packages/db/prisma/migrations/20261020000000_device_notification_locale/migration.sql",
  "packages/db/prisma/migrations/20261021000000_push_session_ownership/migration.sql",
  "packages/db/prisma/migrations/20261022000000_erasure_tombstones/migration.sql",
  "packages/db/prisma/migrations/20261027000000_device_name_erasure/migration.sql",
];
const f02Manifest = (input, paths = F02_PATHS) => paths.map((path) => `${sha256File(join(input, path))}  ${path}\n`).join("");
function sealF02Delta(input, { previous = F02_PREVIOUS_RELEASE, candidate = RELEASE, api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
function buildF02Input(h) {
  const input = join(h.root, "f02-input");
  useReviewedMigrationSnapshot(h, F02_CANDIDATE, F02_CANDIDATE_MIGRATIONS);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"),
    join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeFileSync(join(input, "migration-delta.name-status"), F02_PATHS.map((path) => `A\t${path}\n`).join(""));
  writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input));
  sealF02Delta(input);
  return input;
}
function runF02Guard(h, input, { remote = false, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  const context = remote ? {
    delta_previous_release: F02_PREVIOUS_RELEASE, release_commit: RELEASE, api_ref: API, ui_ref: UI,
  } : { PREVIOUS_RELEASE_COMMIT: F02_PREVIOUS_RELEASE };
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n` +
    'migration_is_eligible "$F02_INPUT" "$F02_INPUT/migration-delta.sha256"', {
    cwd: ROOT, encoding: "utf8", timeout: 10_000,
    env: remoteEnvironment(h, { ...context, F02_INPUT: input, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}

test("F02/retention SQL is the reviewed bytes and tree the deploy script pins", () => {
  const script = readFileSync(SCRIPT, "utf8");
  for (const path of F02_PATHS) {
    assert.ok(script.includes(`${sha256File(join(ROOT, path))}'`), `${path} hash pinned`);
  }
});
for (const remote of [false, true]) {
  test(`F02/retention exact reviewed tuple passes ${remote ? "remote" : "local"} admission`, () =>
    withHarness((h) => {
      const result = runF02Guard(h, buildF02Input(h), { remote });
      assert.equal(result.status, 0, result.stderr);
    }));
}
test("F02/retention real 87290e0-to-candidate discovery reaches only the mocked migration sink", () =>
  withHarness((h) => {
    seedComposeIdentity(h, { release: F02_PREVIOUS_RELEASE });
    useReviewedMigrationSnapshot(h, F02_CANDIDATE, F02_CANDIDATE_MIGRATIONS);
    writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
      release: F02_PREVIOUS_RELEASE, previousRelease: F02_PREVIOUS_RELEASE,
      tuple: "previous-tuple", api: PREVIOUS_API, ui: PREVIOUS_UI,
      migrationDeltaSha256: "e".repeat(64), result: "success",
    }) + "\n");
    const result = runDeploy(h, {
      PREVIOUS_RELEASE_COMMIT: F02_PREVIOUS_RELEASE, RELEASE_COMMIT: F02_CANDIDATE, USE_REAL_GIT_DIFF: "1",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
    const committed = JSON.parse(readFileSync(join(h.appRoot, "releases/previous-good.json")));
    assert.equal(committed.release, F02_CANDIDATE);
    assert.equal(committed.previousRelease, F02_PREVIOUS_RELEASE);
    assertNoExternalNetwork(h);
  }));
for (const [name, mutate, overrides = {}] of [
  ["different previous-good", (input) => sealF02Delta(input, { previous: PREVIOUS_RELEASE }),
    { PREVIOUS_RELEASE_COMMIT: PREVIOUS_RELEASE }],
  ["candidate tuple mismatch", (input) => sealF02Delta(input, { candidate: "2".repeat(40) })],
  ["single appended byte in reviewed SQL", (input) => writeFileSync(join(input, F02_PATHS[1]),
    readFileSync(join(input, F02_PATHS[1]), "utf8") + "\n")],
  ["resealed safe-looking replacement SQL", (input) => {
    writeFileSync(join(input, F02_PATHS[2]), "CREATE TABLE IF NOT EXISTS erasure_tombstones (id TEXT);\n");
    writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input)); sealF02Delta(input);
  }],
  ["additional unmanifested SQL", (input) => {
    mkdirSync(join(input, "packages/db/prisma/migrations/20991231000000_extra"));
    writeFileSync(join(input, "packages/db/prisma/migrations/20991231000000_extra/migration.sql"),
      "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  }],
  ["additional manifested SQL", (input) => {
    const extra = "packages/db/prisma/migrations/20991231000000_extra/migration.sql";
    mkdirSync(dirname(join(input, extra)));
    writeFileSync(join(input, extra), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
    writeFileSync(join(input, "migration-delta.name-status"), [...F02_PATHS, extra].map((p) => `A\t${p}\n`).join(""));
    writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input, [...F02_PATHS, extra])); sealF02Delta(input);
  }],
  ["missing reviewed SQL", (input) => rmSync(join(input, F02_PATHS[0]))],
  ["pre-Y17 three-file delta without the device-name erasure", (input) => {
    rmSync(dirname(join(input, F02_PATHS[3])), { recursive: true });
    writeFileSync(join(input, "migration-delta.name-status"), F02_PATHS.slice(0, 3).map((p) => `A\t${p}\n`).join(""));
    writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input, F02_PATHS.slice(0, 3))); sealF02Delta(input);
  }],
  ["device-name erasure widened to another column", (input) => {
    writeFileSync(join(input, F02_PATHS[3]), readFileSync(join(input, F02_PATHS[3]), "utf8")
      .replace('"device_name" = NULL WHERE', '"device_name" = NULL, "os_version" = NULL WHERE'));
    writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input)); sealF02Delta(input);
  }],
  ["manifest omits a reviewed path", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), F02_PATHS.slice(1).map((p) => `A\t${p}\n`).join(""));
    writeFileSync(join(input, "migration-delta.sha256"), f02Manifest(input, F02_PATHS.slice(1))); sealF02Delta(input);
  }],
  ["modified discovery status", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), F02_PATHS.map((p) => `M\t${p}\n`).join("")); sealF02Delta(input);
  }],
  ["historical SQL drift", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION),
    readFileSync(join(input, REVIEWED_ENUM_MIGRATION), "utf8") + "\n")],
  ["SQL symlink", (input) => {
    rmSync(join(input, F02_PATHS[2])); symlinkSync(join(ROOT, F02_PATHS[2]), join(input, F02_PATHS[2]));
  }],
  ["stale metadata seal", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8").replace("deltaSha256=", "deltaSha256=0"));
  }],
]) test(`F02/retention denies ${name} without generic policy fallback`, () => withHarness((h) => {
  const input = buildF02Input(h); mutate(input);
  const result = runF02Guard(h, input, overrides);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
}));

// Job lifecycle + approval exact-action (owner deploy decision 2026-11-13). The
// previous release is not pinned (only 40-hex is checked); safety is the exact
// two-file delta plus the exact 55-file candidate migration tree.
const JOBUX_CANDIDATE = "e184e3d32a11ca863b9df11a8520ed9be074580b";
const JOBUX_CANDIDATE_MIGRATIONS = 55;
const JOBUX_PATHS = [
  "packages/db/prisma/migrations/20261108000000_job_lifecycle/migration.sql",
  "packages/db/prisma/migrations/20261108010000_approval_exact_action/migration.sql",
];
const JOBUX_PREVIOUS = "f3f7532".padEnd(40, "0");
const jobuxManifest = (input, paths = JOBUX_PATHS) => paths.map((path) => `${sha256File(join(input, path))}  ${path}\n`).join("");
function sealJobuxDelta(input, { previous = JOBUX_PREVIOUS, candidate = RELEASE, api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
function writeJobuxDelta(input, paths = JOBUX_PATHS) {
  writeFileSync(join(input, "migration-delta.name-status"), paths.map((path) => `A\t${path}\n`).join(""));
  writeFileSync(join(input, "migration-delta.sha256"), jobuxManifest(input, paths));
  sealJobuxDelta(input);
}
function buildJobuxInput(h) {
  const input = join(h.root, "jobux-input");
  useReviewedMigrationSnapshot(h, JOBUX_CANDIDATE, JOBUX_CANDIDATE_MIGRATIONS);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"),
    join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeJobuxDelta(input);
  return input;
}
function runJobuxGuard(h, input, { remote = false, previous = JOBUX_PREVIOUS, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  const context = remote ? {
    delta_previous_release: previous, release_commit: RELEASE, api_ref: API, ui_ref: UI,
  } : { PREVIOUS_RELEASE_COMMIT: previous };
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n` +
    'migration_is_eligible "$JOBUX_INPUT" "$JOBUX_INPUT/migration-delta.sha256"', {
    cwd: ROOT, encoding: "utf8", timeout: 10_000,
    env: remoteEnvironment(h, { ...context, JOBUX_INPUT: input, RELEASE_COMMIT: RELEASE, API_IMAGE_REF: API, UI_IMAGE_REF: UI, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}

test("job-ux SQL is the reviewed bytes and tree the deploy script pins", () => {
  const script = readFileSync(SCRIPT, "utf8");
  for (const path of JOBUX_PATHS) {
    assert.ok(script.includes(`${sha256File(join(ROOT, path))}'`), `${path} hash pinned`);
  }
});
for (const remote of [false, true]) {
  test(`job-ux exact reviewed tuple passes ${remote ? "remote" : "local"} admission`, () =>
    withHarness((h) => {
      const result = runJobuxGuard(h, buildJobuxInput(h), { remote });
      assert.equal(result.status, 0, result.stderr);
    }));
}
test("job-ux accepts any 40-hex previous release but rejects malformed ones", () => withHarness((h) => {
  const input = buildJobuxInput(h);
  sealJobuxDelta(input, { previous: "9".repeat(40) });
  assert.equal(runJobuxGuard(h, input, { previous: "9".repeat(40) }).status, 0);
  sealJobuxDelta(input, { previous: "xyz" });
  assert.equal(runJobuxGuard(h, input, { previous: "xyz" }).status, 1);
}));
for (const [name, mutate, overrides = {}] of [
  ["candidate tuple mismatch", (input) => sealJobuxDelta(input, { candidate: "2".repeat(40) })],
  ["api digest mismatch", (input) => sealJobuxDelta(input, { api: UI })],
  ["ui digest mismatch", (input) => sealJobuxDelta(input, { ui: API })],
  ["previous release meta mismatch", (input) => sealJobuxDelta(input, { previous: "2".repeat(40) })],
  ["single appended byte in reviewed SQL", (input) => writeFileSync(join(input, JOBUX_PATHS[0]),
    readFileSync(join(input, JOBUX_PATHS[0]), "utf8") + "\n")],
  ["resealed replacement SQL", (input) => {
    writeFileSync(join(input, JOBUX_PATHS[1]), 'ALTER TABLE "approvals" ADD COLUMN "nonce" TEXT;\n');
    writeJobuxDelta(input);
  }],
  ["additional unmanifested SQL", (input) => {
    mkdirSync(join(input, "packages/db/prisma/migrations/20991231000000_extra"));
    writeFileSync(join(input, "packages/db/prisma/migrations/20991231000000_extra/migration.sql"),
      "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  }],
  ["additional manifested SQL (older live release)", (input) => {
    const extra = "packages/db/prisma/migrations/20991231000000_extra/migration.sql";
    mkdirSync(dirname(join(input, extra)));
    writeFileSync(join(input, extra), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
    writeJobuxDelta(input, [...JOBUX_PATHS, extra]);
  }],
  ["missing reviewed SQL", (input) => rmSync(join(input, JOBUX_PATHS[0]))],
  ["delta with only one reviewed path", (input) => writeJobuxDelta(input, JOBUX_PATHS.slice(1))],
  ["swapped manifest order", (input) => {
    writeJobuxDelta(input, [JOBUX_PATHS[1], JOBUX_PATHS[0]]);
  }],
  ["swapped discovery order", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), [JOBUX_PATHS[1], JOBUX_PATHS[0]].map((p) => `A\t${p}\n`).join(""));
    sealJobuxDelta(input);
  }],
  ["modified discovery status", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), JOBUX_PATHS.map((p) => `M\t${p}\n`).join("")); sealJobuxDelta(input);
  }],
  ["mixed with F02 reviewed package", (input) => writeJobuxDelta(input, [...F02_PATHS, ...JOBUX_PATHS])],
  ["mixed with lineage reviewed file", (input) => writeJobuxDelta(input, [
    "packages/db/prisma/migrations/20261003000000_google_verified_lineage/migration.sql", ...JOBUX_PATHS])],
  ["historical SQL drift", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION),
    readFileSync(join(input, REVIEWED_ENUM_MIGRATION), "utf8") + "\n")],
  ["SQL symlink", (input) => {
    rmSync(join(input, JOBUX_PATHS[0])); symlinkSync(join(ROOT, JOBUX_PATHS[0]), join(input, JOBUX_PATHS[0]));
  }],
  ["stale metadata seal", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8").replace("deltaSha256=", "deltaSha256=0"));
  }],
]) test(`job-ux denies ${name} without generic policy fallback`, () => withHarness((h) => {
  const input = buildJobuxInput(h); mutate(input);
  const result = runJobuxGuard(h, input, overrides);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
}));

// Connector scope/audience (BRA-DEPLOY-02). Quoted Prisma identifiers fail the
// generic rule; only this exact one-file delta + the exact 56-file tree is admitted.
const CONNECTOR_CANDIDATE = "ec4482e8d22d721966bcd49105065b3c1d13edde";
const CONNECTOR_CANDIDATE_MIGRATIONS = 56;
const CONNECTOR_PATH = "packages/db/prisma/migrations/20261114000000_connector_scope_audience/migration.sql";
const CONNECTOR_PREVIOUS = "9".repeat(40);
function sealConnectorDelta(input, { previous = CONNECTOR_PREVIOUS, candidate = RELEASE, api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
function writeConnectorDelta(input, paths = [CONNECTOR_PATH]) {
  writeFileSync(join(input, "migration-delta.name-status"), paths.map((path) => `A\t${path}\n`).join(""));
  writeFileSync(join(input, "migration-delta.sha256"), paths.map((path) => `${sha256File(join(input, path))}  ${path}\n`).join(""));
  sealConnectorDelta(input);
}
function buildConnectorInput(h) {
  const input = join(h.root, "connector-input");
  useReviewedMigrationSnapshot(h, CONNECTOR_CANDIDATE, CONNECTOR_CANDIDATE_MIGRATIONS);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"),
    join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeConnectorDelta(input);
  return input;
}
function runConnectorGuard(h, input, { remote = false, previous = CONNECTOR_PREVIOUS, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  const context = remote ? {
    delta_previous_release: previous, release_commit: RELEASE, api_ref: API, ui_ref: UI,
  } : { PREVIOUS_RELEASE_COMMIT: previous };
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n` +
    'migration_is_eligible "$CONNECTOR_INPUT" "$CONNECTOR_INPUT/migration-delta.sha256"', {
    cwd: ROOT, encoding: "utf8", timeout: 10_000,
    env: remoteEnvironment(h, { ...context, CONNECTOR_INPUT: input, RELEASE_COMMIT: RELEASE, API_IMAGE_REF: API, UI_IMAGE_REF: UI, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}

test("connector SQL is the reviewed bytes the deploy script pins", () => {
  assert.ok(readFileSync(SCRIPT, "utf8").includes(`${sha256File(join(ROOT, CONNECTOR_PATH))}'`));
});
for (const remote of [false, true]) {
  test(`connector exact reviewed tuple passes ${remote ? "remote" : "local"} admission`, () =>
    withHarness((h) => {
      const result = runConnectorGuard(h, buildConnectorInput(h), { remote });
      assert.equal(result.status, 0, result.stderr);
    }));
}
test("connector rejects a malformed previous release", () => withHarness((h) => {
  const input = buildConnectorInput(h);
  sealConnectorDelta(input, { previous: "xyz" });
  assert.equal(runConnectorGuard(h, input, { previous: "xyz" }).status, 1);
}));
for (const [name, mutate] of [
  ["candidate tuple mismatch", (input) => sealConnectorDelta(input, { candidate: "2".repeat(40) })],
  ["api digest mismatch", (input) => sealConnectorDelta(input, { api: UI })],
  ["single appended byte in reviewed SQL", (input) => writeFileSync(join(input, CONNECTOR_PATH),
    readFileSync(join(input, CONNECTOR_PATH), "utf8") + "\n")],
  ["resealed replacement SQL", (input) => {
    writeFileSync(join(input, CONNECTOR_PATH), 'ALTER TABLE "tenant_connectors" DROP COLUMN "scopes";\n');
    writeConnectorDelta(input);
  }],
  ["additional unmanifested SQL", (input) => {
    mkdirSync(join(input, "packages/db/prisma/migrations/20991231000000_extra"));
    writeFileSync(join(input, "packages/db/prisma/migrations/20991231000000_extra/migration.sql"),
      "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  }],
  ["additional manifested SQL (older live release)", (input) => {
    const extra = "packages/db/prisma/migrations/20991231000000_extra/migration.sql";
    mkdirSync(dirname(join(input, extra)));
    writeFileSync(join(input, extra), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
    writeConnectorDelta(input, [CONNECTOR_PATH, extra]);
  }],
  ["connector mixed with job-ux reviewed pair", (input) => writeConnectorDelta(input, [
    ...JOBUX_PATHS, CONNECTOR_PATH])],
  ["missing reviewed SQL", (input) => rmSync(join(input, CONNECTOR_PATH))],
  ["modified discovery status", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), `M\t${CONNECTOR_PATH}\n`); sealConnectorDelta(input);
  }],
  ["historical SQL drift", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION),
    readFileSync(join(input, REVIEWED_ENUM_MIGRATION), "utf8") + "\n")],
  ["SQL symlink", (input) => {
    rmSync(join(input, CONNECTOR_PATH)); symlinkSync(join(ROOT, CONNECTOR_PATH), join(input, CONNECTOR_PATH));
  }],
  ["stale metadata seal", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8").replace("deltaSha256=", "deltaSha256=0"));
  }],
]) test(`connector denies ${name} without generic policy fallback`, () => withHarness((h) => {
  const input = buildConnectorInput(h); mutate(input);
  const result = runConnectorGuard(h, input);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
}));

// Tenants delete policy (BRA-359). RLS statements never pass the generic rule; this one file is admitted only as
// exactly itself, against the pinned live release v0.2.11, with the exact reviewed candidate migration tree
// (the migration tree of this checkout, so adding any later migration needs a new review of the pinned digest).
const TENANTS_POLICY_PATH = "packages/db/prisma/migrations/20261212100000_tenants_delete_policy/migration.sql";
const TENANTS_POLICY_PREVIOUS = "2f79a920eff70eef74f43bf5cf3592e4e4234ad8";
const TENANTS_POLICY_EXTRA = "packages/db/prisma/migrations/20991231000000_extra/migration.sql";
function sealTenantsPolicyDelta(input, { previous = TENANTS_POLICY_PREVIOUS, candidate = RELEASE, api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
function writeTenantsPolicyDelta(input, paths = [TENANTS_POLICY_PATH], options = {}) {
  writeFileSync(join(input, "migration-delta.name-status"), paths.map((path) => `A\t${path}\n`).join(""));
  writeFileSync(join(input, "migration-delta.sha256"), paths.map((path) => `${sha256File(join(input, path))}  ${path}\n`).join(""));
  sealTenantsPolicyDelta(input, options);
}
function buildTenantsPolicyInput(h) {
  const input = join(h.root, "tenants-policy-input");
  // Preserve the reviewed 68-file tree independently of subsequent migrations.
  useReviewedMigrationSnapshot(h, "9275d8ce310972bed40a7c4636022dea01496737", 68);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"), join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeTenantsPolicyDelta(input);
  return input;
}
function runTenantsPolicyGuard(h, input, { previous = TENANTS_POLICY_PREVIOUS, remote, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  // `remote`: the previous release arrives through the remote path variable (delta_previous_release), which wins over the environment.
  const remoteLine = remote === undefined ? "" : `delta_previous_release='${remote}'\n`;
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n${remoteLine}` +
    'migration_is_eligible "$TP_INPUT" "$TP_INPUT/migration-delta.sha256" || exit "$EXIT_MIGRATION"', {
    cwd: ROOT, encoding: "utf8", timeout: 20_000,
    env: remoteEnvironment(h, { PREVIOUS_RELEASE_COMMIT: previous, TP_INPUT: input, RELEASE_COMMIT: RELEASE, API_IMAGE_REF: API, UI_IMAGE_REF: UI, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}

test("tenants policy SQL is the reviewed bytes the deploy script pins", () => {
  assert.ok(readFileSync(SCRIPT, "utf8").includes(`${sha256File(join(ROOT, TENANTS_POLICY_PATH))}'`));
  assert.ok(readFileSync(join(ROOT, TENANTS_POLICY_PATH), "utf8").includes("CREATE POLICY"));
});
test("tenants policy: device credential migration is outside the reviewed release", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  const path = "packages/db/prisma/migrations/20261217120000_device_credentials/migration.sql";
  mkdirSync(dirname(join(input, path)));
  cpSync(join(ROOT, path), join(input, path));
  writeTenantsPolicyDelta(input, [TENANTS_POLICY_PATH, path]);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));
test("tenants policy: an unpinned RLS migration (CREATE POLICY) is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  const unpinned = "packages/db/prisma/migrations/20991231000000_other_policy/migration.sql";
  mkdirSync(dirname(join(input, unpinned)));
  writeFileSync(join(input, unpinned), "ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;\nCREATE POLICY p ON tenants FOR DELETE USING (true);\n");
  writeTenantsPolicyDelta(input, [unpinned]);
  const result = runTenantsPolicyGuard(h, input);
  assert.equal(result.status, 68, result.stderr);
}));
test("tenants policy: the pinned migration with the right previous release and tree passes", () => withHarness((h) => {
  const result = runTenantsPolicyGuard(h, buildTenantsPolicyInput(h));
  assert.equal(result.status, 0, result.stderr);
}));
test("tenants policy: a single changed byte in the SQL is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  writeFileSync(join(input, TENANTS_POLICY_PATH), readFileSync(join(input, TENANTS_POLICY_PATH), "utf8") + "\n");
  writeTenantsPolicyDelta(input);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));
test("tenants policy: a different previous release is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  const other = "3".repeat(40);
  sealTenantsPolicyDelta(input, { previous: other });
  assert.equal(runTenantsPolicyGuard(h, input, { previous: other }).status, 68);
}));
test("tenants policy: a second migration in the delta is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  mkdirSync(dirname(join(input, TENANTS_POLICY_EXTRA)));
  writeFileSync(join(input, TENANTS_POLICY_EXTRA), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  writeTenantsPolicyDelta(input, [TENANTS_POLICY_PATH, TENANTS_POLICY_EXTRA]);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));
test("tenants policy: an extra unmanifested migration in the tree is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  mkdirSync(dirname(join(input, TENANTS_POLICY_EXTRA)));
  writeFileSync(join(input, TENANTS_POLICY_EXTRA), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));

test("tenants policy: an unpinned migration with only CREATE POLICY is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  const unpinned = "packages/db/prisma/migrations/20991231000000_only_policy/migration.sql";
  mkdirSync(dirname(join(input, unpinned)));
  writeFileSync(join(input, unpinned), "CREATE POLICY p ON tenants FOR DELETE USING (true);\n");
  writeTenantsPolicyDelta(input, [unpinned]);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));
test("tenants policy: an unpinned migration with only ENABLE ROW LEVEL SECURITY is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  const unpinned = "packages/db/prisma/migrations/20991231000000_only_enable/migration.sql";
  mkdirSync(dirname(join(input, unpinned)));
  writeFileSync(join(input, unpinned), 'ALTER TABLE "x" ENABLE ROW LEVEL SECURITY;\n');
  writeTenantsPolicyDelta(input, [unpinned]);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));
for (const [name, options] of [
  ["candidate", { candidate: "4".repeat(40) }],
  ["api digest", { api: `ghcr.io/kocakkmustafa/braavolabs/api@sha256:${"5".repeat(64)}` }],
  ["ui digest", { ui: `ghcr.io/kocakkmustafa/braavolabs/ui@sha256:${"6".repeat(64)}` }],
]) {
  test(`tenants policy: a seal that disagrees with the ${name} is refused with 68`, () => withHarness((h) => {
    const input = buildTenantsPolicyInput(h);
    sealTenantsPolicyDelta(input, options);
    assert.equal(runTenantsPolicyGuard(h, input).status, 68);
  }));
}
test("tenants policy: the previous release arriving through the remote path variable passes, and wins over the environment", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  assert.equal(runTenantsPolicyGuard(h, input, { previous: "", remote: TENANTS_POLICY_PREVIOUS }).status, 0);
  assert.equal(runTenantsPolicyGuard(h, input, { previous: TENANTS_POLICY_PREVIOUS, remote: "3".repeat(40) }).status, 68);
}));
test("tenants policy: the pinned file arriving as a modification (M) is refused with 68", () => withHarness((h) => {
  const input = buildTenantsPolicyInput(h);
  writeFileSync(join(input, "migration-delta.name-status"), `M\t${TENANTS_POLICY_PATH}\n`);
  sealTenantsPolicyDelta(input);
  assert.equal(runTenantsPolicyGuard(h, input).status, 68);
}));

// v0.2.3 ten-migration package (live v0.2.1 ca36025 -> candidate 92473e8). Only
// these exact ten files, against the pinned live release and the exact 65-file tree.
const V023_CANDIDATE = "92473e8e7769292f57846ed5df62a90ed945cf1f";
const V023_CANDIDATE_MIGRATIONS = 65;
const V023_PREVIOUS = "ca360258931bec08da72c6f5beab39a2f1f57678";
const V023_DIRS = [
  "20261114000000_connector_scope_audience", "20261116000000_model_modes",
  "20261116100000_bench_run_status", "20261116200000_company_members",
  "20261116300000_run_owner_delivery", "20261116400000_company_owner_backfill",
  "20261117100000_job_chat_messages", "20261118100000_sandbox_escape_approval",
  "20261118200000_tenant_repositories", "20261118300000_skill_registry",
];
const V023_PATHS = V023_DIRS.map((dir) => `packages/db/prisma/migrations/${dir}/migration.sql`);
function sealV023Delta(input, { previous = V023_PREVIOUS, candidate = RELEASE, api = API, ui = UI } = {}) {
  writeFileSync(join(input, "migration-delta.meta"), [
    `previousRelease=${previous}`, `candidateRelease=${candidate}`, `api=${api}`, `ui=${ui}`,
    `discoverySha256=${sha256File(join(input, "migration-delta.name-status"))}`,
    `deltaSha256=${sha256File(join(input, "migration-delta.sha256"))}`, "",
  ].join("\n"));
}
function writeV023Delta(input, paths = V023_PATHS) {
  writeFileSync(join(input, "migration-delta.name-status"), paths.map((path) => `A\t${path}\n`).join(""));
  writeFileSync(join(input, "migration-delta.sha256"), paths.map((path) => `${sha256File(join(input, path))}  ${path}\n`).join(""));
  sealV023Delta(input);
}
function buildV023Input(h) {
  const input = join(h.root, "v023-input");
  useReviewedMigrationSnapshot(h, V023_CANDIDATE, V023_CANDIDATE_MIGRATIONS);
  mkdirSync(join(input, "packages/db/prisma"), { recursive: true });
  cpSync(join(h.sourceRoot, "packages/db/prisma/migrations"),
    join(input, "packages/db/prisma/migrations"), { recursive: true });
  delete h.sourceRoot;
  writeV023Delta(input);
  return input;
}
function runV023Guard(h, input, { remote = false, previous = V023_PREVIOUS, ...overrides } = {}) {
  const source = readFileSync(SCRIPT, "utf8");
  const entrypoint = source.lastIndexOf('\nif test "${1:-}" = --remote;');
  assert.ok(entrypoint > 0, "isolate definitions without invoking a deployment entrypoint");
  const context = remote ? {
    delta_previous_release: previous, release_commit: RELEASE, api_ref: API, ui_ref: UI,
  } : { PREVIOUS_RELEASE_COMMIT: previous };
  const result = spawnBash(h, `${source.slice(0, entrypoint)}\n` +
    'migration_is_eligible "$V023_INPUT" "$V023_INPUT/migration-delta.sha256"', {
    cwd: ROOT, encoding: "utf8", timeout: 10_000,
    env: remoteEnvironment(h, { ...context, V023_INPUT: input, RELEASE_COMMIT: RELEASE, API_IMAGE_REF: API, UI_IMAGE_REF: UI, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return result;
}

test("v0.2.3 SQL files are the reviewed bytes the deploy script pins", () => {
  const script = readFileSync(SCRIPT, "utf8");
  for (const path of V023_PATHS) {
    assert.ok(script.includes(`'${sha256File(join(ROOT, path))}'`), path);
    assert.ok(script.includes(`'${path}'`), path);
  }
  assert.ok(script.includes(`'${V023_PREVIOUS}'`));
});
for (const remote of [false, true]) {
  test(`v0.2.3 exact reviewed package passes ${remote ? "remote" : "local"} admission`, () =>
    withHarness((h) => {
      const result = runV023Guard(h, buildV023Input(h), { remote });
      assert.equal(result.status, 0, result.stderr);
    }));
}
test("v0.2.3 rejects a different live release", () => withHarness((h) => {
  const input = buildV023Input(h);
  const other = "9".repeat(40);
  sealV023Delta(input, { previous: other });
  assert.equal(runV023Guard(h, input, { previous: other }).status, 1);
  assert.equal(runV023Guard(h, input, { previous: other, remote: true }).status, 1);
}));
test("v0.2.3 rejects a malformed previous release", () => withHarness((h) => {
  const input = buildV023Input(h);
  sealV023Delta(input, { previous: "xyz" });
  assert.equal(runV023Guard(h, input, { previous: "xyz" }).status, 1);
}));
for (const [name, mutate] of [
  ["candidate tuple mismatch", (input) => sealV023Delta(input, { candidate: "2".repeat(40) })],
  ["api digest mismatch", (input) => sealV023Delta(input, { api: UI })],
  ["ui digest mismatch", (input) => sealV023Delta(input, { ui: API })],
  ["single appended byte in a reviewed SQL", (input) => writeFileSync(join(input, V023_PATHS[4]),
    readFileSync(join(input, V023_PATHS[4]), "utf8") + "\n")],
  ["single appended byte in the connector SQL", (input) => writeFileSync(join(input, V023_PATHS[0]),
    readFileSync(join(input, V023_PATHS[0]), "utf8") + "\n")],
  ["resealed replacement SQL", (input) => {
    writeFileSync(join(input, V023_PATHS[5]), "DELETE FROM company_members;\n");
    writeV023Delta(input);
  }],
  ["additional unmanifested SQL", (input) => {
    mkdirSync(join(input, "packages/db/prisma/migrations/20991231000000_extra"));
    writeFileSync(join(input, "packages/db/prisma/migrations/20991231000000_extra/migration.sql"),
      "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
  }],
  ["additional manifested SQL", (input) => {
    const extra = "packages/db/prisma/migrations/20991231000000_extra/migration.sql";
    mkdirSync(dirname(join(input, extra)));
    writeFileSync(join(input, extra), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
    writeV023Delta(input, [...V023_PATHS, extra]);
  }],
  ["missing file in the delta (nine of ten)", (input) => writeV023Delta(input, V023_PATHS.slice(0, 9))],
  ["missing file in the delta (without connector)", (input) => writeV023Delta(input, V023_PATHS.slice(1))],
  ["missing reviewed SQL on disk", (input) => rmSync(join(input, V023_PATHS[7]))],
  ["swapped manifest order", (input) => {
    const [a, b, ...rest] = V023_PATHS; writeV023Delta(input, [b, a, ...rest]);
  }],
  ["swapped discovery order", (input) => {
    const [a, b, ...rest] = V023_PATHS;
    writeFileSync(join(input, "migration-delta.name-status"), [b, a, ...rest].map((p) => `A\t${p}\n`).join(""));
    sealV023Delta(input);
  }],
  ["modified discovery status", (input) => {
    writeFileSync(join(input, "migration-delta.name-status"), V023_PATHS.map((p) => `M\t${p}\n`).join(""));
    sealV023Delta(input);
  }],
  ["mixed with job-ux reviewed pair", (input) => writeV023Delta(input, [...JOBUX_PATHS, ...V023_PATHS])],
  ["mixed with F02 reviewed package", (input) => writeV023Delta(input, [...F02_PATHS, ...V023_PATHS])],
  ["historical SQL drift", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION),
    readFileSync(join(input, REVIEWED_ENUM_MIGRATION), "utf8") + "\n")],
  ["SQL symlink", (input) => {
    rmSync(join(input, V023_PATHS[3])); symlinkSync(join(ROOT, V023_PATHS[3]), join(input, V023_PATHS[3]));
  }],
  ["stale metadata seal", (input) => {
    const file = join(input, "migration-delta.meta"); writeFileSync(file, readFileSync(file, "utf8").replace("deltaSha256=", "deltaSha256=0"));
  }],
]) test(`v0.2.3 denies ${name} without generic policy fallback`, () => withHarness((h) => {
  const input = buildV023Input(h); mutate(input);
  const result = runV023Guard(h, input);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
}));

// ---- reviewed packages: one manifest entry per migration ----
const V0213 = "ad1952cbcf43c782402ed5fa9409a2fb3406cf8f";
const MIGRATIONS = "packages/db/prisma/migrations";
function reviewedPackage(name, constant, previous, candidate, count, candidateMigrations) {
  const entries = readFileSync(SCRIPT, "utf8")
    .match(new RegExp(`^readonly REVIEWED_${constant}_MANIFEST='([^']+)'$`, "m"))[1].split("\n").map((line) => line.split("  "));
  return { name, constant, previous, candidate, count, candidateMigrations, entries, paths: entries.map(([, path]) => path) };
}
const AFTER_V0211 = reviewedPackage("v0.2.11 package", "V0212", "2f79a920eff70eef74f43bf5cf3592e4e4234ad8",
  "56f8dd55f8e659a482ffb2f3d400f4fcf93b9a6d", 70, 137);
const AFTER_V0213 = reviewedPackage("v0.2.13 package", "AFTER_V0213", V0213,
  "ebc93c91fecbcea006bd9b1f96042a8201af6e7b", 68, 205);
// The reviewed tree, extracted once (over a hundred files), independent of later migrations.
function packageSnapshot(pack) {
  if (!pack.tree) {
    pack.tree = mkdtempSync(join(tmpdir(), "braavo-package-"));
    process.on("exit", () => rmSync(pack.tree, { recursive: true, force: true }));
    const archive = spawnSync("git", ["-C", ROOT, "archive", pack.candidate, MIGRATIONS], { maxBuffer: 64 * 1024 * 1024 });
    assert.equal(archive.status, 0, archive.stderr.toString());
    assert.equal(spawnSync("tar", ["-xf", "-", "-C", pack.tree], { input: archive.stdout }).status, 0);
  }
  return pack.tree;
}
function writePackageDelta(pack, input, paths = pack.paths) {
  writeTenantsPolicyDelta(input, paths, { previous: pack.previous });
}
function buildPackageInput(h, pack) {
  const input = join(h.root, "package-input");
  cpSync(packageSnapshot(pack), input, { recursive: true });
  writePackageDelta(pack, input);
  return input;
}
function runPackageGuard(h, input, previous, remote = false) {
  return runTenantsPolicyGuard(h, input, remote ? { previous: "", remote: previous } : { previous });
}
function writeExtra(input, sql = "ALTER TABLE tenants ADD COLUMN extra TEXT;\n") {
  mkdirSync(dirname(join(input, TENANTS_POLICY_EXTRA)));
  writeFileSync(join(input, TENANTS_POLICY_EXTRA), sql);
}
const swap = ([a, b, ...rest]) => [b, a, ...rest];

for (const pack of [AFTER_V0211, AFTER_V0213]) {
  const { name: label, paths, previous: live } = pack;
  const writeDelta = (input, list) => writePackageDelta(pack, input, list);
  const seal = (input, options) => sealTenantsPolicyDelta(input, { previous: live, ...options });

  test(`${label}: every entry names one migration and its exact content`, () => {
    assert.equal(pack.entries.length, pack.count);
    assert.equal(new Set(paths).size, pack.count);
    assert.deepEqual(paths, [...paths].sort());
    for (const [hash, path, ...rest] of pack.entries) {
      assert.equal(rest.length, 0);
      assert.match(path, /^packages\/db\/prisma\/migrations\/\d{14}_[a-z0-9_]+\/migration\.sql$/);
      assert.equal(sha256File(join(ROOT, path)), hash, path);
    }
    const tree = spawnSync("git", ["-C", ROOT, "ls-tree", "-r", "--name-only", pack.candidate, MIGRATIONS],
      { encoding: "utf8" }).stdout.split("\n").filter((path) => path.endsWith("/migration.sql"));
    assert.equal(tree.length, pack.candidateMigrations);
  });
  test(`${label}: the list is what git finds between the release and the reviewed candidate`, () => {
    const diff = spawnSync("git", ["-C", ROOT, "diff", "--name-status", live, pack.candidate, "--", MIGRATIONS], { encoding: "utf8" });
    assert.equal(diff.status, 0, diff.stderr);
    assert.equal(diff.stdout, paths.map((path) => `A\t${path}\n`).join(""));
  });
  for (const remote of [false, true]) {
    test(`${label}: the exact reviewed package passes ${remote ? "remote" : "local"} admission`, () => withHarness((h) => {
      const result = runPackageGuard(h, buildPackageInput(h, pack), live, remote);
      assert.equal(result.status, 0, result.stderr);
    }));
  }
  for (const previous of ["9".repeat(40), "xyz", V023_PREVIOUS, pack === AFTER_V0213 ? AFTER_V0211.previous : V0213]) {
    test(`${label}: refused against another live release (${previous.slice(0, 7)})`, () => withHarness((h) => {
      const input = buildPackageInput(h, pack);
      seal(input, { previous });
      assert.equal(runPackageGuard(h, input, previous).status, 68);
      assert.equal(runPackageGuard(h, input, previous, true).status, 68);
    }));
  }
  for (const [name, mutate] of [
    ["a candidate mismatch", (input) => seal(input, { candidate: "2".repeat(40) })],
    ["an api digest mismatch", (input) => seal(input, { api: UI })],
    ["a ui digest mismatch", (input) => seal(input, { ui: API })],
    ["one appended byte in the first SQL", (input) => writeFileSync(join(input, paths[0]), "\n", { flag: "a" })],
    ["one appended byte in the last SQL", (input) => writeFileSync(join(input, paths.at(-1)), "\n", { flag: "a" })],
    ["a resealed replacement SQL", (input) => {
      writeFileSync(join(input, paths[5]), "DELETE FROM tenants;\n");
      writeDelta(input);
    }],
    ["a resealed replacement the generic rule would admit", (input) => {
      writeFileSync(join(input, paths[5]), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
      writeDelta(input);
    }],
    ["an extra SQL outside the manifest", (input) => writeExtra(input)],
    ["an extra SQL inside the manifest", (input) => {
      writeExtra(input);
      writeDelta(input, [...paths, TENANTS_POLICY_EXTRA]);
    }],
    ["a delta without its last file", (input) => writeDelta(input, paths.slice(0, -1))],
    ["a delta without its first file", (input) => writeDelta(input, paths.slice(1))],
    ["one package file on its own", (input) => writeDelta(input, [paths.at(-1)])],
    ["a reviewed SQL missing on disk", (input) => rmSync(join(input, paths[7]))],
    ["a swapped order", (input) => writeDelta(input, swap(paths))],
    ["a package path only in the discovery list", (input) => {
      writeExtra(input);
      writeDelta(input, [TENANTS_POLICY_EXTRA]);
      writeFileSync(join(input, "migration-delta.name-status"), `A\t${paths[3]}\n`);
      seal(input);
    }],
    ["a package path only in the hash list", (input) => {
      writeExtra(input);
      writeFileSync(join(input, paths[3]), "ALTER TABLE tenants ADD COLUMN extra TEXT;\n");
      writeDelta(input, [paths[3]]);
      writeFileSync(join(input, "migration-delta.name-status"), `A\t${TENANTS_POLICY_EXTRA}\n`);
      seal(input);
    }],
    ["a hash list that names other bytes", (input) => {
      const file = join(input, "migration-delta.sha256"), list = readFileSync(file, "utf8");
      writeFileSync(file, `${"0".repeat(64)}${list.slice(64)}`);
      seal(input);
    }],
    ["files arriving as modifications", (input) => {
      writeFileSync(join(input, "migration-delta.name-status"), paths.map((path) => `M\t${path}\n`).join(""));
      seal(input);
    }],
    ["drift in an older SQL", (input) => writeFileSync(join(input, REVIEWED_ENUM_MIGRATION), "\n", { flag: "a" })],
    ["a symlinked SQL", (input) => {
      rmSync(join(input, paths[3])); symlinkSync(join(ROOT, paths[3]), join(input, paths[3]));
    }],
    ["a symlinked extra folder", (input) => symlinkSync(tmpdir(), dirname(join(input, TENANTS_POLICY_EXTRA)))],
    ["a stale seal", (input) => {
      const file = join(input, "migration-delta.meta");
      writeFileSync(file, readFileSync(file, "utf8").replace("deltaSha256=", "deltaSha256=0"));
    }],
  ]) test(`${label}: refuses ${name}`, () => withHarness((h) => {
    const input = buildPackageInput(h, pack); mutate(input);
    const result = runPackageGuard(h, input, live);
    assert.equal(result.status, 68, result.stderr);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  }));
}

test("v0.2.13 package: a release without a migration still follows v0.2.13", () => withHarness((h) => {
  const input = buildPackageInput(h, AFTER_V0213);
  writePackageDelta(AFTER_V0213, input, []);
  assert.equal(runPackageGuard(h, input, V0213).status, 0);
}));

// ---- the v0.2.13 package on the server: only into the database it was rehearsed for ----
const PACKAGE_NAMES = AFTER_V0213.paths.map((path) => path.split("/").at(-2));
function olderNames() {
  return readdirSync(join(packageSnapshot(AFTER_V0213), MIGRATIONS), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !PACKAGE_NAMES.includes(entry.name)).map((entry) => entry.name);
}
// Stages the real package as the server receives it; `applied` is what the database says is in it.
function preparePackageDeploy(h, applied) {
  const incoming = join(h.appRoot, "incoming", `${RELEASE}.${process.pid}`);
  cpSync(packageSnapshot(AFTER_V0213), incoming, { recursive: true });
  mkdirSync(join(incoming, "ENV"));
  cpSync(join(ROOT, "ENV/compose.prod.yaml"), join(incoming, "ENV/compose.prod.yaml"));
  writePackageDelta(AFTER_V0213, incoming);
  const files = spawnSync("find", [".", "-type", "f"], { cwd: incoming, encoding: "utf8" }).stdout.trim().split("\n").map((file) => file.slice(2)).sort();
  writeFileSync(join(incoming, "release-inputs.sha256"), files.map((file) => `${sha256File(join(incoming, file))}  ${file}\n`).join(""));
  writeFileSync(join(h.appRoot, "releases/previous-good.json"), JSON.stringify({
    release: V0213, previousRelease: AFTER_V0211.previous, tuple: "previous-tuple", api: PREVIOUS_API, ui: PREVIOUS_UI,
    migrationDeltaSha256: "e".repeat(64), result: "success",
  }) + "\n");
  seedComposeIdentity(h, { release: V0213 });
  writeApplied(h, applied);
  return incoming;
}
function writeApplied(h, applied) {
  if (applied) writeFileSync(join(h.state, "applied-migrations"), applied.map((name) => `${name}\n`).join(""));
}
function runPackageDeploy(h, incoming, overrides = {}) {
  const result = spawnSync("bash", [SCRIPT, "--remote", RELEASE, API, UI, h.appRoot, incoming], {
    cwd: ROOT, encoding: "utf8", env: remoteEnvironment(h, { PREVIOUS_RELEASE_COMMIT: V0213, ...overrides }),
  });
  assertNoExternalNetwork(h);
  return { ...result, calls: readFileSync(h.log, "utf8") };
}

test("v0.2.13 package: all its migrations sort after every older one, so a half-done database is a plain beginning", () => {
  const older = olderNames();
  assert.equal(older.length, AFTER_V0213.candidateMigrations - AFTER_V0213.count);
  assert.ok(older.every((name) => name < PACKAGE_NAMES[0]));
});
for (const [name, already] of [["at v0.2.13", 0], ["with the first files already in (second try)", 7], ["with every file in", AFTER_V0213.count]]) {
  test(`v0.2.13 package: a database ${name} gets the migration, after the dump`, () => withHarness((h) => {
    const result = runPackageDeploy(h, preparePackageDeploy(h, [...PACKAGE_NAMES.slice(0, already), ...olderNames()]));
    assert.equal(result.status, 0, result.stderr);
    const [read, dump, migrate] = ["exec -T postgres timeout 30 psql", "pg_dump --no-owner", "run --rm --no-deps api"].map((call) => result.calls.indexOf(call));
    assert.ok(read >= 0 && dump > read && migrate > dump);
    assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
    assert.equal(readCurrentTransition(h), "COMMIT_RELEASE:success");
  }));
}
for (const [name, reason, applied, overrides] of [
  ["without one older migration", "database-state", () => olderNames().slice(1)],
  ["without one older migration but with files of the package", "database-state", () => [...olderNames().slice(1), ...PACKAGE_NAMES.slice(0, 7)]],
  ["with a migration nobody reviewed", "database-state", () => [...olderNames(), "20991231000000_extra"]],
  ["with a gap in the package", "database-state", () => [...olderNames(), PACKAGE_NAMES[0], PACKAGE_NAMES[2]]],
  ["with the whole package and one more", "database-state", () => [...olderNames(), ...PACKAGE_NAMES, "20991231000000_extra"]],
  ["that is empty", "database-state", () => []],
  ["with an index that a stopped build left invalid", "invalid-index", () => [...olderNames(), ...PACKAGE_NAMES.slice(0, 7), "!invalid-index"]],
  ["that cannot be read", "database-read", () => null],
  ["that stops answering", "database-read", () => olderNames(), { FAIL_PRIMITIVE: "psql-timeout" }],
]) test(`v0.2.13 package: a database ${name} is refused before the dump and any change`, () => withHarness((h) => {
  const result = runPackageDeploy(h, preparePackageDeploy(h, applied()), overrides);
  assert.equal(result.status, 68, result.stderr);
  assert.match(result.stdout, new RegExp(`^reviewed package: refused reason=${reason}$`, "m"));
  assert.doesNotMatch(result.stdout + result.stderr, /20991231000000_extra|postgresql:/);
  assert.doesNotMatch(result.calls, /pg_dump/);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.equal(readCurrentTransition(h), "MIGRATE_CANDIDATE:rejected");
  assert.equal(readCurrentRecord(h).migration, "database-not-expected");
}));
test("v0.2.13 package: after a refusal the same release runs once the database is the expected one", () => withHarness((h) => {
  const incoming = preparePackageDeploy(h, olderNames().slice(1));
  const again = `${incoming}1`;
  cpSync(incoming, again, { recursive: true });
  assert.equal(runPackageDeploy(h, incoming).status, 68);
  writeApplied(h, olderNames());
  const result = runPackageDeploy(h, again);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readCurrentTransition(h), "COMMIT_RELEASE:success");
}));
test("the database is only asked for its migrations when the release carries the v0.2.13 package", () => withHarness((h) => {
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.calls, /psql/);
}));

// ---- K-88 exit-code coverage (test only; the script is unchanged) ----

test("EXIT_LOCK 75: a held deploy lock stops the release before any pull, migration or cutover", () => withHarness((h) => {
  const result = runRemote(h, { FAIL_PRIMITIVE: "flock" });
  assert.equal(result.status, 75, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /pull |run --rm --no-deps api|up -d|postgres-backup/);
}));

test("a backup-service start that keeps failing after cutover rolls back the images but cannot verify the rollback: 71", () => withHarness((h) => {
  // Observed behaviour, pinned as a characterisation test: the sticky fake fails the
  // backup start during the rollback as well, and the script then reports EXIT_ROLLBACK
  // (71) rather than 69, after restoring the previous images (cutover count 2).
  const result = runRemote(h, { FAIL_PRIMITIVE: "backup" });
  assert.equal(result.status, 71, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
  // initial cutover plus the verified rollback to the previous digests
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "2");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
}));

function resumeCandidate(h, overrides = {}) {
  seedSuccessfulJournal(h);
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  return runRemote(h, overrides);
}

test("EXIT_MIGRATION 68 on the resume path: a failing migration rolls back and keeps 68", () => withHarness((h) => {
  const result = resumeCandidate(h, { FAIL_PRIMITIVE: "migrate" });
  assert.equal(result.status, 68, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
}));

test("EXIT_HEALTH_ROLLED_BACK 70 on the resume path: unhealthy candidate after the no-op migration rolls back", () => withHarness((h) => {
  const result = resumeCandidate(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "1");
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-ui"), "utf8"), PREVIOUS_UI);
}));

// ─── BRA-117: optional dedicated worker service ────────────────────────────
// SEPARATE_WORKER=true in the host .env turns the topology on. Unset or false: the script behaves as before.
const composeText = () => readFileSync(join(ROOT, "ENV/compose.prod.yaml"), "utf8");
function serviceBlock(name) {
  const lines = composeText().split("\n");
  const start = lines.findIndex((line) => line === `  ${name}:`);
  assert.ok(start >= 0, `service ${name} exists`);
  let end = start + 1;
  while (end < lines.length && !/^  [a-z][a-z0-9-]*:/.test(lines[end]) && !/^[a-z]/.test(lines[end])) end += 1;
  return lines.slice(start, end).join("\n");
}
const envValue = (block, key) => block.match(new RegExp(`^      ${key}: (.*)$`, "m"))?.[1];
const setEnvLines = (h, lines) => writeFileSync(join(h.appRoot, "app/.env"),
  `MIGRATE_DATABASE_URL=postgresql://hermetic\n${lines.map((line) => `${line}\n`).join("")}`);
const setWorkerFlag = (h, value) => setEnvLines(h, value === undefined ? [] : [`SEPARATE_WORKER=${value}`]);
const overrideText = (h) => readFileSync(join(h.appRoot, "releases", RELEASE, "compose.digest-override.yaml"), "utf8");
const cutoverLines = (result) => result.calls.split("\n").filter((line) => /^docker compose .* up -d --no-deps api ui/.test(line));
const assertStoppedBeforeCutover = (h, result, status = 66) => {
  assert.equal(result.status, status, result.stderr);
  assert.equal(readFileSync(join(h.state, "migrate-count"), "utf8"), "0");
  assert.equal(readFileSync(join(h.state, "cutover-count"), "utf8"), "0");
  assert.doesNotMatch(result.calls, /up -d --no-deps/);
};

test("BRA-117 compose: worker service is in the worker profile, runs the API image with the worker entry", () => {
  const worker = serviceBlock("worker");
  const api = serviceBlock("api");
  assert.equal(envValue(worker, "NODE_ENV"), "production");
  assert.equal(worker.match(/^    image: (.*)$/m)[1], api.match(/^    image: (.*)$/m)[1]);
  assert.match(worker, /^    command: \["node", "packages\/api\/dist\/worker\.js"\]$/m);
  assert.match(worker, /^    profiles:\n      - worker$/m);
  assert.match(worker, /^    restart: unless-stopped$/m);
  assert.match(worker, /^    logging: \*default-logging$/m);
  assert.match(worker, /^    read_only: true$/m);
  assert.match(worker, /no-new-privileges:true/);
  assert.doesNotMatch(worker, /^    ports:/m);
  const order = composeText().split("\n").filter((line) => /^  [a-z][a-z0-9-]*:$/.test(line));
  assert.deepEqual(order.slice(order.indexOf("  ui:"), order.indexOf("  otel-collector:") + 1),
    ["  ui:", "  worker:", "  otel-collector:"]);
});

test("BRA-117 compose: worker uses the same database, RLS and queue values as the API and carries no HTTP/billing/OAuth values", () => {
  const worker = serviceBlock("worker");
  const api = serviceBlock("api");
  for (const key of ["DATABASE_URL", "TENANT_CONTEXT_FAIL_CLOSED", "RLS_BIND_SYSTEM_SCOPE", "REDIS_URL", "JWT_SECRET",
    "ENCRYPTION_KEY", "APP_URL", "LLM_PROVIDER", "ANTHROPIC_API_KEY", "CLAUDE_MODEL", "GROQ_API_KEY", "GROQ_TRIAL_MODEL",
    "EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "JOB_STATE_DUAL_WRITE", "SENTRY_DSN", "SENTRY_RELEASE",
    "SENTRY_TRACES_SAMPLE_RATE", "OTEL_EXPORTER_OTLP_ENDPOINT", "LOG_LEVEL", "EMAIL_PROVIDER", "ACCOUNT_MAIL_PROVIDER", "EMAIL_API_KEY", "SENDGRID_API_KEY", "SENDGRID_FROM_EMAIL",
    // lib/outbound-gates.ts and the footer are read by agent tools (runner side), so the legal texts must match.
    "OUTBOUND_LEGAL_SENDER_ADDRESS", "OUTBOUND_LEGAL_UNSUBSCRIBE_TEXT", "VOICE_AI_DISCLOSURE_TEXT", "VOICE_CALL_WINDOW"]) {
    assert.ok(envValue(worker, key), `worker sets ${key}`);
    assert.equal(envValue(worker, key), envValue(api, key), key);
  }
  assert.match(envValue(worker, "OTEL_SERVICE_NAME"), /^\$\{OTEL_WORKER_SERVICE_NAME:-ai-company-os-worker\}$/);
  for (const key of ["API_HOST", "ALLOWED_ORIGINS", "STRIPE_SECRET_KEY", "GOOGLE_CLIENT_SECRET", "APPLE_PRIVATE_KEY", "MARKETPLACE_ADMIN_EMAILS", "RUN_WORKER_ENABLED", "MIGRATE_DATABASE_URL",
    // Account mail leaves from the API only.
    "ACCOUNT_MAIL_GOOGLE_KEY", "ACCOUNT_MAIL_GOOGLE_USER", "ACCOUNT_MAIL_GOOGLE_FROM", "ACCOUNT_MAIL_DAILY_CAP"]) {
    assert.equal(envValue(worker, key), undefined, `worker must not carry ${key}`);
  }
});

test("BRA-112 compose: migrations run as `aicos` until OWNER_DATABASE_URL names another owner, and only the API carries that address", () => {
  const today = "postgresql://aicos:${POSTGRES_PASSWORD}@postgres:5432/aicos_prod?schema=public";
  assert.equal(envValue(serviceBlock("api"), "MIGRATE_DATABASE_URL"), "${OWNER_DATABASE_URL:-" + today + "}");
  const lines = composeText().split("\n").filter((line) => !/^\s*#/.test(line) && line.includes("OWNER_DATABASE_URL"));
  assert.equal(lines.length, 1);
});

test("BRA-112 migration step: an address of aicos_owner without system scope is refused before anything is applied", () => {
  const script = readFileSync(join(ROOT, "scripts/deploy-platform.sh"), "utf8");
  const command = script.match(/^run_candidate_migration\(\) \{[\s\S]*?sh -eu -c \\\n\s+'([^']+)'/m)[1];
  assert.match(command, /; cd \/app\/packages\/db; exec npx prisma migrate deploy$/);
  const run = (url) => spawnSync("sh", ["-eu", "-c", command.replace(/cd \/app.*$/, 'echo "$DATABASE_URL"')],
    { encoding: "utf8", env: { PATH: process.env.PATH, MIGRATE_DATABASE_URL: url } });
  const base = (role) => `postgresql://${role}:x@postgres:5432/aicos_prod?schema=public`;
  for (const url of [base("aicos"), `${base("aicos_owner")}&options=-c%20app.system_scope%3Don`]) {
    assert.equal(run(url).stdout, `${url}\n`);
    assert.equal(run(url).status, 0);
  }
  const refused = run(base("aicos_owner"));
  assert.equal(refused.status, 64);
  assert.equal(refused.stdout, "");
  assert.notEqual(run("").status, 0);
});

test("BRA-117 compose: worker memory does not exceed the API's, health check is not HTTP, stop grace covers the drain", () => {
  const worker = serviceBlock("worker");
  const api = serviceBlock("api");
  const mem = (block) => {
    const [, n, unit] = block.match(/limits:\n(?:\s+#.*\n)*\s+memory: (\d+)([MG])/);
    return Number(n) * (unit === "G" ? 1024 : 1);
  };
  assert.ok(mem(worker) > 0 && mem(worker) <= mem(api), `worker ${mem(worker)}M vs api ${mem(api)}M`);
  const probe = worker.match(/^    healthcheck:\n      test: (.*)$/m)?.[1];
  assert.ok(probe, "worker overrides the image's HTTP health check");
  assert.doesNotMatch(probe, /wget|curl|http|8080/);
  const drain = Number(envValue(worker, "RUN_WORKER_DRAIN_TIMEOUT_MS").match(/:-(\d+)\}/)[1]);
  const grace = Number(worker.match(/^    stop_grace_period: (\d+)s$/m)?.[1]) * 1000;
  // runStandaloneWorker force-exits at drain + 5 s; the grace period must outlast that, with a margin.
  assert.ok(drain >= 1_000 && drain <= 120_000);
  assert.ok(grace >= drain + 5_000 + 2_000, `grace ${grace} ms vs drain ${drain} ms`);
});

test("BRA-117 compose: a worker crash cannot take the API down and merging changes nothing live", () => {
  const api = serviceBlock("api");
  const ui = serviceBlock("ui");
  const worker = serviceBlock("worker");
  assert.doesNotMatch(api, /^\s+worker:/m);
  assert.doesNotMatch(ui, /^\s+worker:/m);
  assert.doesNotMatch(worker, /^\s+api:/m);
  assert.match(worker, /depends_on:\n\s+postgres:\n\s+condition: service_healthy\n\s+redis:\n\s+condition: service_healthy/);
  // Default topology: the API compose block does not mention the switch, so in-process workers stay on.
  assert.doesNotMatch(api, /RUN_WORKER_ENABLED|SEPARATE_WORKER/);
});

test("BRA-117 off: unset or false keeps the cutover, override, journal and health exactly as before", async () => {
  for (const value of [undefined, "false", ""]) {
    await withHarness((h) => {
      setWorkerFlag(h, value);
      const result = runRemote(h);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(cutoverLines(result).length, 1);
      assert.match(cutoverLines(result)[0], / up -d --no-deps api ui$/);
      // The only worker-related call in the off path is the single "is there a stale worker" probe.
      assert.deepEqual(result.calls.split("\n").filter((line) => /worker/.test(line)),
        ["docker inspect --format {{.Id}} aicos-worker"]);
      assert.equal(overrideText(h), `services:\n  api:\n    image: ${API}\n  ui:\n    image: ${UI}\n`);
      assert.doesNotMatch(readFileSync(join(h.appRoot, "releases", RELEASE, "release.json"), "utf8"), /orker/);
      assert.equal(existsSync(join(h.state, "active-worker")), false);
    });
  }
});

test("BRA-117 on: the cutover includes the worker with the API digest, the API stops consuming, journal records the worker", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(cutoverLines(result)[0], / --profile worker up -d --no-deps api ui worker$/);
  assert.equal(overrideText(h),
    `services:\n  api:\n    image: ${API}\n    environment:\n      RUN_WORKER_ENABLED: "false"\n  ui:\n    image: ${UI}\n  worker:\n    image: ${API}\n`);
  assert.equal(readFileSync(join(h.state, "active-worker"), "utf8"), API);
  const record = readCurrentRecord(h);
  assert.equal(record.worker, API);
  assert.equal(record.previousWorker, "");
  assert.equal(record.result, "success");
  assertNoExternalNetwork(h);
}));

test("BRA-117 on: the image list read before the cutover includes the worker profile", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.calls, /docker compose .*--profile worker --profile backup config --images/);
  const lines = result.calls.split("\n");
  assert.ok(lines.findIndex((l) => l.includes("config --images")) < lines.findIndex((l) => l.includes("up -d --no-deps")));
}));

test("BRA-117 on: readiness waits for the worker and a worker that is not healthy rolls the release back", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h, { FAKE_TARGET_WORKER_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.match(result.calls, /docker inspect --format \{\{\.State\.Running\}\}:.* aicos-worker/);
}));

test("BRA-117 on: a worker that starts slowly is waited for", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h, { FAKE_TARGET_WORKER_HEALTH: "starting-once" });
  assert.equal(result.status, 0, result.stderr);
}));

test("BRA-117 on: a worker running another digest than the API is a stop after cutover and is rolled back", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h, { FAKE_DIGEST_MISMATCH: "worker" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
}));

test("BRA-117 on: rollback brings the previous worker image back and keeps the API off the queue", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  writeFileSync(join(h.state, "active-worker"), PREVIOUS_API);
  const result = runRemote(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-worker"), "utf8"), PREVIOUS_API);
  assert.equal(overrideText(h),
    `services:\n  api:\n    image: ${PREVIOUS_API}\n    environment:\n      RUN_WORKER_ENABLED: "false"\n  ui:\n    image: ${PREVIOUS_UI}\n  worker:\n    image: ${PREVIOUS_API}\n`);
  assert.equal(readTransitions(h).find((t) => t.state === "CUTOVER").previousWorker, PREVIOUS_API);
  assert.equal(readCurrentTransition(h), "ROLLBACK_APPLICATION:restored");
}));

test("BRA-117 on: first enablement that fails rolls back to the in-process topology (worker removed, API consuming again)", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.match(result.calls, / rm -sf worker$/m);
  assert.equal(existsSync(join(h.state, "active-worker")), false);
  assert.equal(overrideText(h), `services:\n  api:\n    image: ${PREVIOUS_API}\n  ui:\n    image: ${PREVIOUS_UI}\n`);
  assert.equal(readCurrentTransition(h), "ROLLBACK_APPLICATION:restored");
}));

test("BRA-117 on: an API that would still consume the queue stops the release before migration and cutover", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  assertStoppedBeforeCutover(h, runRemote(h, { FAKE_RENDER_API_CONSUMES: "1" }));
}));

test("BRA-117 on: a staged compose without the worker service stops the release before migration and cutover", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  assertStoppedBeforeCutover(h, runRemote(h, { FAKE_WORKER_SERVICE_MISSING: "1" }));
}));

test("BRA-117 on: an unknown SEPARATE_WORKER value stops the release before anything runs", () => withHarness((h) => {
  setWorkerFlag(h, "yes");
  const result = runRemote(h);
  assertStoppedBeforeCutover(h, result);
  assert.doesNotMatch(result.calls, /docker pull|config --images/);
}));

// Turning the switch off again after a deploy with it on: a worker with the old image must not keep
// consuming next to an API that consumes the queue again. The worker is removed in the cutover step
// (worker first, then the API comes up consuming), not earlier: a migration that fails leaves the
// working topology untouched instead of leaving the queue without any consumer.
const workerCalls = (result) => result.calls.split("\n");
test("BRA-117 off after on: a stale worker is removed right before the API comes back up consuming", () => withHarness((h) => {
  setWorkerFlag(h, "false");
  writeFileSync(join(h.state, "active-worker"), PREVIOUS_API);
  const result = runRemote(h);
  assert.equal(result.status, 0, result.stderr);
  const lines = workerCalls(result);
  const rm = lines.findIndex((l) => / --profile worker rm -sf worker$/.test(l));
  const up = lines.findIndex((l) => / up -d --no-deps api ui$/.test(l));
  const migrate = lines.findIndex((l) => l.includes("run --rm --no-deps api"));
  assert.ok(migrate >= 0 && rm > migrate && up > rm, `migrate ${migrate} < rm ${rm} < up ${up}`);
  assert.equal(existsSync(join(h.state, "active-worker")), false);
  assert.equal(overrideText(h), `services:\n  api:\n    image: ${API}\n  ui:\n    image: ${UI}\n`);
}));

test("BRA-117 off after on: a failing migration leaves the stale worker alone (no consumer gap)", () => withHarness((h) => {
  setWorkerFlag(h, undefined);
  writeFileSync(join(h.state, "active-worker"), PREVIOUS_API);
  const result = runRemote(h, { FAIL_PRIMITIVE: "migrate" });
  assert.equal(result.status, 68, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-worker"), "utf8"), PREVIOUS_API);
  assert.doesNotMatch(result.calls, /rm -sf worker/);
}));

test("BRA-117 off after on: a failed cutover rolls back with the worker still removed", () => withHarness((h) => {
  setWorkerFlag(h, "false");
  writeFileSync(join(h.state, "active-worker"), PREVIOUS_API);
  const result = runRemote(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(existsSync(join(h.state, "active-worker")), false);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
  assert.equal(readCurrentTransition(h), "ROLLBACK_APPLICATION:restored");
}));

test("BRA-117 off after on: a container named aicos-worker of another compose project stops the release before anything runs (66)", () => withHarness((h) => {
  setWorkerFlag(h, undefined);
  writeFileSync(join(h.state, "active-worker"), PREVIOUS_API);
  assertStoppedBeforeCutover(h, runRemote(h, { FAKE_COMPOSE_IDENTITY_MISMATCH_CONTAINER: "aicos-worker", FAKE_COMPOSE_PROJECT: "other" }));
}));

test("BRA-117 on: `export` and spaces around the equals sign are parsed, not silently read as off", async () => {
  for (const line of ["export SEPARATE_WORKER=true", "SEPARATE_WORKER = true", 'SEPARATE_WORKER="true"', "  SEPARATE_WORKER=true  "]) {
    await withHarness((h) => {
      setEnvLines(h, [line]);
      const result = runRemote(h);
      assert.equal(result.status, 0, `${line}: ${result.stderr}`);
      assert.match(cutoverLines(result)[0], / --profile worker up -d --no-deps api ui worker$/, line);
    });
  }
});

test("BRA-117 on: the last SEPARATE_WORKER line wins and an inline comment value is refused", async () => {
  await withHarness((h) => {
    setEnvLines(h, ["SEPARATE_WORKER=true", "SEPARATE_WORKER=false"]);
    const result = runRemote(h);
    assert.equal(result.status, 0, result.stderr);
    assert.match(cutoverLines(result)[0], / up -d --no-deps api ui$/);
  });
  await withHarness((h) => {
    setEnvLines(h, ["SEPARATE_WORKER=true # worker"]);
    assertStoppedBeforeCutover(h, runRemote(h));
  });
});

test("BRA-117 on: a drain timeout longer than the compose stop grace allows stops the release (66); off ignores it", async () => {
  await withHarness((h) => {
    setEnvLines(h, ["SEPARATE_WORKER=true", "RUN_WORKER_DRAIN_TIMEOUT_MS=45000"]);
    assertStoppedBeforeCutover(h, runRemote(h));
  });
  await withHarness((h) => {
    setEnvLines(h, ["SEPARATE_WORKER=true", "RUN_WORKER_DRAIN_TIMEOUT_MS=30000"]);
    assert.equal(runRemote(h).status, 0);
  });
  await withHarness((h) => {
    setEnvLines(h, ["RUN_WORKER_DRAIN_TIMEOUT_MS=45000"]);
    assert.equal(runRemote(h).status, 0);
  });
});

test("YENI-12: production compose leaves SENTRY_RELEASE empty by default so the image commit names the release", () => {
  const compose = readFileSync(join(ROOT, "ENV/compose.prod.yaml"), "utf8");
  const lines = compose.match(/^\s+SENTRY_RELEASE:.*$/gm) ?? [];
  assert.equal(lines.length, 3, "api, ui and worker each pass SENTRY_RELEASE");
  for (const line of lines) assert.match(line, /^\s+SENTRY_RELEASE: \$\{SENTRY_RELEASE:-\}$/, `no fixed release default: ${line.trim()}`);
});

test("BRA-117 on: a drain timeout the script cannot read as plain digits stops the release (66), fail-closed", async () => {
  // Number("4.5e4") is 45000 in the worker, above the stop grace; the guard must not skip it.
  for (const value of ["4.5e4", "45000ms", "-1", "3e4", "0x7530"]) {
    await withHarness((h) => {
      setEnvLines(h, ["SEPARATE_WORKER=true", `RUN_WORKER_DRAIN_TIMEOUT_MS=${value}`]);
      assertStoppedBeforeCutover(h, runRemote(h));
    });
  }
});

test("BRA-117 on: first-enablement rollback removes the worker BEFORE the API comes back up consuming", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  const result = runRemote(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  const lines = workerCalls(result);
  const rm = lines.findIndex((l) => / rm -sf worker$/.test(l));
  const ups = lines.map((l, i) => (/ up -d --no-deps api ui$/.test(l) ? i : -1)).filter((i) => i >= 0);
  assert.equal(ups.length, 1, "only the rollback brings the API up without the worker");
  assert.ok(rm >= 0 && rm < ups[0], `rm ${rm} before rollback up ${ups[0]}`);
}));

test("BRA-117 on: after a restart the rollback target is the worker recorded in the journal, not the already replaced live one", () => withHarness((h) => {
  setWorkerFlag(h, "true");
  seedSuccessfulJournal(h);
  const journal = join(h.appRoot, "releases", RELEASE, "release.json");
  const record = JSON.parse(readFileSync(journal, "utf8"));
  writeFileSync(journal, JSON.stringify({ ...record, worker: API, previousWorker: PREVIOUS_API, previousWorkerContainer: "old-worker" }) + "\n");
  writeFileSync(join(h.state, "active-api"), API);
  writeFileSync(join(h.state, "active-ui"), UI);
  writeFileSync(join(h.state, "active-worker"), API);
  const result = runRemote(h, { FAKE_TARGET_API_HEALTH: "unhealthy" });
  assert.equal(result.status, 70, result.stderr);
  assert.equal(readFileSync(join(h.state, "active-worker"), "utf8"), PREVIOUS_API);
  assert.equal(readFileSync(join(h.state, "active-api"), "utf8"), PREVIOUS_API);
}));


// BRA-248. Offline only, including the signing identity (synthetic attestations).
import { buildPlan, cleanupPlan, privateImages, rehearse } from "./private-ghcr.mjs";

const signingId = "sha256:" + "9".repeat(64);
const target = privateImages(API.split("@")[1], UI.split("@")[1], true);
const prior = { api: PREVIOUS_API, ui: PREVIOUS_UI, worker: PREVIOUS_API };

function syntheticRelease(release, refs) {
  const root = "/opt/braavolabs/releases/" + release;
  const workingDir = root + "/input/ENV";
  const files = [workingDir + "/compose.prod.yaml", root + "/compose.digest-override.yaml"];
  return { release, ...refs, signatureValid: true, labels: {
    api: { workingDir, files: [...files, signingId], canonical: true },
    ui: { workingDir, files, canonical: true },
  } };
}

test("GHCR publisher and Compose agree on API, UI and worker before and after cutover", () => {
  const workflow = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
  const compose = readFileSync(join(ROOT, "ENV/compose.prod.yaml"), "utf8");
  const deploy = readFileSync(SCRIPT, "utf8");
  for (const service of ["api", "ui", "worker"]) {
    const role = service === "worker" ? "api" : service;
    const blockStart = "if: matrix.service == '" + role + "'\n        id: build-" + role;
    const step = workflow.split(blockStart)[1].split("\n      - name:")[0];
    assert.ok(step.includes("file: ENV/Dockerfile." + role));
    assert.deepEqual(step.split("tags: |\n")[1].split("          cache-from:")[0].trim().split(/\n +/),
      ["${{ steps.tag.outputs.tag }}", "latest"].map(tag =>
        "${{ env.REGISTRY }}/${{ steps.tag.outputs.prefix }}/" + role + ":" + tag));
    const upper = role.toUpperCase();
    assert.ok(workflow.includes(upper + "_DIGEST: ${{ steps.build-" + role + ".outputs.digest }}"));
    assert.ok(workflow.includes(role + '_digest="$(cat "$RUNNER_TEMP/image-digests/image-digest-' + role + '/' + role + '.digest")"'));
    assert.ok(workflow.includes(upper + '_IMAGE_REF="${IMAGE_PREFIX,,}/' + role + '@${' + role + '_digest}"'));
    const block = compose.split("\n  " + service + ":\n")[1].split(/\n  [a-z]/)[0];
    assert.ok(block.includes("image: ghcr.io/kocakkmustafa/braavolabs/" + role + ":${IMAGE_TAG:-latest}"));
    assert.equal(target[service], "ghcr.io/kocakkmustafa/braavolabs-private/" + role + "@" + (role === "api" ? API : UI).split("@")[1]);
    assert.ok(deploy.includes("resolve_running_ref aicos-" + service + " ghcr.io/kocakkmustafa/braavolabs/" + role));
  }
  assert.ok(deploy.includes('"$expected_config") extras=\'\' ;;'));
});

const good = { release: PREVIOUS_RELEASE, ...prior };
const published = { release: RELEASE, ...target };

for (const worker of [false, true]) {
  test("GHCR exact journal and rollback, dedicated worker " + worker, () => {
    const before = worker ? prior : { api: prior.api, ui: prior.ui };
    const after = privateImages(API.split("@")[1], UI.split("@")[1], worker);
    const plan = rehearse(syntheticRelease(PREVIOUS_RELEASE, before), syntheticRelease(RELEASE, after), signingId,
      { release: PREVIOUS_RELEASE, ...before }, { release: RELEASE, ...after });
    assert.deepEqual(plan.signing, { cutover: signingId, rollback: signingId });
    assert.deepEqual(plan.cutover, after);
    assert.deepEqual(plan.rollback, before);
    assert.deepEqual(plan.journal, { release: RELEASE, ...after, previousApi: prior.api,
      previousUi: prior.ui, ...(worker ? { previousWorker: prior.api } : {}) });
  });
}

test("GHCR rejects substituted repository, role, digest, worker or signing evidence", () => {
  const current = syntheticRelease(PREVIOUS_RELEASE, prior);
  const next = syntheticRelease(RELEASE, target);
  assert.throws(() => rehearse({ ...current, ui: UI }, next, signingId, good, published));
  assert.throws(() => rehearse(current, { ...next, ui: target.ui.replace(/b{64}/, "d".repeat(64)) }, signingId, good, published));
  for (const api of [prior.api, target.ui, target.api + "\n", target.api + "0",
    target.api.replace("private", "private2"), target.api.replace("ghcr.io", "ghcrXio"),
    target.api.split("@")[0] + ":latest"]) {
    assert.throws(() => rehearse(current, { ...next, api, worker: api }, signingId, good, { ...published, api, worker: api }));
  }
  for (const change of [{ ui: prior.ui }, { worker: target.ui }, { worker: undefined }, { signatureValid: false }]) {
    assert.throws(() => rehearse(current, { ...next, ...change }, signingId, good, { ...published, ...change }));
  }
  for (const record of [current, next]) {
    for (const mutate of [
      labels => labels.api.files.pop(), labels => labels.api.files.reverse(),
      labels => labels.api.files.push(signingId), labels => labels.ui.files.push(signingId),
      labels => labels.api.files[2] = "sha256:" + "8".repeat(64),
      labels => labels.ui.workingDir += "/.", labels => labels.api.canonical = false,
      labels => labels.ui.files[0] = "/other/compose.prod.yaml",
    ]) {
      const a = structuredClone(current), b = structuredClone(next);
      mutate((record === current ? a : b).labels);
      assert.throws(() => rehearse(a, b, signingId, good, published));
    }
  }
});

test("GHCR cleanup preserves both generations, aliases, containers and foreign rows", () => {
  const { journal } = rehearse(syntheticRelease(PREVIOUS_RELEASE, prior), syntheticRelease(RELEASE, target), signingId, good, published);
  const id = n => "sha256:" + String(n).repeat(64);
  const rows = [prior.api, prior.ui, target.api, target.ui, API, UI,
    target.ui.replace(/b{64}/, "f".repeat(64)), SIDECAR].map((ref, i) => ({ ref, id: id(i) }));
  rows.push({ id: id(5), ref: "other:alias" });
  assert.deepEqual(cleanupPlan([journal], rows, [id(4)], good), [id(6)]);
  assert.throws(() => cleanupPlan([journal], rows.slice(1), [], good));
  assert.throws(() => cleanupPlan([journal], [...rows, rows[0]], [], good));
  assert.throws(() => cleanupPlan([{ ...journal, previousWorker: target.api }], rows, [], good));
  assert.deepEqual(cleanupPlan([journal], rows, [id(6)], { api: API, ui: UI }), []);
  assert.deepEqual(cleanupPlan([journal], [...rows, { ...rows[6], id: id(9) }], [id(4)], good), []);
});

for (const service of ["api", "ui"]) {
  test("GHCR clean, isolated " + service + " context and redacted receipt", () => {
    const names = service === "ui" ? ["ui", "core"] :
      ["api", "db", "core", "braavo-core", "memory", "integrations", "connector-sdk"];
    const paths = ["ENV/Dockerfile." + service, "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml",
      "tsconfig.base.json", ...names.flatMap(name => ["package.json", "tsconfig.json", name === "db" ? "prisma/schema.prisma" :
        name === "ui" ? "app/layout.tsx" : "src/index.ts"].map(file => "packages/" + name + "/" + file))];
    const bytes = Buffer.from("synthetic");
    const blob = { mode: "100644", bytes, scannedClean: true };
    const hash = "sha256:" + createHash("sha256").update(bytes).digest("hex");
    const approved = new Map(paths.map(path => [path, hash]));
    const blobs = new Map(paths.map(path => [path, blob]));
    for (const path of paths) {
      const incomplete = new Map(approved), partial = new Map(blobs);
      incomplete.delete(path);
      partial.delete(path);
      assert.throws(() => buildPlan(service, incomplete, partial));
    }
    const plan = buildPlan(service, approved, blobs);
    assert.equal(plan.repository, target[service].split("@")[0]);
    assert.deepEqual(plan.context, paths);
    assert.deepEqual(plan.receipt, { service, verifiedFiles: paths.length });
    assert.equal(plan.noCache, true);
    assert.deepEqual([...plan.cacheFrom, ...plan.cacheTo, ...plan.secrets], []);
    for (const path of [".env", ".npmrc", "x.pem", "../api/test.ts", "node_modules/x.js", "dist/x.js", ".next/x.js", "secrets/x.json"]) {
      const bad = "packages/" + service + "/" + path;
      assert.throws(() => buildPlan(service, new Map(approved).set(bad, hash), new Map(blobs).set(bad, blob)));
    }
    for (const change of [{ mode: "120000" }, { scannedClean: false }, { bytes: Buffer.from("changed") }]) {
      assert.throws(() => buildPlan(service, approved, new Map(blobs).set(paths[0], { ...blob, ...change })));
    }
    assert.throws(() => buildPlan(service, approved, new Map(blobs).set("extra", blob)));
  });
}
