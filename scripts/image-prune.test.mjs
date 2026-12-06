// BRA-208 (c): tests for scripts/image-prune-remote.sh and .github/workflows/ops-image-prune.yml.
// Nothing here reaches Docker, SSH or a server: sudo, docker, flock, pgrep, timeout and df are fakes on PATH.
// The fake docker keeps a tiny image/container database in files and records EVERY call, so the tests assert
// the safety rules on the commands that were really issued (allowlist, one id per removal, no force, no prune
// of images, protected images never removed). Image ids and digests are generated at run time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/image-prune-remote.sh");
const script = readFileSync(SCRIPT, "utf8");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-image-prune.yml"), "utf8");

const hex = (n) => n.toString(16).padStart(64, "0");
const id = (n) => `sha256:${hex(n)}`;
const ref = (kind, n) => `ghcr.io/kocakkmustafa/braavolabs/${kind}@sha256:${hex(n)}`;
const MIB = 1048576;
const LIVE_SHA = "a".repeat(40);

// Image ids: 1 api (live), 2 ui (live), 3 postgres, 4 stopped old container, 5 previous api, 6 previous ui,
// 11-13 real dangling candidates (100 MiB each), 20 digest-pulled image that is NOT protected.
const IMAGES = {
  1: { tags: 0, digs: 1, size: 300 * MIB, dangling: 0 },
  2: { tags: 0, digs: 1, size: 200 * MIB, dangling: 0 },
  3: { tags: 1, digs: 1, size: 400 * MIB, dangling: 0 },
  4: { tags: 0, digs: 1, size: 100 * MIB, dangling: 0 },
  5: { tags: 0, digs: 1, size: 300 * MIB, dangling: 0 },
  6: { tags: 0, digs: 1, size: 200 * MIB, dangling: 0 },
  11: { tags: 0, digs: 0, size: 100 * MIB, dangling: 1 },
  12: { tags: 0, digs: 0, size: 100 * MIB, dangling: 1 },
  13: { tags: 0, digs: 0, size: 100 * MIB, dangling: 1 },
  20: { tags: 0, digs: 1, size: 100 * MIB, dangling: 0 },
};
const CONTAINERS = [["c0ffee000001", 1, 1], ["c0ffee000002", 2, 1], ["c0ffee000003", 3, 1], ["c0ffee000004", 4, 0]];

