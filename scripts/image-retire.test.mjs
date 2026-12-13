// BRA-208 (d): tests for scripts/image-retire-remote.sh and .github/workflows/ops-image-retire.yml.
// Nothing here reaches Docker, SSH or a server: sudo, docker, flock, pgrep, timeout, ls and df are fakes on PATH.
// The fake docker keeps a tiny image/container database in files and records EVERY call, so the tests assert the
// safety rules on the commands that were really issued (allowlist, one id per removal, no force, protected images
// never removed). Image ids and digests are generated at run time.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(ROOT, "scripts/image-retire-remote.sh");
const script = readFileSync(SCRIPT, "utf8");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-image-retire.yml"), "utf8");

import { createHash } from "node:crypto";
const hex = (n) => n.toString(16).padStart(64, "0");
// The candidate set id the plan prints: first 12 hex of sha256 over the sorted candidate ids, one per line.
const setIdOf = (nums) => createHash("sha256").update(nums.map((n) => `sha256:${hex(n)}\n`).join("")).digest("hex").slice(0, 12);
const SET = setIdOf([30, 31, 32, 33]);
const id = (n) => `sha256:${hex(n)}`;
const REPO = "ghcr.io/kocakkmustafa/braavolabs";
const ref = (kind, n) => `${REPO}/${kind}@sha256:${hex(n)}`;
const MIB = 1048576;
const rel = (c) => c.repeat(40);
const LIVE = rel("a");
// Release directories, NEWEST FIRST (what `ls -t` prints): live, previous, third, fourth.
const RELEASE_ORDER = [LIVE, rel("b"), rel("c"), rel("d")];
// Journal refs per release: [api image n, ui image n, previousApi n, previousUi n].
const JOURNALS = {
  [LIVE]: [1, 2, 5, 6],
  [rel("b")]: [5, 6, 7, 8],
  [rel("c")]: [7, 8, 30, 31],
  [rel("d")]: [30, 31, 32, 33],
};

// Image ids: 1 api live, 2 ui live, 3 postgres, 4 old api used by a STOPPED container, 5/6 previous api/ui,
// 7/8 third release api/ui, 30/31 fourth-release api/ui, 32/33 older api/ui (candidates for keep=2),
// 40 api with two tags (multi ref), 41 api row that shares its id with a foreign repo, 50 redis.
// Each row: id|repo|tag|digest. An image may have several rows.
const ROWS = [
  [1, `${REPO}/api`, "<none>"], [2, `${REPO}/ui`, "<none>"], [3, "postgres", "16"], [4, `${REPO}/api`, "<none>"],
  [5, `${REPO}/api`, "<none>"], [6, `${REPO}/ui`, "<none>"], [7, `${REPO}/api`, "<none>"], [8, `${REPO}/ui`, "<none>"],
  [30, `${REPO}/api`, "<none>"], [31, `${REPO}/ui`, "<none>"], [32, `${REPO}/api`, "<none>"], [33, `${REPO}/ui`, "<none>"],
  [40, `${REPO}/api`, "v1"], [40, `${REPO}/api`, "v2"], [41, `${REPO}/api`, "<none>"], [41, "registry.example/other", "x"], [50, "redis", "7"],
];
const SIZES = { 1: 300, 2: 200, 3: 400, 4: 100, 5: 300, 6: 200, 7: 300, 8: 200, 30: 100, 31: 100, 32: 100, 33: 100, 40: 100, 41: 100, 50: 50 };
const CONTAINERS = [["c0ffee000001", 1, 1], ["c0ffee000002", 2, 1], ["c0ffee000003", 3, 1], ["c0ffee000004", 4, 0]];

