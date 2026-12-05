// BRA-174 step 2: scripts/app-role-cutover-run.sh (the main account's local runner) against a throw-away git checkout and a fake `ssh`.
// What is locked here:
//  1. every refusal (bad mode / sha / target, not main, HEAD != approved sha, HEAD not in origin/main, dirty tracked file, untracked file,
//     apply without a check marker, marker of another sha, marker older than 24 h) exits 2 and sends NOTHING (the ssh shim is never started);
//  2. what is sent: three assignments, then app-role-cutover-remote.sh byte for byte; ssh runs with strict host key checking, BatchMode, `--`
//     before the target, and `bash -s -- <mode>`;
//  3. only fixed `key=value` lines of the remote reach stdout; anything else (a 64-hex line, free text, a URL) is dropped and only counted;
//     ssh stderr is discarded;
//  4. the check marker is written only after a `check` that exited 0 AND printed result=PRECHECK-PASS; apply then passes the gate;
//  5. exit codes: remote 10 -> 10, 20 -> 20, any other ssh failure -> 30; `rollback` needs no marker.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const RUNNER = read("scripts/app-role-cutover-run.sh");
const REMOTE = read("scripts/app-role-cutover-remote.sh");
const VERIFY = read("packages/db/scripts/app-role-verify.sql");
const EXPECTED = read("packages/db/scripts/app-role-verify.expected-nologin.txt");
const LEAK = "0123456789abcdef".repeat(4); // a 64-hex line a hostile or broken remote might print: it must never reach stdout

let tmp, repo, binDir, state, sha;
const git = (...a) => {
  const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...a], { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${a.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

before(() => {
  tmp = mkdtempSync(join(tmpdir(), "braavo-cutover-run-"));
  repo = join(tmp, "repo");
  state = join(tmp, "state");
  binDir = join(tmp, "bin");
  mkdirSync(binDir);
  for (const [rel, body] of [
    ["scripts/app-role-cutover-run.sh", RUNNER],
    ["scripts/app-role-cutover-remote.sh", REMOTE],
    ["packages/db/scripts/app-role-verify.sql", VERIFY],
    ["packages/db/scripts/app-role-verify.expected-nologin.txt", EXPECTED],
  ]) {
    mkdirSync(dirname(join(repo, rel)), { recursive: true });
    writeFileSync(join(repo, rel), body);
  }
  chmodSync(join(repo, "scripts/app-role-cutover-run.sh"), 0o755);
  git("init", "-q", "-b", "main");
  git("add", "--", "scripts", "packages");
  git("commit", "-q", "-m", "fixture");
  sha = git("rev-parse", "HEAD");
  git("update-ref", "refs/remotes/origin/main", sha);
  // fake ssh: records argv + stdin; behaviour from files in $FAKE_DIR
  writeFileSync(join(binDir, "ssh"), `#!/bin/bash
F="$FAKE_DIR"
echo "started" >> "$F/started.log"
printf '%s\\n' "$@" > "$F/argv.txt"
cat > "$F/stdin.txt"
cat "$F/remote_out.txt" 2>/dev/null
echo "free text with a secret-looking value $(cat "$F/leak.txt" 2>/dev/null)" >&2
exit "$(cat "$F/remote_code.txt" 2>/dev/null || echo 0)"
`);
  chmodSync(join(binDir, "ssh"), 0o755);
});
after(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true }); // exact test-created directory only
});