function harness({ images = {}, containers = CONTAINERS, env = {}, journal = true, previousGood = true, journalText, previousGoodText, deployLock = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-image-prune-"));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const state = join(dir, "state"); mkdirSync(state);
  const fx = join(dir, "opt"); mkdirSync(join(fx, "releases", LIVE_SHA), { recursive: true });
  const exe = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o700); };

  const all = { ...IMAGES, ...images };
  writeFileSync(join(state, "images.txt"), Object.entries(all).filter(([, v]) => v).map(([k, v]) => `${id(Number(k))}|${v.tags}|${v.digs}|${v.size}|${v.dangling}`).join("\n") + "\n");
  writeFileSync(join(state, "containers.txt"), containers.map(([c, i, r]) => `${c} ${id(i)} ${r}`).join("\n") + (containers.length ? "\n" : ""));
  const refs = [[ref("api", 101), 1], [ref("ui", 102), 2], [ref("api", 105), 5], [ref("ui", 106), 6]];
  writeFileSync(join(state, "refs.txt"), refs.map(([r, i]) => `${r} ${id(i)}`).join("\n") + "\n");
  writeFileSync(join(state, "cache"), "1.792GB");
  if (previousGood) writeFileSync(join(fx, "releases", "previous-good.json"), previousGoodText ?? JSON.stringify({ schema: 1, release: LIVE_SHA, previousRelease: "b".repeat(40), tuple: "t", api: ref("api", 101), ui: ref("ui", 102), result: "success" }) + "\n");
  if (journal) writeFileSync(join(fx, "releases", LIVE_SHA, "release.json"), journalText ?? JSON.stringify({ schema: 1, release: LIVE_SHA, api: ref("api", 101), ui: ref("ui", 102), previousApi: ref("api", 105), previousUi: ref("ui", 106), state: "committed" }) + "\n");
  if (deployLock) writeFileSync(join(fx, "deploy.lock"), "");

  exe("timeout", 'shift; exec "$@"');
  exe("flock", 'exit "${FX_LOCK_RC:-0}"');
  exe("pgrep", 'n=$(cat "$STATE/pgrep-calls" 2>/dev/null || echo 0); echo $((n + 1)) > "$STATE/pgrep-calls"; [ -n "${FX_PGREP_BUSY_AFTER:-}" ] && [ "$n" -ge "$FX_PGREP_BUSY_AFTER" ] && exit 0; exit "${FX_PGREP_RC:-1}"');
  exe("df", 'echo "Filesystem 1048576-blocks Used Available Capacity Mounted on"\necho "/dev/x 20000 1000 $(cat "$STATE/disk" 2>/dev/null || echo 3003) 10% /var/lib/docker"');
  exe("sudo", [
    'if [ "$1" = -n ]; then shift; fi',
    'fix() { echo "${1/#\\/opt\\/braavolabs/$FX_ROOT}"; }',
    'case "$1" in',
    '  cat) exec cat "$(fix "$2")";;',
    '  test) [ -e "$(fix "$3")" ]; exit $?;;',
    '  flock) echo "sudo-flock" >> "$RECORD"; exit "${FX_DEPLOY_LOCK_RC:-0}";;',
    '  docker) shift; exec docker "$@";;',
    '  *) exit 99;;',
    'esac',
  ].join("\n"));
  exe("docker", [
    'echo "docker $*" >> "$RECORD"',
    'I="$STATE/images.txt"; C="$STATE/containers.txt"',
    'case "$1" in',
    '  ps) [ "${FX_PS_FAIL:-0}" = 1 ] && exit 1',
    '      if [ "$2" = -aq ]; then awk \'{print $1}\' "$C"; elif [ "$2" = -q ]; then awk \'$3 == 1 {print $1}\' "$C"; else exit 99; fi; exit 0;;',
    '  inspect) [ "${FX_CTR_INSPECT_BAD:-0}" = 1 ] && { echo garbage; exit 0; }; awk -v c="$4" \'$1 == c {print $2}\' "$C"; exit 0;;',
    '  image)',
    '    case "$2" in',
    '      inspect) t="$5"; if [ "${t#ghcr.io/}" != "$t" ]; then t="$(awk -v r="$t" \'$1 == r {print $2}\' "$STATE/refs.txt")"; fi',
    '        row="$(awk -F"|" -v i="$t" \'$1 == i {print}\' "$I")"; [ -n "$row" ] || exit 1',
    '        IFS="|" read -r rid tg dg sz dn <<< "$row"',
    '        case "$4" in',
    '          "{{.Id}}") echo "$rid";;',
    '          "{{len .RepoTags}}|{{len .RepoDigests}}|{{.Size}}") echo "$tg|$dg|$sz";;',
    '          "{{len .RepoTags}}|{{len .RepoDigests}}") echo "$tg|$dg";;',
    '          *) exit 99;;',
    '        esac; exit 0;;',
    '      rm) [ "$#" -eq 3 ] || exit 98; [ "${FX_RM_FAIL:-}" = "$3" ] && exit 1',
    '        awk -v i="$3" \'$2 == i {f = 1} END {exit f ? 0 : 1}\' "$C" && exit 1',
    '        grep -v "^$3|" "$I" > "$I.new"; mv "$I.new" "$I"; echo "Deleted: $3"; exit 0;;',
    '      *) exit 99;;',
    '    esac;;',
    '  images) [ "${FX_DANGLING_FAIL:-0}" = 1 ] && exit 1; [ "$2 $3 $4 $5" = "-f dangling=true -q --no-trunc" ] || exit 98',
    '          awk -F"|" \'$5 == 1 {print $1}\' "$I"; exit 0;;',
    '  system) echo "Images|76|49.29GB"; echo "Build Cache|20|$(cat "$STATE/cache")"; exit 0;;',
    '  builder) [ "$*" = "builder prune --force" ] || exit 98; [ "${FX_BUILDER_FAIL:-0}" = 1 ] && exit 1',
    '    echo 0B > "$STATE/cache"; echo 4800 > "$STATE/disk"',
    '    [ -n "${FX_BREAK_PROTECTED:-}" ] && { grep -v "^$FX_BREAK_PROTECTED|" "$I" > "$I.new"; mv "$I.new" "$I"; }',
    '    [ "${FX_STOP_AFTER:-0}" = 1 ] && sed -i.bak \'s/ 1$/ 0/\' "$C"',
    '    exit 0;;',
    '  info) echo /var/lib/docker; exit 0;;',
    '  *) exit 99;;',
    'esac',
  ].join("\n"));

  const record = join(state, "record.log");
  writeFileSync(record, "");
  const penv = {
    PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir, STATE: state, RECORD: record, FX_ROOT: fx, LANG: "C", ...env,
  };
  return {
    dir, state, record,
    run(...args) {
      const r = spawnSync("bash", [SCRIPT, ...args], { env: penv, encoding: "utf8", input: "" });
      const out = {};
      for (const line of r.stdout.split("\n").filter(Boolean)) {
        const m = line.match(/^([a-z0-9][a-z0-9 <>=()-]+): (.+)$/);
        assert.ok(m, `unexpected output line: ${line}`);
        out[m[1]] = m[2];
      }
      return { rc: r.status, out, raw: r.stdout, stderr: r.stderr, calls: readFileSync(record, "utf8").split("\n").filter(Boolean) };
    },
    images: () => readFileSync(join(state, "images.txt"), "utf8"),
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}
const withHarness = (opts, fn) => { const h = harness(opts); try { return fn(h); } finally { h.cleanup(); } };
const rms = (calls) => calls.filter((c) => c.startsWith("docker image rm"));
const mutations = (calls) => calls.filter((c) => /docker (image rm|builder prune)/.test(c));

