import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "production-notices-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "dist-release");
  const name = "@demo/tool";
  function install(version, license, suffix = "") {
    const dir = join(root, "node_modules/.pnpm", "tool@" + version + suffix, "node_modules", name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, license }));
    return dir;
  }
  const first = install("1", "MIT");
  const last = install("2");
  writeFileSync(join(first, "LICENCE.md"), "Copyright test\r\n");
  writeFileSync(join(first, "NOTICE"), "Third-party text");
  writeFileSync(join(first, "private.txt"), "omit me");
  const row = { name, versions: ["1", "2"], paths: [last, first] };
  mkdirSync(join(root, "scripts"));
  for (const file of ["release-artifacts.sh", "production-notices.mjs"]) {
    copyFileSync(new URL(file, import.meta.url), join(root, "scripts", file));
  }
  // Exercise the real checksum loop without downloading or running cdxgen.
  writeFileSync(join(root, "npx"), `#!/bin/sh
while [ "$1" != "-o" ]; do shift || exit 1; done
cat fixture.cdx.json > "$2"
`, { mode: 0o755 });
  writeFileSync(join(root, "fixture.cdx.json"), JSON.stringify({ bomFormat: "CycloneDX", components: Array(50).fill({}) }));
  writeFileSync(join(root, "pnpm"), `#!/bin/sh
[ "$*" = "licenses list --prod --json" ] || exit 1
cat fixture.json
`, { mode: 0o755 });
  function run(rows = [row]) {
    writeFileSync(join(root, "fixture.json"), JSON.stringify({ MIT: rows }));
    return spawnSync("bash", ["scripts/release-artifacts.sh"], {
      cwd: root, encoding: "utf8", timeout: 10000, env: { PATH: root + ":" + process.env.PATH },
    });
  }
  return { first, last, root, out, install, row, run, read: file => readFileSync(join(out, file), "utf8") };
}

test("release checksums cover stable per-version evidence and retain unmodified license text", t => {
  const { root, row, run, read } = fixture(t);
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  const notice = read("NOTICE.txt");
  const inventory = JSON.parse(read("licenses.json"));
  assert.deepEqual(inventory.map(p => [p.name, p.version, p.declared]), [["@demo/tool", "1", "MIT"], ["@demo/tool", "2", "UNKNOWN"]]);
  assert.deepEqual(inventory[0].files.map(f => f.file), ["LICENCE.md", "NOTICE"]);
  assert.equal(inventory[0].files[0].sha256, createHash("sha256").update("Copyright test\r\n").digest("hex"));
  assert.deepEqual(inventory[1].files, []);
  assert.match(notice, /Copyright test\r\n/);
  assert.match(notice, /Third-party text/);
  assert.match(notice, /No matching package-root text/);
  assert.ok(!notice.includes("omit me") && !notice.includes(root) && !JSON.stringify(inventory).includes(root));
  const sums = read("SHA256SUMS");
  for (const file of ["sbom.cdx.json", "NOTICE.txt", "licenses.json"]) {
    assert.ok(sums.includes(createHash("sha256").update(read(file)).digest("hex") + "  " + file));
  }
  row.paths.reverse();
  assert.equal(run([row, row]).status, 0);
  assert.equal(read("SHA256SUMS"), sums);
});

for (const [issue, change] of Object.entries({
  empty: () => [],
  incomplete: ({ row }) => [{ ...row, paths: row.paths.slice(1) }],
  mismatch: ({ row }) => [{ ...row, name: "different" }],
  outside: ({ root, row }) => [{ ...row, paths: [root] }],
  conflict: ({ row, install }) => [{ ...row, paths: [...row.paths, install("1", "ISC", "_peer")] }],
  linked: ({ first, row }) => {
    symlinkSync(join(first, "private.txt"), join(first, "LICENSE"));
    return [row];
  },
})) {
  test("release stops before checksumming " + issue + " evidence", t => {
    const h = fixture(t);
    const result = h.run(change(h));
    assert.equal(result.status, 1, result.stderr);
    assert.ok(!existsSync(join(h.out, "SHA256SUMS")));
  });
}