function harness({ refsOmit = [], rows = ROWS, containers = CONTAINERS, env = {}, journal = true, previousGood = true, order = RELEASE_ORDER, journals = JOURNALS, deployLock = true, journalText, journalTexts = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "braavo-image-retire-"));
  const bin = join(dir, "bin"); mkdirSync(bin);
  const state = join(dir, "state"); mkdirSync(state);
  const fx = join(dir, "opt"); mkdirSync(join(fx, "releases"), { recursive: true });
  const exe = (name, body) => { writeFileSync(join(bin, name), "#!/bin/bash\n" + body + "\n"); chmodSync(join(bin, name), 0o700); };

  writeFileSync(join(state, "rows.txt"), rows.map(([n, repo, tag]) => `${id(n)}|${repo}|${tag}|<none>`).join("\n") + "\n");
  const ids = [...new Set(rows.map(([n]) => n))];
  writeFileSync(join(state, "sizes.txt"), ids.map((n) => `${id(n)}|${(SIZES[n] ?? 100) * MIB}`).join("\n") + "\n");
  writeFileSync(join(state, "containers.txt"), containers.map(([c, i, r]) => `${c} ${id(i)} ${r}`).join("\n") + (containers.length ? "\n" : ""));
  // Every ref used in the journals resolves to the image with the same number: ref(kind, 100 + n) -> id(n).
  const refList = new Set();
  for (const nums of Object.values(journals)) if (nums) nums.forEach((n, k) => refsOmit.includes(n) || refList.add(`${ref(k % 2 === 0 ? "api" : "ui", 100 + n)} ${id(n)}`));
  writeFileSync(join(state, "refs.txt"), [...refList].join("\n") + "\n");
  writeFileSync(join(state, "order.txt"), order.join("\n") + "\n");
  const jtext = (sha) => {
    const [a, u, pa, pu] = journals[sha];
    return JSON.stringify({ schema: 1, release: sha, api: ref("api", 100 + a), ui: ref("ui", 100 + u), previousApi: ref("api", 100 + pa), previousUi: ref("ui", 100 + pu), state: "committed" }) + "\n";
  };
  for (const sha of order) {
    mkdirSync(join(fx, "releases", sha), { recursive: true });
    if (journal && journals[sha]) writeFileSync(join(fx, "releases", sha, "release.json"), journalTexts[sha] ?? (sha === LIVE && journalText ? journalText : jtext(sha)));
  }
  if (previousGood) writeFileSync(join(fx, "releases", "previous-good.json"), JSON.stringify({ schema: 1, release: LIVE, previousRelease: rel("b"), tuple: "t", api: ref("api", 101), ui: ref("ui", 102), result: "success" }) + "\n");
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
    '  ls) [ "$2" = -1t ] || exit 97; cat "$STATE/order.txt"; echo previous-good.json; exit 0;;',
    '  flock) echo "sudo-flock" >> "$RECORD"; exit "${FX_DEPLOY_LOCK_RC:-0}";;',
    '  docker) shift; exec docker "$@";;',
    '  *) exit 99;;',
    'esac',
  ].join("\n"));
  exe("docker", [
    'echo "docker $*" >> "$RECORD"',
    'R="$STATE/rows.txt"; C="$STATE/containers.txt"; S="$STATE/sizes.txt"',
    'case "$1" in',
    '  ps) [ "${FX_PS_FAIL:-0}" = 1 ] && exit 1',
    '      if [ "$2" = -aq ]; then awk \'{print $1}\' "$C"; elif [ "$2" = -q ]; then awk \'$3 == 1 {print $1}\' "$C"; else exit 99; fi; exit 0;;',
    '  container) [ "$2" = inspect ] || exit 99; awk -v c="$5" \'$1 == c {print $2}\' "$C"; exit 0;;',
    '  image)',
    '    case "$2" in',
    '      inspect) t="$5"; if [ "${t#ghcr.io/}" != "$t" ]; then t="$(awk -v r="$t" \'$1 == r {print $2}\' "$STATE/refs.txt")"; fi',
    '        grep -q "^$t|" "$R" || exit 1',
    '        case "$4" in',
    '          "{{.Id}}") echo "$t";;',
    '          "{{.Size}}") awk -F"|" -v i="$t" \'$1 == i {print $2}\' "$S";;',
    '          "{{len .RepoTags}}|{{len .RepoDigests}}") if [ -n "${FX_CHANGED:-}" ] && [ "$t" = "$FX_CHANGED" ]; then echo "2|1"; elif [ -n "${FX_CHANGED_DIGS:-}" ] && [ "$t" = "$FX_CHANGED_DIGS" ]; then echo "1|2"; else echo "$(grep -c "^$t|" "$R")|1"; fi;;',
    '          *) exit 99;;',
    '        esac; exit 0;;',
    '      rm) [ "$#" -eq 3 ] || exit 98; [ "${FX_RM_FAIL:-}" = "$3" ] && exit 1',
    '        awk -v i="$3" \'$2 == i {f = 1} END {exit f ? 0 : 1}\' "$C" && exit 1',
    '        grep -v "^$3|" "$R" > "$R.new"; mv "$R.new" "$R"; echo 4800 > "$STATE/disk"',
    '        [ -n "${FX_BREAK_PROTECTED:-}" ] && { grep -v "^$FX_BREAK_PROTECTED|" "$R" > "$R.new"; mv "$R.new" "$R"; }',
    '        [ "${FX_STOP_AFTER:-0}" = 1 ] && sed -i.bak \'s/ 1$/ 0/\' "$C"',
    '        echo "Deleted: $3"; exit 0;;',
    '      *) exit 99;;',
    '    esac;;',
    '  images) [ "${FX_IMAGES_FAIL:-0}" = 1 ] && exit 1; [ "$2 $3 $4" = "--no-trunc --digests --format" ] || exit 98',
    '          [ "${FX_IMAGES_BAD:-0}" = 1 ] && { echo garbage; exit 0; }; cat "$R"; exit 0;;',
    '  info) echo /var/lib/docker; exit 0;;',
    '  *) exit 99;;',
    'esac',
  ].join("\n"));

  const record = join(state, "record.log");
  writeFileSync(record, "");
  const penv = { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: dir, STATE: state, RECORD: record, FX_ROOT: fx, LANG: "C", ...env };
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
    rows: () => readFileSync(join(state, "rows.txt"), "utf8"),
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}
const withHarness = (opts, fn) => { const h = harness(opts); try { return fn(h); } finally { h.cleanup(); } };
const rms = (calls) => calls.filter((c) => c.startsWith("docker image rm"));