test("plan: prints the fixed counts and removes nothing", () => withHarness({}, (h) => {
  const r = h.run("plan");
  assert.equal(r.rc, 0, r.raw);
  assert.equal(r.out["result"], "PLAN-PASS");
  assert.equal(r.out["containers total"], "4");
  assert.equal(r.out["containers running"], "3");
  assert.equal(r.out["protected images"], "6");           // 4 container images + previous api/ui
  assert.equal(r.out["protected refs present"], "4");
  assert.equal(r.out["dangling listed"], "3");
  assert.equal(r.out["dangling protected overlap"], "0");
  assert.equal(r.out["dangling with digest ref"], "0");
  assert.equal(r.out["dangling to remove"], "3");
  assert.equal(r.out["reclaimable mb approx"], "300");
  assert.equal(r.out["build cache mb"], "1792");
  assert.equal(r.out["free disk mb"], "3003");
  assert.deepEqual(mutations(r.calls), [], "plan must not remove anything");
  assert.equal(h.images().split("\n").filter(Boolean).length, 10);
}));

test("apply: removes exactly the listed dangling images, one id at a time, no force, then clears dangling build cache", () => withHarness({}, (h) => {
  const r = h.run("apply", "3");
  assert.equal(r.rc, 0, r.raw);
  assert.equal(r.out["result"], "APPLY-PASS");
  assert.equal(r.out["approved count"], "3");
  assert.equal(r.out["dangling removed"], "3");
  assert.equal(r.out["build cache mb after"], "0");
  assert.equal(r.out["free disk mb after"], "4800");
  assert.equal(r.out["protected images intact"], "yes");
  assert.equal(r.out["running containers unchanged"], "yes");
  assert.deepEqual(rms(r.calls), [11, 12, 13].map((n) => `docker image rm ${id(n)}`));
  assert.deepEqual(r.calls.filter((c) => c.includes("builder")), ["docker builder prune --force"]);
  for (const n of [1, 2, 3, 4, 5, 6, 20]) assert.ok(h.images().includes(id(n)), `image ${n} must survive`);
  for (const n of [11, 12, 13]) assert.ok(!h.images().includes(id(n)));
}));

