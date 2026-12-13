// BRA-218: every root `scripts/*.test.mjs` suite must be run by .github/workflows/ci.yml.
// pnpm's workspace test task does not find them, so a new suite that nobody wires into a
// `node --test` step would silently never run in CI (scripts/ops-probe-workflow.test.mjs
// was exactly that). This test fails the build when a suite file is not named in ci.yml.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ci = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

// Only `run:` command lines count: a suite named in a comment or a step name is not run.
const runLines = ci
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => /^(- )?run: .*node\b.*--test\b/.test(l));

const suites = readdirSync(join(ROOT, "scripts"))
  .filter((f) => f.endsWith(".test.mjs"))
  .sort();

test("the root suites are found (guard against an empty listing)", () => {
  assert.ok(suites.length >= 10, `expected the scripts/*.test.mjs suites, found ${suites.length}`);
  assert.ok(runLines.length >= 2, "expected the node --test steps in ci.yml");
});

for (const suite of suites) {
  test(`ci.yml runs scripts/${suite}`, () => {
    const needle = `scripts/${suite}`;
    assert.ok(
      runLines.some((l) => l.split(/\s+/).includes(needle)),
      `scripts/${suite} is not passed to any \`node --test\` step in .github/workflows/ci.yml. ` +
        "Add it to the step list (a suite that is not listed never runs in CI).",
    );
  });
}