function setRemote({ out = "run_mode=check\nresult=PRECHECK-PASS\n", code = 0 } = {}) {
  const fake = join(tmp, "fake");
  mkdirSync(fake, { recursive: true });
  writeFileSync(join(fake, "remote_out.txt"), out);
  writeFileSync(join(fake, "remote_code.txt"), String(code));
  writeFileSync(join(fake, "leak.txt"), LEAK);
  rmSync(join(fake, "started.log"), { force: true });
  return fake;
}
function run(mode, shaArg = sha, { target = "deploy@host.example.test", cwd = repo, extra = {} } = {}) {
  const fake = join(tmp, "fake");
  return spawnSync("bash", [join(repo, "scripts/app-role-cutover-run.sh"), mode, shaArg], {
    cwd, encoding: "utf8", timeout: 60_000,
    env: {
      PATH: `${binDir}:/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin`, HOME: tmp, FAKE_DIR: fake, CUTOVER_STATE_DIR: state,
      ...(target ? { CUTOVER_SSH_TARGET: target } : {}), ...extra,
    },
  });
}
const sent = () => existsSync(join(tmp, "fake", "started.log"));
const stdinSent = () => readFileSync(join(tmp, "fake", "stdin.txt"), "utf8");
const argv = () => readFileSync(join(tmp, "fake", "argv.txt"), "utf8").split("\n").filter(Boolean);
const refusedWith = (r, reason) => {
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`refused=${reason}`));
  assert.equal(sent(), false, "a refusal must send nothing");
};

test("refusals: bad mode, bad sha, missing or malformed target", () => {
  setRemote();
  refusedWith(run("destroy"), "bad-mode");
  refusedWith(run("check", "abc123"), "bad-approved-sha");
  refusedWith(run("check", sha, { target: "" }), "ssh-target-missing-or-malformed");
  refusedWith(run("check", sha, { target: "-oProxyCommand=evil@host" }), "ssh-target-missing-or-malformed");
  refusedWith(run("check", sha, { target: "a b@host" }), "ssh-target-missing-or-malformed");
});

test("refusals: sha differs from HEAD, HEAD not in origin/main", () => {
  setRemote();
  refusedWith(run("check", "b".repeat(40)), "head-differs-from-approved-sha");
  git("update-ref", "refs/remotes/origin/main", git("commit-tree", "HEAD^{tree}", "-m", "elsewhere"));
  refusedWith(run("check"), "head-not-in-origin-main");
  git("update-ref", "refs/remotes/origin/main", sha);
});

test("refusals: dirty tracked file, untracked file, other branch", () => {
  setRemote();
  const f = join(repo, "scripts/app-role-cutover-remote.sh");
  writeFileSync(f, REMOTE + "# local edit\n");
  refusedWith(run("check"), "working-tree-not-clean");
  writeFileSync(f, REMOTE);
  writeFileSync(join(repo, "stray.txt"), "x");
  refusedWith(run("check"), "working-tree-not-clean");
  rmSync(join(repo, "stray.txt"));
  git("checkout", "-q", "-b", "other");
  refusedWith(run("check"), "not-on-main");
  git("checkout", "-q", "main");
  git("branch", "-q", "-d", "other");
});

test("apply is refused without a check marker, with a marker of another sha, and with a marker older than 24 h", () => {
  setRemote({ out: "run_mode=apply\nresult=PASS\n" });
  rmSync(state, { recursive: true, force: true });
  refusedWith(run("apply"), "no-check-pass-for-this-sha");
  mkdirSync(state, { recursive: true });
  writeFileSync(join(state, "check-pass-" + "c".repeat(40)), "");
  refusedWith(run("apply"), "no-check-pass-for-this-sha");
  const old = join(state, "check-pass-" + sha);
  writeFileSync(old, "");
  const stale = new Date(Date.now() - 25 * 3600 * 1000);
  utimesSync(old, stale, stale);
  refusedWith(run("apply"), "check-pass-older-than-24h");
  rmSync(state, { recursive: true, force: true });
});