test("apply with a count that differs from the plan removes nothing", () => withHarness({}, (h) => {
  for (const n of ["2", "4", "0"]) {
    const r = h.run("apply", n);
    assert.equal(r.rc, 10); assert.equal(r.out["result"], "NOT-RUN"); assert.equal(r.out["not run reason"], "count-mismatch");
    assert.deepEqual(mutations(r.calls), []);
  }
  for (const bad of [undefined, "x", "-1", "12345", "03", "010", "08"]) {
    const r = bad === undefined ? h.run("apply") : h.run("apply", bad);
    assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "approved-count"); assert.deepEqual(mutations(r.calls), []);
  }
  assert.equal(h.run("destroy").out["not run reason"], "mode");
  assert.equal(h.run("plan", "3").out["not run reason"], "mode");
}));

test("a protected image listed as dangling (digest-pulled release image) stops plan and apply: NOT RUN, nothing removed", () => {
  // docker counts the live api image (1, used by a container) and the previous ui (6, only on the previous-good record) as dangling
  const images = { 1: { ...IMAGES[1], dangling: 1 }, 6: { ...IMAGES[6], dangling: 1 } };
  withHarness({ images }, (h) => {
    for (const args of [["plan"], ["apply", "3"]]) {
      const r = h.run(...args);
      assert.equal(r.rc, 10, r.raw); assert.equal(r.out["result"], "NOT-RUN"); assert.equal(r.out["not run reason"], "protected-overlap");
      assert.equal(r.out["dangling protected overlap"], "2");
      assert.deepEqual(mutations(r.calls), []);
    }
  });
});

test("digest-pulled and tagged images that docker lists as dangling are shown but never candidates", () => {
  const images = { 20: { ...IMAGES[20], dangling: 1 }, 14: { tags: 1, digs: 0, size: 50 * MIB, dangling: 1 } };
  withHarness({ images }, (h) => {
    const p = h.run("plan");
    assert.equal(p.rc, 0, p.raw);
    assert.equal(p.out["dangling listed"], "5");
    assert.equal(p.out["dangling with digest ref"], "1");
    assert.equal(p.out["dangling with tag"], "1");
    assert.equal(p.out["dangling to remove"], "3");
    const a = h.run("apply", "3");
    assert.equal(a.rc, 0, a.raw);
    assert.deepEqual(rms(a.calls), [11, 12, 13].map((n) => `docker image rm ${id(n)}`));
    assert.ok(h.images().includes(id(20)) && h.images().includes(id(14)));
  });
});

test("an image of a STOPPED container, or of any container, that docker lists as dangling is protected (NOT RUN)", () => {
  const images = { 4: { ...IMAGES[4], dangling: 1 } };
  withHarness({ images }, (h) => {
    const r = h.run("plan");
    assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "protected-overlap"); assert.equal(r.out["dangling protected overlap"], "1");
  });
});

test("unreadable or invalid inputs fail closed (NOT RUN, nothing removed)", () => {
  const cases = [
    ["previous-good missing", { previousGood: false }, {}, "previous-good-unreadable"],
    ["previous-good without a release", { previousGoodText: "{}\n" }, {}, "previous-good-invalid"],
    ["release journal missing", { journal: false }, {}, "release-journal-unreadable"],
    ["too few digest refs", { previousGoodText: JSON.stringify({ release: LIVE_SHA }) + "\n", journalText: JSON.stringify({ api: ref("api", 101) }) + "\n" }, {}, "protected-refs-missing"],
    ["journal without the rollback targets", { journalText: JSON.stringify({ release: LIVE_SHA, api: ref("api", 101), ui: ref("ui", 102) }) + "\n" }, {}, "protected-refs-missing"],
    ["previous-good without a ui digest", { previousGoodText: JSON.stringify({ release: LIVE_SHA, api: ref("api", 101), other: ref("ui", 102) }) + "\n" }, {}, "protected-refs-missing"],
    ["docker ps fails", {}, { FX_PS_FAIL: "1" }, "docker-unreadable"],
    ["no containers at all", { containers: [] }, {}, "no-containers"],
    ["container image unreadable", {}, { FX_CTR_INSPECT_BAD: "1" }, "container-image-unreadable"],
    ["dangling list fails", {}, { FX_DANGLING_FAIL: "1" }, "dangling-unreadable"],
    ["another run holds the lock", {}, { FX_LOCK_RC: "1" }, "lock"],
  ];
  for (const [name, opts, env, reason] of cases) {
    for (const args of [["plan"], ["apply", "3"]]) {
      withHarness({ ...opts, env }, (h) => {
        const r = h.run(...args);
        assert.equal(r.rc, 10, `${name} ${args[0]}: ${r.raw}`);
        assert.equal(r.out["not run reason"], reason, name);
        assert.equal(r.out["result"], "NOT-RUN");
        assert.deepEqual(mutations(r.calls), [], name);
      });
    }
  }
});