// keep=2 protects live + previous journals (images 1,2,5,6,7,8: previous journal names 7/8 as ITS previous), the
// 4 container images (1,2,3,4) and previous-good. Candidates: 30,31,32,33 (the 4th/older releases), not 40/41/50.
test("plan keep=2: prints the fixed counts and removes nothing", () => withHarness({}, (h) => {
  const r = h.run("plan", "2");
  assert.equal(r.rc, 0, r.raw);
  assert.equal(r.out["result"], "PLAN-PASS");
  assert.equal(r.out["releases kept"], "2");
  assert.equal(r.out["containers total"], "4");
  assert.equal(r.out["protected images"], "8");          // containers 1,2,3,4 + journals of the 2 newest releases 5,6,7,8
  assert.equal(r.out["app images total"], "13");         // 1,2,4,5,6,7,8,30,31,32,33,40,41
  assert.equal(r.out["app images protected"], "7");      // 1,2,4,5,6,7,8 (3 is postgres)
  assert.equal(r.out["images other repos"], "3");       // postgres, the foreign row of image 41, redis
  assert.equal(r.out["old images multi ref skipped"], "2"); // image 40 (two tags) and image 41 (foreign repo row)
  assert.equal(r.out["old images to remove"], "4");
  assert.equal(r.out["image size sum mb"], "400");
  assert.equal(r.out["reclaimable mb approx"], undefined);
  assert.equal(r.out["free disk mb"], "3003");
  assert.deepEqual(rms(r.calls), []);
}));

test("plan keep=3 / keep=4 protect more releases, so fewer candidates", () => withHarness({}, (h) => {
  const r3 = h.run("plan", "3");
  assert.equal(r3.out["old images to remove"], "2", r3.raw);   // the third release also names 30,31 (its previous): kept
  const r4 = h.run("plan", "4");
  assert.equal(r4.out["old images to remove"], "0", r4.raw);   // the fourth names 30..33: nothing left
}));

test("apply: removes exactly the listed images, one id at a time, no force, nothing else", () => withHarness({}, (h) => {
  const r = h.run("apply", "2", "4", SET);
  assert.equal(r.rc, 0, r.raw);
  assert.equal(r.out["result"], "APPLY-PASS");
  assert.equal(r.out["approved count"], "4");
  assert.equal(r.out["old images removed"], "4");
  assert.equal(r.out["free disk mb after"], "4800");
  assert.equal(r.out["protected images intact"], "yes");
  assert.equal(r.out["running containers unchanged"], "yes");
  assert.deepEqual(rms(r.calls), [30, 31, 32, 33].map((n) => `docker image rm ${id(n)}`));
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 40, 41, 50]) assert.ok(h.rows().includes(id(n)), `image ${n} must survive`);
}));

