import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("./approval-flag-evidence.mjs", import.meta.url));
const names = ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE"];
const flags = bits => Object.fromEntries(names.map((name, i) => [name, bits[i] === "1"]));
const rows = bits => Object.entries(flags(bits)).map(([name, on]) => name + "=" + on);

function check(input, exit, expected, args = []) {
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
    check([exact, step, dual].join("\n"), consistent ? 0 : 1, {
      status: consistent ? "consistent" : "out-of-order", flags: flags(bits),
    });
  });
}

test("a filtered inventory with CRLF reports only the three API flags", () => {
  check([
    "host_env:EXACT_ACTION_APPROVAL=var", "proxy=nginx", ...rows("100"),
    "AUTH_COOKIE_MODE=other", "SENTRY_DSN=set", "apple_bundle_id_matches_expected=unavailable", "",
  ].join("\r\n"), 0, { status: "consistent", flags: flags("100") });
});

const invalid = (input, args) => check(input, 2, { status: "indeterminate" }, args);

test("every flag needs one exact boolean even when the host reports its presence", () => {
  for (const [i, name] of names.entries()) {
    const rest = rows("000").filter((_, n) => n !== i);
    invalid(rest.join("\n"));
    for (const state of ["unset", "other", "false ", "1", "TRUE"]) {
      invalid([...rest, name + "=" + state].join("\n"));
    }
    invalid([...rows("000"), name + "=false"].join("\n"));
    invalid([...rows("000"), name + "=true"].join("\n"));
  }
  invalid("host_env:EXACT_ACTION_APPROVAL=var\nJOB_STATE_DUAL_WRITE=true\nSTEP_APPROVAL_GATE=false");
});

test("no successful snapshot or input echo on ambiguous, malformed or oversized input", () => {
  const block = rows("110").join("\n");
  invalid("");
  for (const extra of [
    "env: no data", "api container: ambiguous", "api container: not found", block,
    " EXACT_ACTION_APPROVAL=false", "STEP_APPROVAL_GATE=false\r", "job_state_dual_write=false",
    "AUTH_COOKIE_MODE=synthetic-private", "synthetic-private", "X".repeat(65536),
  ]) invalid(block + "\n" + extra);
  invalid(block.replace("=true", "=synthetic-private"));
  invalid(block, ["synthetic-private"]);
});