test("a running deploy blocks apply (process or deploy lock), not the plan", () => {
  withHarness({ env: { FX_PGREP_RC: "0" } }, (h) => {
    assert.equal(h.run("plan").rc, 0);
    const r = h.run("apply", "3");
    assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "deploy-running"); assert.deepEqual(mutations(r.calls), []);
  });
  withHarness({ env: { FX_PGREP_RC: "2" } }, (h) => {
    assert.equal(h.run("apply", "3").out["not run reason"], "deploy-check-unreadable");
  });
  withHarness({ env: { FX_DEPLOY_LOCK_RC: "1" } }, (h) => {
    const r = h.run("apply", "3");
    assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "deploy-running"); assert.deepEqual(mutations(r.calls), []);
  });
  withHarness({ deployLock: false, env: { FX_DEPLOY_LOCK_RC: "1" } }, (h) => {
    assert.equal(h.run("apply", "3").rc, 0, "the deploy lock is only probed when the file already exists");
    assert.ok(!h.run("plan").calls.includes("sudo-flock"));
  });
});

test("pretty-printed (whitespace) JSON records are read the same way", () => {
  const pg = JSON.stringify({ release: LIVE_SHA, api: ref("api", 101), ui: ref("ui", 102) }, null, 2) + "\n";
  const jr = JSON.stringify({ release: LIVE_SHA, api: ref("api", 101), ui: ref("ui", 102), previousApi: ref("api", 105), previousUi: ref("ui", 106) }, null, 2) + "\n";
  withHarness({ previousGoodText: pg, journalText: jr }, (h) => {
    const r = h.run("plan");
    assert.equal(r.rc, 0, r.raw); assert.equal(r.out["protected refs present"], "4");
  });
});

test("the deploy guard is re-checked before EVERY removal: a deploy that starts mid-run stops it (FAIL), later images stay", () => withHarness({ env: { FX_PGREP_BUSY_AFTER: "4" } }, (h) => {
  // pgrep calls: 2 in the first guard, 2 before the 1st removal, then busy: the 2nd removal is not attempted
  const r = h.run("apply", "3");
  assert.equal(r.rc, 20, r.raw); assert.equal(r.out["not run reason"], "deploy-running");
  assert.deepEqual(rms(r.calls), [`docker image rm ${id(11)}`]);
  assert.equal(r.calls.filter((c) => c.includes("builder")).length, 0);
}));

test("a failed or timed-out cache clearing still runs the after-check, then FAILs", () => withHarness({ env: { FX_BUILDER_FAIL: "1" } }, (h) => {
  const r = h.run("apply", "3");
  assert.equal(r.rc, 20); assert.equal(r.out["not run reason"], "builder-prune-failed");
  assert.equal(r.out["protected images intact"], "yes"); assert.equal(r.out["running containers unchanged"], "yes");
  assert.equal(r.out["dangling removed"], "3");
}));

test("the first failed removal stops the run (FAIL, later images are not attempted)", () => withHarness({ env: { FX_RM_FAIL: id(12) } }, (h) => {
  const r = h.run("apply", "3");
  assert.equal(r.rc, 20); assert.equal(r.out["result"], "FAIL"); assert.equal(r.out["not run reason"], "remove-failed");
  assert.deepEqual(rms(r.calls), [11, 12].map((n) => `docker image rm ${id(n)}`));
  assert.equal(r.calls.filter((c) => c.includes("builder")).length, 0, "no cache clearing after a failed removal");
}));