test("apply with a count that differs from the plan removes nothing", () => withHarness({}, (h) => {
  for (const n of ["3", "5", "0"]) {
    const r = h.run("apply", "2", n, SET);
    assert.equal(r.rc, 10, r.raw);
    assert.equal(r.out["not run reason"], "count-mismatch");
    assert.deepEqual(rms(r.calls), []);
  }
}));

test("approved_count and keep are validated (no leading zeros, bounds)", () => withHarness({}, (h) => {
  for (const [args, reason] of [[["apply", "2", "04"], "approved-count"], [["apply", "2"], "approved-count"], [["apply", "2", "x"], "approved-count"],
    [["plan", "1"], "keep-releases"], [["plan", "7"], "keep-releases"], [["plan", "02"], "keep-releases"], [["plan"], "keep-releases"],
    [["plan", "2", "4"], "mode"], [["apply", "2", "4"], "approved-set"], [["apply", "2", "4", "XYZ"], "approved-set"], [["plan", "2", "", "abcdef012345"], "mode"], [["wipe", "2"], "mode"], [[], "mode"]]) {
    const r = h.run(...args);
    assert.equal(r.rc, 10, `${args.join(" ")}: ${r.raw}`);
    assert.equal(r.out["not run reason"], reason, args.join(" "));
    assert.deepEqual(rms(r.calls), []);
  }
}));

test("a container's image is protected even when no kept release names it", () => withHarness({}, (h) => {
  const r = h.run("plan", "2");
  assert.equal(r.out["old images to remove"], "4");
  assert.ok(!r.calls.some((c) => c.includes(id(4))), "image 4 (stopped container) is never even inspected as a candidate");
}));

test("images with several references, or a reference under another repository, are skipped, never forced", () => withHarness({}, (h) => {
  const r = h.run("apply", "2", "4", SET);
  assert.equal(r.out["old images multi ref skipped"], "2");
  assert.ok(!rms(r.calls).some((c) => c.includes(id(40)) || c.includes(id(41)) || c.includes(id(50)) || c.includes(id(3))));
}));

test("an image with two tags or two digests is skipped by the PLAN already (the approved number never counts it)", () => {
  for (const env of [{ FX_CHANGED: id(32) }, { FX_CHANGED_DIGS: id(32) }]) {
    withHarness({ env }, (h) => {
      const r = h.run("plan", "2");
      assert.equal(r.out["old images to remove"], "3", r.raw);
      assert.equal(r.out["old images multi ref skipped"], "3");
      assert.equal(r.out["candidate set id"], setIdOf([30, 31, 33]));
      const a = h.run("apply", "2", "4", SET);          // the approval of the OLD plan no longer matches
      assert.equal(a.rc, 10, a.raw);
      assert.equal(a.out["not run reason"], "count-mismatch");
      assert.deepEqual(rms(a.calls), []);
    });
  }
});

test("the approval names the exact set: same count, different set -> NOT RUN set-mismatch, nothing removed", () => withHarness({}, (h) => {
  const p = h.run("plan", "2");
  assert.equal(p.out["candidate set id"], SET);
  const r = h.run("apply", "2", "4", setIdOf([30, 31, 32, 34]));
  assert.equal(r.rc, 10, r.raw);
  assert.equal(r.out["not run reason"], "set-mismatch");
  assert.deepEqual(rms(r.calls), []);
}));

test("a core ref (previous-good / live journal) that does not resolve to a local image stops the run; an older kept release's ref may be gone", () => {
  withHarness({ refsOmit: [5] }, (h) => {       // 5 = the live journal's previousApi (a rollback target)
    for (const args of [["plan", "2"], ["apply", "2", "4", SET]]) {
      const r = h.run(...args);
      assert.equal(r.rc, 10, r.raw);
      assert.equal(r.out["not run reason"], "protected-ref-unresolved");
      assert.deepEqual(rms(r.calls), []);
    }
  });
  withHarness({ refsOmit: [7, 8] }, (h) => {    // named only by the 2nd release's previous fields (older kept release)
    const r = h.run("plan", "2");
    assert.equal(r.rc, 0, r.raw);
    assert.equal(r.out["protected refs absent"], "2");
  });
});

test("a protected id that docker's image list does not show stops the run (id kinds must match)", () => withHarness({ rows: ROWS.filter(([n]) => n !== 3) }, (h) => {
  const r = h.run("plan", "2");
  assert.equal(r.rc, 10, r.raw);
  assert.equal(r.out["not run reason"], "protected-id-not-listed");
}));