test("check sends the three assignments then the remote script unchanged, over a strict ssh command", () => {
  setRemote();
  const r = run("check", sha, { extra: { CUTOVER_SSH_IDENTITY_FILE: "/nonexistent/key-file-name", CUTOVER_SSH_KNOWN_HOSTS_FILE: "/nonexistent/known-hosts" } });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = stdinSent();
  const lines = body.split("\n");
  assert.equal(lines[0], `APPROVED_SHA=${sha}`);
  assert.equal(lines[1], "VERIFY_SQL_B64=" + Buffer.from(VERIFY).toString("base64"));
  assert.equal(lines[2], "EXPECTED_B64=" + Buffer.from(EXPECTED).toString("base64"));
  assert.equal(lines.slice(3).join("\n"), REMOTE, "the remote script goes over byte for byte");
  const a = argv();
  for (const want of ["BatchMode=yes", "StrictHostKeyChecking=yes", "IdentitiesOnly=yes", "UserKnownHostsFile=/nonexistent/known-hosts", "/nonexistent/key-file-name"]) {
    assert.ok(a.includes(want), `ssh argv lacks ${want}`);
  }
  const dd = a.indexOf("--");
  assert.ok(dd > 0 && a[dd + 1] === "deploy@host.example.test", "`--` must come right before the target");
  assert.match(a[dd + 2], /^timeout -k 30 900 bash -s -- check$/);
});

test("only fixed key=value lines reach stdout; free text, a 64-hex line and ssh stderr are dropped and counted", () => {
  setRemote({ out: `run_mode=check\n${LEAK}\nnot a key value line\nresult=PRECHECK-PASS\nurl=postgresql://x\nKEY=value\nbad_value=has space\n` });
  const r = run("check");
  assert.equal(r.status, 0);
  assert.ok(!r.stdout.includes(LEAK) && !r.stderr.includes(LEAK), "the leaked line must not appear");
  assert.equal(r.stderr, "", "ssh stderr is discarded");
  const lines = r.stdout.split("\n").filter(Boolean);
  const KEY = /^[a-z][a-z0-9_]{2,45}=(true|false|yes|no|n\/a|absent|[0-9]{1,6}|[A-Z][A-Z-]{2,20}|[a-z][a-z-]{1,39})$/;
  for (const l of lines) assert.match(l, KEY, `unexpected output line: ${l.slice(0, 40)}`);
  assert.ok(lines.includes("result=PRECHECK-PASS"));
  assert.ok(lines.includes("runner_dropped_lines=5"), lines.join("|"));
});

test("a PRECHECK-PASS check writes the marker; apply then passes the gate and sends mode apply; the marker is only for that sha", () => {
  rmSync(state, { recursive: true, force: true });
  setRemote();
  assert.equal(run("check").status, 0);
  assert.ok(existsSync(join(state, "check-pass-" + sha)));
  setRemote({ out: "run_mode=apply\nresult=PASS\n" });
  const r = run("apply");
  assert.equal(r.status, 0, r.stdout);
  assert.match(argv().at(-1), /bash -s -- apply$/);
  assert.match(r.stdout, /result=PASS/);
});

test("no marker after a check that did not pass (remote NOT-RUN exit 10, FAIL exit 20, PASS word missing)", () => {
  rmSync(state, { recursive: true, force: true });
  setRemote({ out: "run_mode=check\nresult=NOT-RUN\n", code: 10 });
  assert.equal(run("check").status, 10);
  setRemote({ out: "run_mode=check\nresult=FAIL\n", code: 20 });
  assert.equal(run("check").status, 20);
  setRemote({ out: "run_mode=check\n", code: 0 });
  assert.equal(run("check").status, 0);
  assert.equal(existsSync(join(state, "check-pass-" + sha)), false);
});

test("exit codes: transport failure (ssh 255, timeout 124) -> 30; rollback needs no marker", () => {
  rmSync(state, { recursive: true, force: true });
  setRemote({ out: "", code: 255 });
  const r = run("check");
  assert.equal(r.status, 30);
  assert.match(r.stdout, /runner_transport=failed/);
  setRemote({ out: "", code: 124 });
  assert.equal(run("apply").status, 2); // still gated by the marker
  setRemote({ out: "run_mode=rollback\nresult=PASS\n", code: 0 });
  const rb = run("rollback");
  assert.equal(rb.status, 0, rb.stdout);
  assert.match(argv().at(-1), /bash -s -- rollback$/);
});