test("after the removal a missing protected image or a stopped container is a FAIL", () => {
  withHarness({ env: { FX_BREAK_PROTECTED: id(5) } }, (h) => {
    const r = h.run("apply", "3");
    assert.equal(r.rc, 20); assert.equal(r.out["protected images intact"], "no"); assert.equal(r.out["not run reason"], "protected-missing");
  });
  withHarness({ env: { FX_STOP_AFTER: "1" } }, (h) => {
    const r = h.run("apply", "3");
    assert.equal(r.rc, 20); assert.equal(r.out["running containers unchanged"], "no"); assert.equal(r.out["not run reason"], "containers-changed");
  });
});

test("every docker call, over all scenarios, is on the allowlist: no system/volume/container/network command, no -a/--all, no rmi, no force", () => {
  const allowed = [
    /^docker ps -aq$/, /^docker ps -q$/, /^docker inspect --format \{\{\.Image\}\} c0ffee\d{6}$/,
    /^docker image inspect --format .+ (sha256:[0-9a-f]{64}|ghcr\.io\/kocakkmustafa\/braavolabs\/(api|ui)@sha256:[0-9a-f]{64})$/,
    /^docker images -f dangling=true -q --no-trunc$/, /^docker image rm sha256:[0-9a-f]{64}$/,
    /^docker system df --format \S+$/, /^docker info --format \{\{\.DockerRootDir\}\}$/, /^docker builder prune --force$/,
    /^sudo-flock$/,
  ];
  const scenarios = [
    [{}, ["plan"]], [{}, ["apply", "3"]],
    [{ images: { 1: { ...IMAGES[1], dangling: 1 } } }, ["apply", "3"]],
    [{ images: { 20: { ...IMAGES[20], dangling: 1 } } }, ["apply", "3"]],
  ];
  for (const [opts, args] of scenarios) withHarness(opts, (h) => {
    const r = h.run(...args);
    for (const c of r.calls) assert.ok(allowed.some((re) => re.test(c)), `docker call not on the allowlist: ${c}`);
  });
  // static guard on the script text: the forbidden verbs appear nowhere as commands
  const code = script.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  for (const bad of [/system prune/, /volume/, /image prune/, /container (rm|prune)/, /network/, /\brmi\b/, /docker rm\b/, /\bdk\b.* (-a|--all)\b/, /image rm\b[^\n]*\s(-f|--force)\b/]) assert.ok(!bad.test(code), `forbidden: ${bad}`);
  assert.equal((code.match(/--force/g) ?? []).length, 1, "--force only on builder prune");
  assert.ok(/timeout 600 sudo -n docker builder prune --force/.test(code));
});

test("the public output is only fixed labels with plain values; no id, digest, name or path is printed; labels equal the workflow filter", () => {
  const labelsInScript = new Set([...script.matchAll(/(?:emit|not_run|fail)\s+"([a-z][a-z0-9 <>=()-]+)"/g)].map((m) => m[1]).filter((l) => !["invalid label"].includes(l)));
  labelsInScript.add("result"); labelsInScript.add("not run reason");
  const filter = workflow.match(/grep -E '\^\(([^)]+)\): \[A-Za-z0-9\._-\]\{1,40\}\$'/);
  assert.ok(filter, "filter present in the workflow");
  const filterLabels = new Set(filter[1].split("|"));
  const emitted = new Set([...script.matchAll(/emit\s+"([a-z][a-z0-9 <>=()-]+)"/g)].map((m) => m[1]));
  emitted.add("result"); emitted.add("not run reason");
  for (const l of emitted) assert.ok(filterLabels.has(l), `label missing from the workflow filter: ${l}`);
  for (const l of filterLabels) assert.ok(emitted.has(l), `workflow filter has a label the script never emits: ${l}`);
  for (const args of [["plan"], ["apply", "3"]]) withHarness({}, (h) => {
    const r = h.run(...args);
    for (const line of r.raw.split("\n").filter(Boolean)) {
      assert.match(line, /^[a-z0-9][a-z0-9 <>=()-]{1,46}: [A-Za-z0-9._-]{1,40}$/, line);
      assert.ok(filterLabels.has(line.split(": ")[0]), line);
      assert.ok(!/sha256|ghcr|braavolabs|opt|c0ffee/.test(line), `leak: ${line}`);
    }
    assert.equal(r.stderr, "", "nothing on stderr");
  });
});