test("the live release's rollback targets stay protected even when no kept release names them (previous-good / live journal are not optional)", () => withHarness({ order: [rel("c"), rel("d"), LIVE, rel("b")] }, (h) => {
  // keep=2 keeps only c and d: images 5 and 6 are named by the live journal's previous fields alone.
  const r = h.run("plan", "2");
  assert.equal(r.rc, 0, r.raw);
  assert.equal(r.out["old images to remove"], "0", r.raw);
  assert.equal(r.out["app images protected"], "11");  // 1,2,4,5,6,7,8,30,31,32,33
}));

test("mutation: dropping previous-good + live journal from the protected refs would expose the rollback targets", () => withHarness({ order: [rel("c"), rel("d"), LIVE, rel("b")] }, (h) => {
  const mutated = script.replace('all_refs="$( { printf \'%s\\n\' "$pg_json"; printf \'%s\\n\' "$journal"; } | grep -oE "$REF_RE" )"', 'all_refs=""');
  assert.notEqual(mutated, script);
  const p = join(h.dir, "mutated.sh"); writeFileSync(p, mutated);
  const r = spawnSync("bash", [p, "plan", "2"], { env: { ...process.env, PATH: `${join(h.dir, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h.dir, STATE: h.state, RECORD: h.record, FX_ROOT: join(h.dir, "opt"), LANG: "C" }, encoding: "utf8", input: "" });
  assert.notEqual(r.stdout.match(/old images to remove: (\d+)/)?.[1], "0", r.stdout);
}));

test("a removal failure stops the run at the first failure", () => withHarness({ env: { FX_RM_FAIL: id(31) } }, (h) => {
  const r = h.run("apply", "2", "4", SET);
  assert.equal(r.rc, 20, r.raw);
  assert.equal(r.out["not run reason"], "remove-failed");
  assert.deepEqual(rms(r.calls), [30, 31].map((n) => `docker image rm ${id(n)}`));
}));

test("after-check: a protected image gone, or a stopped container, makes the run FAIL", () => {
  withHarness({ env: { FX_BREAK_PROTECTED: id(5) } }, (h) => {
    const r = h.run("apply", "2", "4", SET);
    assert.equal(r.rc, 20, r.raw);
    assert.equal(r.out["protected images intact"], "no");
  });
  withHarness({ env: { FX_STOP_AFTER: "1" } }, (h) => {
    const r = h.run("apply", "2", "4", SET);
    assert.equal(r.rc, 20, r.raw);
    assert.equal(r.out["running containers unchanged"], "no");
  });
});

test("fail-closed inputs: unreadable records, too few releases, bad docker output -> NOT RUN, nothing removed", () => {
  const cases = [
    [{ previousGood: false }, "previous-good-unreadable"],
    [{ journal: false }, "release-journal-unreadable"],
    [{ order: [LIVE] }, "too-few-releases"],
    [{ containers: [] }, "no-containers"],
    [{ env: { FX_IMAGES_FAIL: "1" } }, "images-unreadable"],
    [{ env: { FX_IMAGES_BAD: "1" } }, "images-list-invalid"],
    [{ env: { FX_PS_FAIL: "1" } }, "docker-unreadable"],
    [{ journalText: JSON.stringify({ release: LIVE, api: ref("api", 101), ui: ref("ui", 102) }) + "\n" }, "protected-refs-missing"],
  ];
  for (const [opts, reason] of cases) {
    withHarness(opts, (h) => {
      for (const args of [["plan", "2"], ["apply", "2", "4", SET]]) {
        const r = h.run(...args);
        assert.equal(r.rc, 10, `${reason}: ${r.raw}`);
        assert.equal(r.out["not run reason"], reason);
        assert.deepEqual(rms(r.calls), []);
      }
    });
  }
});

test("every KEPT journal must be a complete object naming api and ui: empty, truncated or ref-less -> NOT RUN, nothing removed", () => {
  const good = JSON.stringify({ schema: 1, release: rel("b"), api: ref("api", 105), ui: ref("ui", 106) });
  for (const [label, text] of [["empty", ""], ["truncated", good.slice(0, 60)], ["no refs", JSON.stringify({ schema: 1, release: rel("b"), state: "failed" })], ["api only", JSON.stringify({ api: ref("api", 105) })]]) {
    withHarness({ journalTexts: { [rel("b")]: text } }, (h) => {
      for (const args of [["plan", "2"], ["apply", "2", "4", SET]]) {
        const r = h.run(...args);
        assert.equal(r.rc, 10, label + ": " + r.raw);
        assert.equal(r.out["not run reason"], "release-journal-invalid", label);
        assert.deepEqual(rms(r.calls), []);
      }
    });
  }
  // A journal OUTSIDE the kept window is not read at all (keep=2 keeps live and b only).
  withHarness({ journalTexts: { [rel("d")]: "" } }, (h) => assert.equal(h.run("plan", "2").rc, 0));
});

test("an unreadable journal among the kept releases stops the run (a kept release is never guessed)", () => withHarness({ journals: { ...JOURNALS, [rel("b")]: undefined } }, (h) => {
  const r = h.run("plan", "2");
  assert.equal(r.rc, 10, r.raw);
  assert.equal(r.out["not run reason"], "release-journal-unreadable");
}));

test("deploy guard (apply only): running deploy, held lock or unreadable check stops before any removal; mid-run re-check stops the rest", () => {
  withHarness({ env: { FX_PGREP_RC: "0" } }, (h) => { const r = h.run("apply", "2", "4", SET); assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "deploy-running"); assert.deepEqual(rms(r.calls), []); });
  withHarness({ env: { FX_DEPLOY_LOCK_RC: "1" } }, (h) => { const r = h.run("apply", "2", "4", SET); assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "deploy-running"); assert.deepEqual(rms(r.calls), []); });
  withHarness({ env: { FX_PGREP_RC: "2" } }, (h) => { const r = h.run("apply", "2", "4", SET); assert.equal(r.rc, 10); assert.equal(r.out["not run reason"], "deploy-check-unreadable"); });
  withHarness({ env: { FX_PGREP_RC: "0" } }, (h) => { const r = h.run("plan", "2"); assert.equal(r.rc, 0, "plan does not need a quiet host"); });
  withHarness({ env: { FX_PGREP_BUSY_AFTER: "4" } }, (h) => {
    const r = h.run("apply", "2", "4", SET);
    assert.equal(r.rc, 20, r.raw);
    assert.equal(r.out["not run reason"], "deploy-running");
    assert.ok(rms(r.calls).length < 4, "removal stopped once a deploy appeared");
  });
});

test("docker verbs: only the allowlist, and `image rm` takes exactly one full id without flags", () => withHarness({}, (h) => {
  const r = h.run("apply", "2", "4", SET);
  const allowed = [/^docker ps -aq$/, /^docker ps -q$/, /^docker container inspect --format \{\{\.Image\}\} [0-9a-f]+$/,
    /^docker image inspect --format \{\{\.Id\}\} \S+$/, /^docker image inspect --format \{\{\.Size\}\} sha256:[0-9a-f]{64}$/,
    /^docker image inspect --format \{\{len \.RepoTags\}\}\|\{\{len \.RepoDigests\}\} sha256:[0-9a-f]{64}$/,
    /^docker images --no-trunc --digests --format \{\{\.ID\}\}\|\{\{\.Repository\}\}\|\{\{\.Tag\}\}\|\{\{\.Digest\}\}$/,
    /^docker info --format \{\{\.DockerRootDir\}\}$/, /^docker image rm sha256:[0-9a-f]{64}$/, /^sudo-flock$/];
  for (const c of r.calls) assert.ok(allowed.some((re) => re.test(c)), `docker call outside the allowlist: ${c}`);
  assert.ok(!/docker\s+(system|volume|container|network|builder|rmi)\b|image\s+prune|--all|--force/.test(script.replace(/#[^\n]*/g, "")), "forbidden verb or flag in the script");
  const rmLines = script.split("\n").filter((l) => /image rm/.test(l) && !/^\s*#/.test(l));
  assert.deepEqual(rmLines.map((l) => l.trim()), ['dk image rm "$id" >/dev/null || fail "remove-failed"'], "the one removal call, no flags");
}));

test("public output: only fixed labels and short plain tokens; the filter label list equals the script's labels", () => withHarness({}, (h) => {
  for (const args of [["plan", "2"], ["apply", "2", "4", SET]]) {
    const r = h.run(...args);
    // The candidate set id is the ONE deliberate 12-hex token (a digest of the candidate list, not an identifier).
    assert.ok(!/sha256|ghcr|:\/\/|\/opt|[0-9a-f]{12,}/.test(r.raw.replace(/^candidate set id: [0-9a-f]{12}$/m, "")), `identifier in output: ${r.raw}`);
    for (const line of r.raw.split("\n").filter(Boolean)) assert.match(line, /^[a-z0-9][a-z0-9 <>=()-]{1,46}: [A-Za-z0-9._-]{1,40}$/);
  }
  const labels = new Set([...script.matchAll(/emit "([a-z0-9][a-z0-9 <>=()-]+)"/g)].map((m) => m[1]));
  // the label alternation runs up to "): [A-Za-z0-9._-]{1,40}$"; a literal parenthesis inside a label is written \( \) there
  const filterText = workflow.match(/grep -E '\^\((.*)\): \[A-Za-z0-9\._-\]\{1,40\}\$'/)[1];
  const filter = filterText.split("|").map((l) => l.replaceAll("\\(", "(").replaceAll("\\)", ")"));
  assert.deepEqual([...labels].sort(), [...filter].sort());
  assert.ok(filter.includes("image size sum mb") && !filter.includes("reclaimable mb approx"), "the renamed label is on the filter, the old one is gone");
  assert.equal(filterText.replaceAll("\\(", "").replaceAll("\\)", "").match(/[()]/), null, "every parenthesis inside the alternation is escaped");
}));

test("BRA-249: the candidate size sum is neutral everywhere the plan shows it (script, workflow header and job summary): not a guarantee, may be smaller OR larger than the real gain", () => {
  assert.match(script, /emit "image size sum mb" /);
  assert.doesNotMatch(script, /reclaimable mb approx|\(lower bound\)/i);
  assert.match(script, /NOT a guarantee in either direction/);
  assert.match(script, /shared layers/);
  assert.match(script, /can be SMALLER/);
  assert.match(script, /can be LARGER/);
  assert.doesNotMatch(workflow, /reclaimable mb approx|\(lower bound\)|a LOWER bound/);
  assert.match(workflow, /`image size sum mb` is the sum of docker's reported image sizes of the candidates: NOT a guarantee either way,/);
  assert.match(workflow, /echo 'image size sum mb: not a guarantee, the space really freed can be smaller or larger; compare free disk mb with free disk mb after\.'\n\s+\} >> "\$GITHUB_STEP_SUMMARY"/);
});

test("mutation: without the protected check a container's image WOULD be removed (the test has teeth)", () => withHarness({}, (h) => {
  // Drop container images from the protected list in a COPY of the script; image 4 (stopped container) must then
  // show up as a candidate, proving the real script's protection is what keeps it.
  const mutated = script.replace('printf \'%s\\n\' "$img" >> "$PROT"', ': ');
  assert.notEqual(mutated, script);
  const p = join(h.dir, "mutated.sh"); writeFileSync(p, mutated);
  const r = spawnSync("bash", [p, "plan", "2"], { env: { ...process.env, PATH: `${join(h.dir, "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: h.dir, STATE: h.state, RECORD: h.record, FX_ROOT: join(h.dir, "opt"), LANG: "C" }, encoding: "utf8", input: "" });
  assert.notEqual(r.stdout.match(/old images to remove: (\d+)/)?.[1], "4", r.stdout);
}));

test("bash -n accepts the script and it is executable", () => {
  assert.equal(spawnSync("bash", ["-n", SCRIPT]).status, 0);
  assert.ok((readFileSync(SCRIPT).length > 0) && (spawnSync("test", ["-x", SCRIPT]).status === 0));
});

test("workflow: manual, main only, production, SHA-pinned approval, concurrency, bounded, no other write", () => {
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /if: github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /environment: production/);
  assert.match(workflow, /concurrency:\n  group: ops-image-retire\n  cancel-in-progress: false/);
  assert.match(workflow, /\[\[ "\$GITHUB_SHA" == "\$APPROVED_SHA" \]\]/);
  assert.match(workflow, /git rev-parse HEAD/);
  assert.match(workflow, /timeout -k 60 1500 bash -s -- /);
  assert.match(workflow, /keep_releases/);
  assert.match(workflow, /approved_count/);
  assert.ok(!/docker (system|volume|rmi|image prune|builder)/.test(workflow));
  assert.ok(!/\bpush:|pull_request:|schedule:/.test(workflow));
});