test("mutation: without the overlap stop the same scenario would go on (the test above has teeth)", () => {
  const mutate = (text, from, to) => { assert.equal(text.split(from).length, 2, `anchor must occur once: ${from}`); return text.replace(from, to); };
  const dir = mkdtempSync(join(tmpdir(), "braavo-image-prune-mut-"));
  try {
    // (1) no overlap stop; (2) the container images are not protected (the stopped-container image becomes a candidate)
    const noStop = mutate(script, '(( overlap == 0 )) || not_run "protected-overlap"', "true");
    const noCtr = mutate(script, `  printf '%s\\n' "$img" >> "$PROT"\n  ctr_total`, "  ctr_total");
    const images = { 4: { ...IMAGES[4], dangling: 1, digs: 0 } };
    for (const [name, text, expectRm] of [["no-overlap-stop", noStop, false], ["no-container-protection", noCtr, true]]) {
      const f = join(dir, `${name}.sh`); writeFileSync(f, text);
      const h = harness({ images: name === "no-overlap-stop" ? { 1: { ...IMAGES[1], dangling: 1 } } : images });
      try {
        const orig = h.run("apply", name === "no-overlap-stop" ? "3" : "4");
        assert.equal(orig.out["not run reason"], "protected-overlap", `original: ${orig.raw}`);
        const env = { PATH: `${join(h.dir, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h.dir, STATE: h.state, RECORD: h.record, FX_ROOT: join(h.dir, "opt"), LANG: "C" };
        const m = spawnSync("bash", [f, "apply", name === "no-overlap-stop" ? "3" : "4"], { env, encoding: "utf8", input: "" });
        const calls = readFileSync(h.record, "utf8").split("\n").filter(Boolean);
        // the mutated script behaves differently: the stop is gone (apply goes on) or the stopped container's image is attempted
        assert.notEqual(m.stdout, orig.raw, name);
        if (expectRm) assert.ok(rms(calls).some((c) => c.endsWith(id(4))), "unprotected container image would be attempted");
        else assert.ok(!/protected-overlap/.test(m.stdout), name);
      } finally { h.cleanup(); }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("the remote script parses with bash -n and is executable", () => {
  const r = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok((spawnSync("test", ["-x", SCRIPT]).status === 0), "script must be executable");
});

test("workflow: main only, production environment, exact-SHA approval, count for apply, no docker or prune in the YAML", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.doesNotMatch(workflow, /^\s*(push|pull_request|schedule):/m);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /permissions:\n  contents: read/);
  assert.match(workflow, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\] \|\| \{ echo "approved_sha does not match this commit: NOT RUN"; exit 64; \}/);
  assert.match(workflow, /\[\[ "\$\(git rev-parse HEAD\)" == "\$APPROVED_SHA" \]\] \|\| \{ echo "checked-out commit is not the approved one: NOT RUN"; exit 64; \}/);
  assert.match(workflow, /apply needs approved_count: NOT RUN/);
  assert.match(workflow, /\^\(0\|\[1-9\]\[0-9\]\{0,3\}\)\$/);
  assert.match(workflow, /plan takes no approved_count: NOT RUN/);
  assert.match(workflow, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /uses: actions\/checkout@[0-9a-f]{40}/);
  const yamlCode = workflow.split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  assert.doesNotMatch(yamlCode, /docker|(image|system|builder|volume) prune|\brmi\b|set -x/);
  assert.equal((yamlCode.match(/\bssh "\$\{ssh_args\[@\]\}"/g) ?? []).length, 1, "one ssh call");
  assert.match(yamlCode, /< scripts\/image-prune-remote\.sh/);
  // the secrets only reach the temp files
  assert.doesNotMatch(yamlCode, /echo[^\n]*(LIGHTSAIL_SSH_KEY|LIGHTSAIL_KNOWN_HOSTS)/);
  assert.match(yamlCode, /result: APPLY-PASS/); assert.match(yamlCode, /result: PLAN-PASS/);
});

test("fixture self-check: harness leaves no state behind", () => {
  const h = harness({}); const dir = h.dir; h.cleanup(); assert.ok(!existsSync(dir));
});
