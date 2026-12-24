import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const workflow = readFileSync(join(ROOT, ".github/workflows/ops-readonly-probe.yml"), "utf8");
const envTs = readFileSync(join(ROOT, "packages/api/src/config/env.ts"), "utf8");

// BRA-554: one shared list of forbidden write forms, applied to the whole workflow and to every remote body.
// Comment lines are ignored, then backslash line continuations are joined; each entry is [name, regex].
// `docker compose` is not listed here: it is pinned separately (exactly one pre-deploy backup exec).
// Known limits of this text-based check (it reads text, it does not run or parse shell): command substitution,
// `eval`, and arbitrary shell expansions are not resolved. A variable used as a command name is forbidden
// outright (the two `$var` entries at the end), so the common indirection is covered.
const DOCKER_WRITE_VERBS = "restart|stop|start|kill|rm|rmi|prune|update|create|run|exec|pause|unpause|rename|cp|commit|load|import|pull|push|tag|build|connect|disconnect|save|attach|wait";
const DOCKER_SUB_VERBS = `${DOCKER_WRITE_VERBS}|remove|install|enable|disable|upgrade|set|scale|rollback|deploy|init|join|leave|use`;
// docker global options (`--context x`, `-H unix:///..`, `--log-level error`) may sit before the verb
// `(?!-)` after the dashes makes each option parse one way only; without it `--a` can split as `-`+`-a` or `--`+`a`,
// and a run of n options backtracks 2^n times (the cause of a test run that hung).
const DOCKER = String.raw`\bdocker(?:\s+-{1,2}(?!-)[\w-]+(?:=\S+)?(?:\s+[^\s-]\S*)?)*\s+`;
const WRITE_FORMS = [
  // plain `docker exec` is pinned separately (exactly five read-only uses), so it is not in this list; `docker container exec` is.
  ["docker <verb>", new RegExp(`${DOCKER}(?:${DOCKER_WRITE_VERBS.replace("|exec|", "|")})\\b`)],
  ["docker container|image|volume|network|system|builder|buildx|plugin|swarm|node|service|stack <verb>", new RegExp(`${DOCKER}(?:container|image|volume|network|system|builder|buildx|plugin|swarm|node|service|stack|secret|config|context|manifest|trust)\\s+(?:${DOCKER_SUB_VERBS}|ls\\s+--?\\S*\\s*--rm)\\b`)],
  ["docker update", new RegExp(`${DOCKER}(?:container\\s+)?update\\b`)],
  ["docker-compose", /\bdocker-compose\b/],
  ["service <name> <verb>", /\bservice\s+\S+\s+(?:restart|stop|start|reload|force-reload|try-restart|condrestart)\b/],
  ["/etc/init.d/<name>", /\/etc\/init\.d\/\S+/],
  ["invoke-rc.d", /\binvoke-rc\.d\b/],
  ["rc-service", /\brc-service\b/],
  ["systemctl write verb", /\bsystemctl\s+(?:--?(?!-)\S+\s+)*(?:restart|try-restart|reload-or-restart|reload-or-try-restart|set-property|stop|start|reload|kill|enable|disable|mask|unmask|reboot|poweroff|halt|isolate|daemon-reload)\b/],
  ["systemd-run", /\bsystemd-run\b/],
  ["nginx -s", /\bnginx\s+(?:-\S+\s+)*-s\s*(?:reload|stop|quit|reopen)\b/],
  ["fuser -k", /\bfuser\s+(?:-\S+\s+)*-[a-zA-Z]*k/],
  ["telinit", /\btelinit\b/],
  ["init 0|6", /(?<![\w.-])init\s+[06]\b/],
  ["kill", /(?<![\w.-])kill(?![\w.-])/],
  ["pkill", /\bpkill\b/],
  ["killall", /\bkillall\b/],
  ["reboot/shutdown/halt/poweroff", /(?<![\w.-])(?:reboot|shutdown|halt|poweroff)(?![\w.-])/],
  // a variable used as the command (`$d restart`) or a command name stored in a variable (`d=docker`)
  // a quoted or defaulted variable as the command (`"$d" restart`, `${d:-docker} restart`): only at command position, so an
  // argument such as `ev "$pg" start` (a helper called with a name) is not flagged
  ["quoted $var <write verb>", /(?:^|[;&|({]|\b(?:do|then|else|exec|sudo(?:\s+-\S+)*))\s*"?\$(?:\{\w+(?::?[-=+?][^}]*)?\}|\w+)"?\s+(?:restart|stop|start|kill|rm|rmi|prune|update|down|up)\b/m],
  ["$var <write verb>", /\$\{?\w+\}?\s+(?:restart|stop|start|kill|rm|rmi|prune|update|down|up)\b/],
  // `(?<=\w)` keeps this to a real assignment (`name=value`, `name+=value`, `name=(value)`): the `=` must directly follow
  // an identifier character, so a test comparison such as `[ "$x" = docker ]` or `==` is not flagged.
  ["var=<command name>", /(?<=\w)\+?=\s*\(?\s*["']?(?:docker|systemctl|service|kill|pkill|killall)\b/],
];
const stripComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
// Keep the original checks. Additionally fold literal shell words for a small set
// of commands, without treating quoted data passed to echo/printf as commands.
// Leave expansions alone and never execute text from a fixture.
function literalCommands(code) {
  const commands = [];
  for (const line of code.split("\n")) {
    if (!/['"\\]/.test(line)) continue;
    let command = "";
    let quote = "";
    const flush = () => {
      const match = /^\s*(?:(?:sudo|command|exec)\s+(?:-\S+\s+)*)?(?:\/[\w./-]*\/|\/)?((?:docker|systemctl|service)\s.*)$/.exec(command);
      if (match) commands.push(match[1]);
      command = "";
    };
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (c === "\\" && i + 1 < line.length && (!quote || (quote === '"' && /["\\]/.test(line[i + 1])))) command += line[++i];
      else if (c === quote) quote = "";
      else if (quote) command += c;
      else if (c === "'" || c === '"') quote = c;
      else if (c === "#" && (!command || /\s/.test(line[i - 1]))) break;
      else if (";&|({".includes(c)) flush();
      else command += c;
    }
    if (!quote) flush();
  }
  return commands;
}
const writeForms = (text) => {
  const code = stripComments(text).replace(/\\\r?\n/g, "");
  const literals = literalCommands(code);
  // A quoted argument may itself name a command. Only match a folded command at its start.
  return WRITE_FORMS.filter(([, re]) => re.test(code) || literals.some(cmd => re.exec(cmd)?.index === 0)).map(([name]) => name);
};
const assertNoWriteForms = (text, label) => assert.deepEqual(writeForms(text), [], `${label}: forbidden write form`);
// Every remote body (`bash -s` heredoc) of the workflow, by tag.
const remoteBodies = () => {
  const out = [];
  for (const m of workflow.matchAll(/<<'(REMOTE(?:_[A-Z]+)?)'[^\n]*\n([\s\S]*?)\n\s+\1\n/g)) out.push([m[1], m[2]]);
  return out;
};

// The env-inventory filter runs on the server; extract the exact awk program
// from the workflow so the test exercises what ships.
function envAwk() {
  const m = workflow.match(/\| (?:LC_ALL=C )?awk '([\s\S]*?)'\n\s+REMOTE_ENV/);
  assert.ok(m, "awk program present in env-inventory mode");
  return m[1];
}
// BRA-310 r3 (T2): does the shipped command line pin the byte-wise locale for the container-environment awk?
const envAwkPinsC = () => /\| LC_ALL=C awk '[\s\S]*?'\n\s+REMOTE_ENV/.test(workflow);
// The locale the test's own process (and so a UTF-8 SSH session on the server) might run in: the awk must not depend on it.
const TEST_LOCALE = process.env.BRA310_TEST_LOCALE ?? "en_US.UTF-8";
// BRA-310 (Codex P2): docker inspect is asked for ONE JSON string per Config.Env entry, so a value with an
// embedded newline or carriage return stays inside its own record (a plain println split it into fake lines).
// The helpers model that: each entry becomes one JSON line, exactly as the json template function prints it.
const dockerLines = (entries) => entries.map((e) => JSON.stringify(e) + "\n").join("");
const run = (input) => {
  const entries = input === "" ? [] : input.replace(/\n$/, "").split("\n");
  return runEntries(entries);
};
const runEntries = (entries) => {
  // `env` models the command prefix the script ships: with `LC_ALL=C awk` the awk runs byte-wise whatever the session
  // locale is; without the prefix it inherits TEST_LOCALE, exactly as it would on a host with a UTF-8 session.
  const r = spawnSync("env", [...(envAwkPinsC() ? ["LC_ALL=C"] : []), "awk", envAwk()], {
    input: dockerLines(entries),
    encoding: "utf8",
    env: { ...process.env, LC_ALL: TEST_LOCALE },
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const allowlist = () => {
  const m = envAwk().match(/split\("([^"]+)"/);
  assert.ok(m, "allowlist present");
  return m[1].split(" ");
};
const SECRET_SHAPED = ["APPLE_ISSUER_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY", "APPLE_BUNDLE_ID", "APPLE_SHARED_SECRET", "RUNTIME_DATABASE_URL", "SENTRY_DSN", "SENDGRID_API_KEY", "BACKUP_S3_BUCKET", "VOYAGE_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "BRAVE_API_KEY", "HEALTH_PROBE_KEY"];
const PROVIDER_KEYS = ["VOYAGE_API_KEY", "TAVILY_API_KEY", "SERPER_API_KEY", "BRAVE_API_KEY"];
// Flags read straight from process.env (not in env.ts) per source.
const PROCESS_ENV_FLAGS = ["EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE", "JOB_STATE_DUAL_WRITE"];

// Public log invariant: every output line is exactly NAME=state for an allowlisted name.
const lineRe = () => {
  const names = allowlist();
  const secrets = names.filter((n) => SECRET_SHAPED.includes(n));
  const flags = names.filter((n) => !SECRET_SHAPED.includes(n));
  return [new RegExp(`^(${flags.join("|")})=(true|false|other|unset)$`), new RegExp(`^(${secrets.join("|")})=(set|empty|unset)$`)];
};
// BRA-310: one extra line, a boolean computed on the server (never the value).
const BUNDLE_LINE = /^apple_bundle_id_matches_expected=(true|false|unavailable)$/;
const assertShape = (out) => {
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, allowlist().length + 1);
  const res = [...lineRe(), BUNDLE_LINE];
  for (const l of lines) assert.ok(res.some((re) => re.test(l)), `unsafe output line: ${l}`);
};

// Every boolean-like flag in env.ts: definition (comments stripped) tests "true"/"false", or *_ENABLED.
function envTsBooleanFlags() {
  const text = envTs.split("\n").filter((l) => !/^\s*\/\//.test(l)).join("\n");
  const re = /^ {2}([A-Z][A-Z0-9_]*):([\s\S]*?)(?=^ {2}[A-Z][A-Z0-9_]*:|^\}\))/gm;
  const found = [];
  for (const m of text.matchAll(re)) {
    if (/===\s*"true"|!==\s*"false"/.test(m[2]) || /_ENABLED$/.test(m[1])) found.push(m[1]);
  }
  return found;
}

test("allowlist covers every boolean flag found in env.ts and the process.env flags", () => {
  const names = new Set(allowlist());
  const flags = envTsBooleanFlags();
  assert.ok(flags.length >= 12, `expected to find the env.ts flags, got ${flags.length}`);
  for (const f of [...flags, ...PROCESS_ENV_FLAGS]) assert.ok(names.has(f), `flag missing from allowlist: ${f}`);
  for (const f of ["BYPASS_BILLING", "OFFLINE_MODE", "TENANT_CONTEXT_FAIL_CLOSED", "AUTH_COOKIE_MODE"]) assert.ok(flags.includes(f), `parser missed ${f}`);
});

test("env-inventory reports raw flag state and set/empty/unset for URL/DSN/KEY/BUCKET", () => {
  const out = run([
    "EXACT_ACTION_APPROVAL=true", "STEP_APPROVAL_GATE=", "AUTH_COOKIE_MODE=false", "BYPASS_BILLING=yes",
    "RUNTIME_DATABASE_URL=postgresql://aicos_app:PASSW0RD@dbhost:5432/x", "SENTRY_DSN=", "SENDGRID_API_KEY=SG.verysecret",
  ].join("\n") + "\n");
  assertShape(out);
  assert.match(out, /^EXACT_ACTION_APPROVAL=true$/m);
  assert.match(out, /^STEP_APPROVAL_GATE=other$/m);
  assert.match(out, /^AUTH_COOKIE_MODE=false$/m);
  assert.match(out, /^BYPASS_BILLING=other$/m);
  assert.match(out, /^RUNTIME_DATABASE_URL=set$/m);
  assert.match(out, /^SENTRY_DSN=empty$/m);
  assert.match(out, /^SENDGRID_API_KEY=set$/m);
  assert.match(out, /^TENANT_CONTEXT_FAIL_CLOSED=unset$/m);
  assert.match(out, /^OFFLINE_MODE=unset$/m);
  for (const bad of ["aicos_app", "PASSW0RD", "dbhost", "SG.", "verysecret"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("env-inventory prints the four provider keys (BRA-222/BRA-213) only as set|empty|unset, never the value", () => {
  for (const k of PROVIDER_KEYS) assert.ok(allowlist().includes(k), `${k} missing from allowlist`);
  // all four are KEY-shaped, so the awk regex gives set|empty|unset, never true|false|other
  const out = run(["VOYAGE_API_KEY=placeholder-value-one", "TAVILY_API_KEY=", "SERPER_API_KEY=true", "OFFLINE_MODE=true"].join("\n") + "\n");
  assertShape(out);
  assert.match(out, /^VOYAGE_API_KEY=set$/m);
  assert.match(out, /^TAVILY_API_KEY=empty$/m);
  assert.match(out, /^SERPER_API_KEY=set$/m);
  assert.match(out, /^BRAVE_API_KEY=unset$/m);
  for (const bad of ["placeholder-value-one"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
  // look-alike names and values never produce a line of their own
  const odd = run(["VOYAGE_API_KEY_2=x", "XVOYAGE_API_KEY=x", "voyage_api_key=x", "BRAVE_API_KEY =x", "TAVILY_API_KEY\n"].join("\n") + "\n");
  assertShape(odd);
  for (const k of PROVIDER_KEYS) assert.match(odd, new RegExp(`^${k}=unset$`, "m"), k);
});

// BRA-285: the five Apple store credentials appear ONLY as set|empty|unset. Nothing of the value (not the value, its length, a digest or
// a first/last character) may reach the log, and none of them may be read as a true|false flag.
const APPLE_NAMES = ["APPLE_ISSUER_ID", "APPLE_KEY_ID", "APPLE_PRIVATE_KEY", "APPLE_BUNDLE_ID", "APPLE_SHARED_SECRET"];
test("env-inventory prints the five Apple store credentials (BRA-285) only as set|empty|unset, never the value, its length or its edges", () => {
  for (const k of APPLE_NAMES) assert.ok(allowlist().includes(k), `${k} missing from allowlist`);
  const values = { APPLE_ISSUER_ID: "test-placeholder-issuer-0001", APPLE_KEY_ID: "", APPLE_PRIVATE_KEY: "test-placeholder-pk-line-one", APPLE_BUNDLE_ID: "true", APPLE_SHARED_SECRET: "false" };
  const out = run(Object.entries(values).map(([k, v]) => `${k}=${v}`).concat(["OFFLINE_MODE=true"]).join("\n") + "\n");
  assertShape(out);
  assert.match(out, /^APPLE_ISSUER_ID=set$/m);
  assert.match(out, /^APPLE_KEY_ID=empty$/m);
  assert.match(out, /^APPLE_PRIVATE_KEY=set$/m);
  // a value that happens to read "true" / "false" is still just "set": it must not be echoed as a flag state
  assert.match(out, /^APPLE_BUNDLE_ID=set$/m);
  assert.match(out, /^APPLE_SHARED_SECRET=set$/m);
  for (const bad of ["placeholder", "issuer", "0001", "line-one", "APPLE_BUNDLE_ID=true", "APPLE_SHARED_SECRET=false"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
  // each line is the name, "=", and one of three words: no length, digest or character of the value fits that shape
  for (const l of out.split("\n").filter((x) => x.startsWith("APPLE_"))) assert.match(l, /^APPLE_[A-Z_]+=(set|empty|unset)$/, l);
  // absent, look-alike names and a name with no "=" give unset and never a line of their own
  const odd = run(["APPLE_ISSUER_ID_2=x", "XAPPLE_KEY_ID=x", "apple_bundle_id=x", "APPLE_PRIVATE_KEY =x", "APPLE_SHARED_SECRET\n"].join("\n") + "\n");
  assertShape(odd);
  for (const k of APPLE_NAMES) assert.match(odd, new RegExp(`^${k}=unset$`, "m"), k);
  // equal-length values give the same output as different-length ones (the output carries no length)
  const short = run("APPLE_PRIVATE_KEY=a\n");
  const long = run("APPLE_PRIVATE_KEY=" + "b".repeat(200) + "\n");
  assert.equal(short, long);
});

// BRA-310: apple_bundle_id_matches_expected is computed on the server; only true|false|unavailable leaves.
test("env-inventory prints apple_bundle_id_matches_expected as true|false|unavailable and never a value", () => {
  const expected = envAwk().match(/expected = "([^"]+)"/)[1];
  assert.equal(expected, "com.braavolabs.mobile", "the public bundle id of the app");
  const bundle = (input) => run(input).split("\n").find((l) => l.startsWith("apple_bundle_id_matches_expected="));
  assert.equal(bundle(`APPLE_BUNDLE_ID=${expected}\nOFFLINE_MODE=true\n`), "apple_bundle_id_matches_expected=true");
  for (const wrong of [`${expected} `, ` ${expected}`, `${expected}\t`, expected.toUpperCase(), "com.braavolabs.mobil", "com.example.other", "", "true"]) {
    assert.equal(bundle(`APPLE_BUNDLE_ID=${wrong}\nOFFLINE_MODE=true\n`), "apple_bundle_id_matches_expected=false", JSON.stringify(wrong));
  }
  assert.equal(bundle("OFFLINE_MODE=true\n"), "apple_bundle_id_matches_expected=unavailable");
  assert.equal(bundle("APPLE_BUNDLE_ID_2=x\napple_bundle_id=com.braavolabs.mobile\n"), "apple_bundle_id_matches_expected=unavailable");
  // a wrong value is never echoed, in any form
  const out = run("APPLE_BUNDLE_ID=com.attacker.secretish.app\nOFFLINE_MODE=true\n");
  assertShape(out);
  assert.match(out, /^APPLE_BUNDLE_ID=set$/m);
  for (const bad of ["attacker", "secretish"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
  // the output does not depend on the length of a wrong value
  assert.equal(run("APPLE_BUNDLE_ID=a\n"), run("APPLE_BUNDLE_ID=" + "b".repeat(300) + "\n"));
});

// BRA-310 (Codex P2): a carriage return at the end of the value, or a newline inside it, must never read as a match.
test("apple_bundle_id_matches_expected is never true for a value with a trailing CR or an embedded newline", () => {
  const expected = envAwk().match(/expected = "([^"]+)"/)[1];
  const bundle = (entries) => runEntries(entries).split("\n").find((l) => l.startsWith("apple_bundle_id_matches_expected="));
  const FALSE = "apple_bundle_id_matches_expected=false";
  for (const wrong of [`${expected}\r`, `${expected}\r\n`, `${expected}\nwrong`, `${expected}\n`, `\n${expected}`, `${expected}\nAPPLE_BUNDLE_ID=${expected}`, `${expected}\rwrong`]) {
    assert.equal(bundle([`APPLE_BUNDLE_ID=${wrong}`, "OFFLINE_MODE=true"]), FALSE, JSON.stringify(wrong));
  }
  // the exact value is still true, also among other entries
  assert.equal(bundle(["OFFLINE_MODE=true", `APPLE_BUNDLE_ID=${expected}`, "BYPASS_BILLING=false"]), "apple_bundle_id_matches_expected=true");
  // nothing of the value reaches the output, whatever it holds
  const out = runEntries([`APPLE_BUNDLE_ID=${expected}\nsecretish-second-line`, "OFFLINE_MODE=true"]);
  assertShape(out);
  assert.ok(!out.includes("secretish") && !out.includes(expected), "value leaked");
});

test("docker inspect is asked for one JSON string per entry, not a println that splits multi-line values", () => {
  const m = workflow.match(/<<'REMOTE_ENV'[\s\S]*?\n\s+REMOTE_ENV/)[0];
  const inspect = m.split("\n").find((l) => /docker inspect -f/.test(l));
  assert.ok(inspect, "inspect line present");
  assert.ok(inspect.includes('{{range .Config.Env}}{{json .}}{{"\\n"}}{{end}}'), inspect);
  assert.doesNotMatch(inspect, /println/);
  assert.doesNotMatch(m, /stray space or newline makes it false/, "the wrong comment is gone");
});

// BRA-310 r3 (T2): invisible characters. macOS awk compares with the locale's collation, where BOM, ZWSP and the soft
// hyphen are ignorable, so a value holding one read as equal. The shipped awk runs with LC_ALL=C (bytes).
test("an invisible character in the value never gives true (LC_ALL=C), whatever the session locale is", () => {
  assert.ok(envAwkPinsC(), "the container-environment awk must run as LC_ALL=C awk");
  const expected = envAwk().match(/expected = "([^"]+)"/)[1];
  const bundle = (entries) => runEntries(entries).split("\n").find((l) => l.startsWith("apple_bundle_id_matches_expected="));
  const INVISIBLE = { BOM: "﻿", ZWSP: "​", SHY: "­", ZWJ: "‍", COMBINING: "́" };
  for (const [name, ch] of Object.entries(INVISIBLE)) {
    for (const wrong of [ch + expected, expected + ch, expected.slice(0, 4) + ch + expected.slice(4)]) {
      assert.equal(bundle([`APPLE_BUNDLE_ID=${wrong}`]), "apple_bundle_id_matches_expected=false", `${name} ${JSON.stringify(wrong)}`);
    }
    const out = runEntries([`EXACT_ACTION_APPROVAL=true${ch}`, `OFFLINE_MODE=${ch}false`]);
    assert.match(out, /^EXACT_ACTION_APPROVAL=other$/m, name);
    assert.match(out, /^OFFLINE_MODE=other$/m, name);
  }
  // and the plain values still read right
  assert.equal(bundle([`APPLE_BUNDLE_ID=${expected}`]), "apple_bundle_id_matches_expected=true");
  assert.match(runEntries(["EXACT_ACTION_APPROVAL=true"]), /^EXACT_ACTION_APPROVAL=true$/m);
});

// BRA-310 r3 (T3): a name that appears twice in Config.Env has no single value: no guess.
test("a duplicated name in the container environment is never guessed: match line unavailable, flag other", () => {
  const expected = envAwk().match(/expected = "([^"]+)"/)[1];
  const lines = (entries) => runEntries(entries).split("\n");
  for (const pair of [[`APPLE_BUNDLE_ID=${expected}`, "APPLE_BUNDLE_ID=com.other.app"], ["APPLE_BUNDLE_ID=com.other.app", `APPLE_BUNDLE_ID=${expected}`], [`APPLE_BUNDLE_ID=${expected}`, `APPLE_BUNDLE_ID=${expected}`]]) {
    assert.ok(lines(["OFFLINE_MODE=true", ...pair]).includes("apple_bundle_id_matches_expected=unavailable"), JSON.stringify(pair));
  }
  for (const pair of [["EXACT_ACTION_APPROVAL=true", "EXACT_ACTION_APPROVAL=false"], ["EXACT_ACTION_APPROVAL=false", "EXACT_ACTION_APPROVAL=true"], ["EXACT_ACTION_APPROVAL=true", "EXACT_ACTION_APPROVAL=true"]]) {
    assert.match(runEntries(pair), /^EXACT_ACTION_APPROVAL=other$/m, JSON.stringify(pair));
  }
  // a single occurrence is unchanged, and a duplicate of ANOTHER name does not disturb the bundle line
  assert.ok(lines([`APPLE_BUNDLE_ID=${expected}`, "OFFLINE_MODE=true", "OFFLINE_MODE=false"]).includes("apple_bundle_id_matches_expected=true"));
  assertShape(runEntries(["SENTRY_DSN=a", "SENTRY_DSN=b"]));
});

// BRA-310: which of seven fixed names are written in the host .env file: var|yok only, never a value.
const HOST_NAMES = ["APPLE_BUNDLE_ID", "APPLE_ASN_ACCEPTED_ENVIRONMENTS", "IAP_DELIVERY_RELIABILITY_ENABLED", "IAP_REVERIFY_ENABLED", "IAP_REVERIFY_DRY_RUN", "IAP_REVERIFY_SHADOW", "EXACT_ACTION_APPROVAL"];
function hostEnvBlock() {
  const m = workflow.match(/( {10}host_env=\/opt\/braavolabs\/app\/\.env\n[\s\S]*?\n {10}fi\n)/);
  assert.ok(m, "host .env block present in env-inventory mode");
  return m[1];
}
function runHost(content, prepare) {
  const dir = mkdtempSync(join(tmpdir(), "host-env-"));
  try {
    const file = join(dir, "dot-env");
    if (prepare) prepare(file, dir);
    else if (content !== null) writeFileSync(file, content);
    const script = hostEnvBlock().replace("/opt/braavolabs/app/.env", file);
    const r = spawnSync("bash", ["-c", "set +x; set -u\n" + script], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const hostShape = (out) => {
  const lines = out.split("\n").filter(Boolean);
  assert.equal(lines.length, HOST_NAMES.length, out);
  lines.forEach((l, i) => assert.equal(l.replace(/=(var|yok)$/, "=X"), `host_env:${HOST_NAMES[i]}=X`, `unsafe line: ${l}`));
};

test("host .env presence check: the seven fixed names, var|yok only", () => {
  assert.deepEqual(hostEnvBlock().match(/split\("([^"]+)"/)[1].split(" "), HOST_NAMES, "the list is fixed in the script");
  const out = runHost([
    "APPLE_BUNDLE_ID=com.attacker.secretish.app", "export IAP_REVERIFY_ENABLED=true", "  EXACT_ACTION_APPROVAL=\"yes\"\r",
    "# IAP_REVERIFY_DRY_RUN=true", "APPLE_ASN_ACCEPTED_ENVIRONMENTS_2=x", "XIAP_DELIVERY_RELIABILITY_ENABLED=x", "iap_reverify_dry_run=x",
    "IAP_DELIVERY_RELIABILITY_ENABLED", "JWT_SECRET=do-not-leak-this", "",
  ].join("\n"));
  hostShape(out);
  assert.match(out, /^host_env:APPLE_BUNDLE_ID=var$/m);
  assert.match(out, /^host_env:IAP_REVERIFY_ENABLED=var$/m);
  assert.match(out, /^host_env:EXACT_ACTION_APPROVAL=var$/m);
  assert.match(out, /^host_env:APPLE_ASN_ACCEPTED_ENVIRONMENTS=yok$/m); // only a look-alike name
  assert.match(out, /^host_env:IAP_REVERIFY_DRY_RUN=yok$/m); // commented out
  assert.match(out, /^host_env:IAP_DELIVERY_RELIABILITY_ENABLED=yok$/m); // a name with no "=" is not a setting
  for (const bad of ["attacker", "secretish", "do-not-leak", "true", "yes", "JWT_SECRET"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

// BRA-297b (shadow precondition): IAP_REVERIFY_SHADOW is the seventh host name and sits in the container allowlist.
test("host .env presence check: IAP_REVERIFY_SHADOW is var only for the exact written name, never a value", () => {
  const states = (out) => Object.fromEntries(out.split("\n").filter(Boolean).map((l) => l.replace(/^host_env:/, "").split("=")));
  assert.ok(HOST_NAMES.includes("IAP_REVERIFY_SHADOW"));
  assert.equal(states(runHost("IAP_REVERIFY_SHADOW=true\n")).IAP_REVERIFY_SHADOW, "var");
  assert.equal(states(runHost("export IAP_REVERIFY_SHADOW =false\n")).IAP_REVERIFY_SHADOW, "var");
  for (const look of ["IAP_REVERIFY_SHADOW_2=x", "XIAP_REVERIFY_SHADOW=x", "iap_reverify_shadow=x", "# IAP_REVERIFY_SHADOW=true", "IAP_REVERIFY_SHADOW", "IAP_REVERIFY_SHADOW_=x"]) {
    assert.equal(states(runHost(look + "\nJWT_SECRET=do-not-leak\n")).IAP_REVERIFY_SHADOW, "yok", look);
  }
  const out = runHost("IAP_REVERIFY_SHADOW=sh4d0w-value-must-not-leak\n");
  hostShape(out);
  assert.ok(!out.includes("sh4d0w") && !out.includes("must-not-leak"), "value leaked");
  assert.equal(runHost("IAP_REVERIFY_SHADOW=a\n"), runHost("IAP_REVERIFY_SHADOW=" + "b".repeat(300) + "\n")); // no length, no character
});

test("env-inventory: IAP_REVERIFY_SHADOW is allowlisted and prints only the fixed word set, look-alike names never match, no value leaks", () => {
  assert.ok(allowlist().includes("IAP_REVERIFY_SHADOW"));
  const word = (v) => run(`IAP_REVERIFY_SHADOW=${v}\n`).split("\n").find((l) => l.startsWith("IAP_REVERIFY_SHADOW="));
  assert.equal(word("true"), "IAP_REVERIFY_SHADOW=true");
  assert.equal(word("false"), "IAP_REVERIFY_SHADOW=false");
  assert.equal(word("yes-secretish"), "IAP_REVERIFY_SHADOW=other");
  assert.equal(word(""), "IAP_REVERIFY_SHADOW=other");
  assert.equal(run("OFFLINE_MODE=true\n").split("\n").find((l) => l.startsWith("IAP_REVERIFY_SHADOW=")), "IAP_REVERIFY_SHADOW=unset");
  const odd = run(["IAP_REVERIFY_SHADOW_2=true", "XIAP_REVERIFY_SHADOW=true", "iap_reverify_shadow=true", "IAP_REVERIFY_SHADOW =true", "IAP_REVERIFY_SHADOW"].join("\n") + "\n");
  assertShape(odd);
  assert.match(odd, /^IAP_REVERIFY_SHADOW=unset$/m);
  const leak = run("IAP_REVERIFY_SHADOW=secretish-value\n");
  assertShape(leak);
  assert.ok(!leak.includes("secretish"), "value leaked");
});

// BRA-310 review (teyit2-407): forms that compose accepts must not read as a false "yok".
test("host .env presence check: BOM on the first line and blanks around the name are tolerated", () => {
  const states = (out) => Object.fromEntries(out.split("\n").filter(Boolean).map((l) => l.replace(/^host_env:/, "").split("=")));
  // UTF-8 BOM before the very first name
  let s = states(runHost("﻿APPLE_BUNDLE_ID=x\nEXACT_ACTION_APPROVAL=true\n"));
  assert.equal(s.APPLE_BUNDLE_ID, "var");
  assert.equal(s.EXACT_ACTION_APPROVAL, "var");
  // a BOM only counts on the first line
  s = states(runHost("EXACT_ACTION_APPROVAL=true\n﻿APPLE_BUNDLE_ID=x\n"));
  assert.equal(s.APPLE_BUNDLE_ID, "yok");
  // export with several blanks, blanks/tab before "=", leading blanks
  s = states(runHost(["export  APPLE_BUNDLE_ID =x", "IAP_REVERIFY_ENABLED\t=true", "   export\tEXACT_ACTION_APPROVAL  =  yes", "APPLE_ASN_ACCEPTED_ENVIRONMENTS =Production"].join("\n") + "\n"));
  for (const k of ["APPLE_BUNDLE_ID", "IAP_REVERIFY_ENABLED", "EXACT_ACTION_APPROVAL", "APPLE_ASN_ACCEPTED_ENVIRONMENTS"]) assert.equal(s[k], "var", k);
  // blanks INSIDE the name or a different case are still not the name
  s = states(runHost("APPLE _BUNDLE_ID=x\napple_bundle_id =x\nIAP_REVERIFY_DRY RUN=1\n"));
  assert.equal(s.APPLE_BUNDLE_ID, "yok");
  assert.equal(s.IAP_REVERIFY_DRY_RUN, "yok");
});

test("host .env presence check: documented limit, a NAME= line inside a multi-line quoted value counts as var", () => {
  // This is the stated meaning of "var" ("a line starts with NAME="), pinned so a change of meaning is deliberate.
  const out = runHost('JWT_SECRET="line one\nIAP_REVERIFY_DRY_RUN=inside-a-value\nline three"\n');
  assert.match(out, /^host_env:IAP_REVERIFY_DRY_RUN=var$/m);
  assert.ok(!out.includes("inside-a-value"));
  assert.match(workflow, /INSIDE a multi-line quoted value/);
});

test("host .env presence check: a directory, a missing target or a file that cannot be read says unreadable, never seven yok", () => {
  assert.equal(runHost(null, (file) => mkdirSync(file)), "host_env: unreadable\n");
  assert.equal(runHost(null), "host_env: unreadable\n");
  assert.equal(runHost(null, (file, dir) => { mkdirSync(join(dir, "t")); symlinkSync(join(dir, "t"), file); }), "host_env: unreadable\n");
  if (process.getuid && process.getuid() !== 0) {
    assert.equal(runHost(null, (file) => { writeFileSync(file, "APPLE_BUNDLE_ID=x\n"); chmodSync(file, 0o000); }), "host_env: unreadable\n");
  }
  // a normal file with only unrelated lines is seven real "yok", not unreadable
  hostShape(runHost("JWT_SECRET=x\n"));
  assert.doesNotMatch(runHost("JWT_SECRET=x\n"), /unreadable/);
});

test("host .env presence check: no value, length or character reaches the output; unreadable file is said so", () => {
  assert.equal(runHost("APPLE_BUNDLE_ID=a\n"), runHost("APPLE_BUNDLE_ID=" + "b".repeat(500) + "\n"));
  assert.equal(runHost("APPLE_BUNDLE_ID=\n"), runHost("APPLE_BUNDLE_ID=-----BEGIN PRIVATE KEY-----\n"));
  hostShape(runHost(""));
  assert.equal(runHost(null), "host_env: unreadable\n");
});

test("env-inventory hostile input never changes the output shape or leaks", () => {
  const hostile = [
    "-----BEGIN PRIVATE KEY-----", "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC", "abcDEF123==", "-----END PRIVATE KEY-----",
    "FOO_PRIVATE_KEY=-----BEGIN PRIVATE KEY-----", "{\"private_key\": \"xyz\"}", "JWT_SECRET=s3cr3t",
    "A_DATABASE_URL=host=db password=pw user=u", "EXACT_ACTION_APPROVAL=true\r", "AUTH_COOKIE_MODE=tr", "ue",
    "=novalue", "lower=value", "SENDGRID_API_KEY=SG.verysecret", "OFFLINE_MODE=TRUE secret",
  ];
  const out = run(hostile.join("\n") + "\n");
  assertShape(out);
  for (const bad of ["-----BEGIN", "PRIVATE KEY-----", "MIIEv", "abcDEF", "password", "xyz", "s3cr3t", "verysecret", "SG.", "TRUE"]) {
    assert.ok(!out.includes(bad), `leaked: ${bad}`);
  }
  assert.match(out, /^SENDGRID_API_KEY=set$/m);
  assert.match(out, /^EXACT_ACTION_APPROVAL=other$/m); // the value really is "true\r": the app would not read it as true either
  assert.match(out, /^AUTH_COOKIE_MODE=other$/m);
  assert.match(out, /^OFFLINE_MODE=other$/m);
});

test("env-inventory distinguishes 'no data' (inspect failed) from real unset", () => {
  assert.equal(run(""), "env: no data\n");
});

test("env-inventory refuses an ambiguous container match and writes no container name or stderr", () => {
  const m = workflow.match(/<<'REMOTE_ENV'[\s\S]*?\n\s+REMOTE_ENV/);
  assert.ok(m);
  assert.doesNotMatch(m[0], /head -1|echo "== container|db_user/);
  assert.match(m[0], /api container: ambiguous/);
  assert.match(m[0], /docker inspect[^\n]*2>\/dev\/null/);
  assert.match(m[0], /docker ps[^\n]*2>\/dev\/null/);
  // The only echo lines allowed in this mode are the fixed sentinels.
  const echoes = (m[0].match(/echo "[^"]*"/g) ?? []).sort();
  assert.deepEqual(echoes, ['echo "api container: ambiguous"', 'echo "api container: not found"', 'echo "host_env: unreadable"']);
});

test("workflow header describes the real behaviour (memory prints container names; env prints raw states)", () => {
  const header = workflow.split("\non:")[0].split("\n").map((l) => l.replace(/^#\s?/, "")).join("\n");
  assert.match(header, /memory[\s\S]*DOES print\s+container names/);
  assert.match(header, /true \| false \| other \| unset/);
  assert.match(header, /set \| empty \| unset/);
  assert.match(header, /ambiguous/);
  assert.doesNotMatch(header, /on\/off/);
});

// BRA-554: the forbidden-forms check is proven on mutated text, so the workflow file itself stays untouched.
const NEW_BAD_FORMS = [
  'sudo -n "/usr/bin/docker" container "restart" x',
  "'docker' image remove x",
  'docker "container" re"sta"rt x',
  "do\\cker stop x",
  "doc\\\nker container re\\\nstart x",
  "docker container remove x",
  "systemctl try-restart x",
  "systemctl reload-or-restart x",
  "systemctl set-property x MemoryMax=1G",
  '"systemctl" --user "restart" x',
  "service nginx 'restart'",
  "sudo -n docker container restart x",
  "sudo -n docker image rm x",
  "sudo -n docker volume rm x",
  "sudo -n docker network rm x",
  "sudo -n docker system prune -f",
  "sudo -n docker update --memory 1g x",
  "service nginx restart",
  "sudo -n service nginx stop",
  "/etc/init.d/nginx restart",
  "sudo -n docker restart x",
  "sudo -n docker kill x",
  "pkill -f node",
  "killall node",
  "kill",
  "kill 1234",
  "sudo -n docker container stop x",
  "sudo -n docker container exec x true",
  "docker container create x",
  'service "$p" restart',
  "sudo -n /etc/init.d/$p stop",
  "docker --context x restart y",
  "docker -H unix:///var/run/docker.sock rm x",
  "docker --log-level error container stop x",
  "$d restart x",
  "${d} stop x",
  "d=docker",
  '"$d" restart x',
  "${d:-docker} restart x",
  'for d in docker; do "$d" restart x; done',
  "d+=docker",
  "a=(docker)",
  'c="systemctl"',
  "docker plugin install x",
  "docker service scale x=3",
  "docker stack deploy x",
  "docker swarm init",
  "docker swarm leave",
  "docker context use x",
  "docker-compose up -d",
  "nginx -s reload",
  "sudo nginx -s stop",
  "invoke-rc.d nginx restart",
  "rc-service nginx restart",
  "fuser -k 80/tcp",
  "systemd-run --unit x true",
  "telinit 6",
  "init 0",
  "docker  \\\n  restart x",
];
test("BRA-554 forbidden write forms: every remote body and the whole workflow are clean today, and each new write form injected into each of them is caught", () => {
  const bodies = remoteBodies();
  assert.deepEqual(bodies.map(([tag]) => tag), ["REMOTE", "REMOTE_ENV", "REMOTE_RLS", "REMOTE_CENSUS", "REMOTE_MEMPEAKS", "REMOTE_REVERIFY", "REMOTE_PREDEPLOY", "REMOTE_LOOK", "REMOTE_BACKUP"]);
  assertNoWriteForms(workflow, "whole workflow");
  for (const [tag, body] of bodies) {
    assertNoWriteForms(body, tag);
    for (const bad of NEW_BAD_FORMS) {
      assert.notDeepEqual(writeForms(`${body}\n${bad}`), [], `${tag}: not caught as a new line: ${bad}`);
      assert.notDeepEqual(writeForms(`${body}\n  echo x; ${bad}`), [], `${tag}: not caught after ;: ${bad}`);
      assert.notDeepEqual(writeForms(`${body}\n  x && ${bad} >/dev/null 2>&1`), [], `${tag}: not caught after &&: ${bad}`);
    }
  }
  for (const bad of NEW_BAD_FORMS) assert.notDeepEqual(writeForms(`${workflow}\n${bad}`), [], `workflow: ${bad}`);
  // comment lines are ignored
  assert.deepEqual(writeForms("# docker container restart x\n# kill"), []);
});

test("BRA-554 quoted arguments and read-only commands stay allowed", () => {
  for (const safe of [
    'sudo -n "/usr/bin/docker" container inspect x',
    'echo \'"docker" restart x\'',
    'printf "%s" \'ok; "systemctl" restart x\'',
    '[ "$x" = docker ]',
    'ev "$pg" start',
    '# "docker" restart x',
    '"systemctl" --user status x',
    'docker ps --filter "name=restart"',
    'docker inspect "docker" "restart"',
    'systemctl status "docker" restart',
    "printf '%s' \"ok \\\"; 'docker' restart x; tail\"",
  ]) assert.deepEqual(writeForms(safe), [], safe);
});

// YENI-45: consecutive long options must not cause catastrophic backtracking in the option-skipping patterns.
test("YENI-45 forbidden-forms patterns stay linear on many consecutive options", () => {
  const opts = Array.from({ length: 40 }, (_, i) => `--opt${i}`).join(" ");
  for (const text of [
    `docker ${opts} ps`, `systemctl ${opts} status x`, `docker ${opts} restart x`,
    `"docker" ${opts} "restart" x`, `"systemctl" ${opts} status x`, `"docker" "${"a".repeat(50000)}`,
  ]) {
    const t0 = performance.now();
    const found = writeForms(text);
    const ms = performance.now() - t0;
    assert.ok(ms < 1000, `took ${Math.round(ms)} ms: ${text.slice(0, 30)}`);
    if (/restart/.test(text)) assert.notDeepEqual(found, [], "write verb after many options is still caught");
    else assert.deepEqual(found, []);
  }
});

test("BRA-554 the two proven breakages are caught: docker container restart in the memory body, service nginx restart in the backup-health body", () => {
  const mem = memBlock();
  const memBad = mem.replace("\n", "\n  sudo -n docker container restart x\n");
  assert.notEqual(memBad, mem);
  assert.notDeepEqual(writeForms(memBad), []);
  const bk = backupBlock();
  const bkBad = bk.replace("\n", "\n  service nginx restart\n");
  assert.notEqual(bkBad, bk);
  assert.notDeepEqual(writeForms(bkBad), []);
  // the workflow text with the breakage injected fails the whole-workflow check too
  assert.notDeepEqual(writeForms(workflow.replace(mem, memBad)), []);
  assert.notDeepEqual(writeForms(workflow.replace(bk, bkBad)), []);
  assert.deepEqual(writeForms(workflow), []);
});

test("probe workflow stays read-only: no write/restart/deploy commands, set +x, main only, dispatch only", () => {
  assert.doesNotMatch(workflow, /docker (restart|stop|start|kill|rm|run|pull|prune)|reboot|shutdown|rm -rf|kill /);
  assertNoWriteForms(workflow, "whole workflow");
  // BRA-349: `docker compose` appears exactly once, as the pre-deploy backup command run by predeploy-preflight (exec of pg_dump, output counted, never stored)
  assert.equal((workflow.match(/docker[\s-]+compose/g) ?? []).length, 1);
  assert.match(workflow, /docker compose -p env --env-file "\$app_root\/app\/\.env" -f "\$app_root\/app\/ENV\/compose\.prod\.yaml" exec -T postgres timeout 600 pg_dump --no-owner --no-acl -U aicos -d aicos_prod <\/dev\/null 2>\/dev\/null \| gzip -c 2>\/dev\/null \| wc -c/);
  // docker exec appears exactly seven times: BRA-159 rls psql, BRA-162 backup-health backup container (ls/stat/gzip -t), off-site checks and read-only psql,
  // BRA-244 census (one read-only psql entry point, pgq, used by its six groups), and deploy-look (one read-only psql entry point, look_db,
  // and one ls/stat of the newest dump in the backup container; both are pinned in scripts/probe-deploy-look-realpg.test.mjs).
  assert.equal((workflow.match(/docker\s+exec/g) ?? []).length, 7);
  assert.match(workflow, /docker exec -i \\\n\s+-e PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000[^']*' \\\n\s+"\$names" psql -X -q -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod 2>\/dev\/null <<'SQL'/);
  // BRA-547: the only systemctl call is the read-only `is-active --quiet` on a fixed name.
  // Exactly one `systemctl` token in the whole file, and that line is anchored at both ends, so a second command chained on the
  // same line (`; systemctl restart "$p"`, `&& systemctl stop x`) fails this test.
  assert.equal((workflow.match(/systemctl/g) ?? []).length, 1, "exactly one systemctl call");
  assert.match(workflow, /^\s*systemctl is-active --quiet "\$p" 2>\/dev\/null; proxy_rc=\$\?$/m);
  assert.match(workflow, /^\s*for p in nginx caddy traefik; do$/m);
  assert.doesNotMatch(workflow, /printenv/);
  assert.match(workflow, /set \+x/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /^on:\n  workflow_dispatch:/m);
  assert.doesNotMatch(workflow, /^\s+(push|pull_request|schedule):/m);
  assert.match(workflow, /permissions:\n  contents: read/);
});

// ---- BRA-159 rls-readout ----
const rlsSql = () => {
  const m = workflow.match(/<<'SQL'\n([\s\S]*?)\n\s+SQL\n/);
  assert.ok(m, "SQL block present");
  return m[1].split("\n").map((l) => l.trim()).filter(Boolean);
};

test("rls-readout SQL is a fixed read-only list: begin read only, selects, commit; no write/DDL/session changes", () => {
  const lines = rlsSql();
  assert.equal(lines[0], "begin read only;");
  assert.equal(lines.at(-1), "commit;");
  for (const l of lines.slice(1, -1)) {
    assert.match(l, /^select '/, `non-select statement: ${l}`);
    assert.ok(l.endsWith(";"));
  }
  const all = lines.join("\n");
  assert.doesNotMatch(all, /\b(insert|update|delete|drop|alter|create|truncate|grant|revoke|copy|vacuum|reindex|call|do|set|reset|lock|listen|notify|prepare|execute)\b/i);
  assert.doesNotMatch(all, /pg_read_file|pg_ls_dir|lo_import|dblink|pg_stat_activity|current_setting|\bpassword\b|rolpassword|pg_authid|pg_shadow|conninfo|inet_server|inet_client/i);
});

test("rls-readout never selects role names, table names or connection strings", () => {
  const all = rlsSql().join("\n");
  // Only label-prefixed aggregates/booleans, plus the migration list that stays in a private file.
  for (const l of rlsSql().slice(1, -1)) assert.match(l, /^select '(probe_role_|app_role_|tables_|runs_null_tenant=|approvals_null_tenant=|migration_rows_|prisma_ledger_present=|MIG\||RB\||RBEND|stripe_webhook_events_(table|indexes)_present=|template_rating_counter_consistent=)/);
  assert.doesNotMatch(all, /rolname\s*\|\||relname\s*\|\||tablename|usename|current_user\s*\|\||inet_|pg_get_userbyid\(c\.relowner\)\s*\|\|/i);
});

// Run the runner-side filter exactly as shipped, against a hostile raw file.
function runRlsFilter(raw, migrations) {
  const m = workflow.match(/( {12}labels="[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "runner-side filter present");
  const dir = mkdtempSync(join(tmpdir(), "rls-readout-"));
  try {
    for (const [name, content] of Object.entries(migrations)) {
      mkdirSync(join(dir, "packages/db/prisma/migrations", name), { recursive: true });
      writeFileSync(join(dir, "packages/db/prisma/migrations", name, "migration.sql"), content);
    }
    mkdirSync(join(dir, "packages/db/prisma/migrations"), { recursive: true });
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const sha = (s) => createHash("sha256").update(s).digest("hex");

test("rls-readout public output is bound to fixed labels; hostile raw lines and names never appear", () => {
  const raw = [
    "probe_role_superuser=false", "probe_role_bypassrls=secret_role_name", "app_role_exists=true", "app_role_login=true",
    "tables_total=67", "tables_owned_by_connection_role=67", "tables_rls_enabled=60", "tables_rls_forced=0",
    "runs_null_tenant=1-4", "approvals_null_tenant=0", "postgres://u:pw@host/db", "rolname=aicos_app",
    `MIG|a_one|${sha("A")}`, `MIG|b_two|${"0".repeat(64)}`, `MIG|zzz_gone|${sha("Z")}`,
    `MIG|../../etc/passwd|${sha("P")}`, "MIG|c d|nothex", "garbage line",
  ].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", b_two: "B", c_three: "C" });
  const lines = out.split("\n").filter(Boolean);
  for (const l of lines) assert.match(l, l.startsWith("app_role_hba_rule=") ? /^app_role_hba_rule=(yes|no|unknown)$/ : /^[a-z_]+=(true|false|[0-9]+|1-4|5-19|20-99|100\+|unavailable|c_three|esit|eksik|fazla|bilinmiyor)$/, `unsafe line: ${l}`);
  assert.equal(lines.find((l) => l.startsWith("migration_repo_not_applied_name=")), "migration_repo_not_applied_name=c_three");
  assert.equal(lines.find((l) => l.startsWith("migration_rows_skipped_bad_name=")), "migration_rows_skipped_bad_name=2");
  assert.equal(lines.find((l) => l.startsWith("migration_rows_skipped_bad_checksum=")), "migration_rows_skipped_bad_checksum=0");
  const get = (k) => lines.find((l) => l.startsWith(`${k}=`));
  assert.equal(get("probe_role_superuser"), "probe_role_superuser=false");
  assert.equal(get("probe_role_bypassrls"), "probe_role_bypassrls=unavailable");
  assert.equal(get("app_role_superuser"), "app_role_superuser=unavailable");
  assert.equal(get("migration_checksum_match"), "migration_checksum_match=1");
  assert.equal(get("migration_checksum_mismatch"), "migration_checksum_mismatch=1");
  assert.equal(get("migration_applied_not_in_repo"), "migration_applied_not_in_repo=1");
  assert.equal(get("migration_repo_not_applied"), "migration_repo_not_applied=1");
  for (const bad of ["secret_role_name", "postgres://", "aicos_app", "a_one", "b_two", "zzz_gone", "passwd", "pw@"]) {
    assert.ok(!out.includes(bad), `leaked: ${bad}`);
  }
});

test("rls-readout passes only the fixed container sentinels through and reads nothing else", () => {
  assert.equal(runRlsFilter("postgres container: ambiguous\n", {}), "postgres container: ambiguous\n");
  assert.equal(runRlsFilter("postgres container: not found\n", {}), "postgres container: not found\n");
});

test("rls-readout writes raw output only to a private temp file and removes it", () => {
  assert.match(workflow, /<<'REMOTE_RLS' > "\$raw_out"/);
  assert.match(workflow, /rm -f -- "\$identity_file" "\$known_hosts_file" "\$probe_out" "\$raw_out"/);
  const block = workflow.match(/<<'REMOTE_RLS'[\s\S]*?\n\s+REMOTE_RLS\n/)[0];
  assert.doesNotMatch(block, /\btee\b/);
  assert.match(workflow, /if: inputs\.mode == 'rls-readout' \|\| inputs\.mode == 'deploy-look'\n\s+uses: actions\/checkout@[0-9a-f]{40} # v7\.0\.1\n\s+with:\n\s+persist-credentials: false/);
});

test("rls-readout SQL uses only allowlisted relations and functions (no pg_*/set_config/nextval/advisory side effects)", () => {
  const RELATIONS = new Set(["pg_hba_file_rules", "pg_roles", "pg_class", "pg_namespace", "public.runs", "public.approvals", "public._prisma_migrations", "public.company_templates", "public.template_ratings"]);
  const FUNCTIONS = new Set(["filter", "array_to_string", "current_database", "count", "coalesce", "bool_or", "pg_get_userbyid", "to_regclass", "avg", "abs", "exists"]);
  for (const l of rlsSql().slice(1, -1)) {
    for (const rel of l.match(/\b(?:from|join)\s+([a-z_.]+)/gi) ?? []) {
      assert.ok(RELATIONS.has(rel.replace(/^(from|join)\s+/i, "")), `relation not allowlisted: ${rel} in ${l}`);
    }
    // strip quoted literals, then look at every identifier followed by "("
    const bare = l.replace(/'[^']*'/g, "''");
    for (const fn of bare.match(/\b[a-z_][a-z0-9_]*\s*\(/gi) ?? []) {
      assert.ok(FUNCTIONS.has(fn.replace(/\s*\($/, "").toLowerCase()), `function not allowlisted: ${fn} in ${l}`);
    }
  }
});

// ---- BRA-289: app_role_hba_rule (is there a pg_hba rule that covers the app role: yes | no | unknown) ----
const hbaLine = () => {
  const l = rlsSql().filter((x) => x.startsWith("select 'app_role_hba_rule='"));
  assert.equal(l.length, 1, "exactly one app_role_hba_rule select");
  return l[0];
};

test("BRA-289 hba line: boolean-only output from pg_hba_file_rules; no address, mask, method, file, line or content column leaves", () => {
  const l = hbaLine();
  assert.match(l, /\bfrom pg_hba_file_rules;$/);
  // the whole select is one concatenation of the label and a CASE of three fixed words
  const outer = l.replace(/'[^']*'/g, "''");
  assert.match(outer, /^select '' \|\| case\b/);
  assert.doesNotMatch(l, /\b(address|netmask|file_name|line_number|options|map_name)\b/i);
  assert.doesNotMatch(l, /\|\|\s*(user_name|database|auth_method|type|error)\b/i);
  // the key columns appear only inside conditions
  assert.match(l, /user_name/);
  assert.match(l, /\berror is not null\b/i);
});

test("BRA-289 hba line: unreadable or erroring view is 'unknown', never a silent 'no'; replication-only rules do not count", () => {
  const l = hbaLine();
  assert.match(l, /'unknown'/);
  assert.match(l, /'yes'/);
  assert.match(l, /'no'/);
  assert.match(l, /count\(\*\) filter \(where error is not null\)/i); // a row with an error column => unknown
  assert.match(l, /'aicos_app'/);
  assert.match(l, /'all'/);
  assert.match(l, /current_database\(\)/);
  // 'no' must be the LAST branch (reached only when every row was readable and none matched)
  assert.ok(l.indexOf("'unknown'") < l.indexOf("'yes'") && l.lastIndexOf("'no'") > l.indexOf("'yes'"));
});

test("BRA-289 hba line keeps its guards in the SQL text: empty view, reject, host-only, replication, same* keywords", () => {
  const l = hbaLine();
  assert.match(l, /count\(\*\) = 0 or count\(\*\) filter \(where error is not null\) > 0 then 'unknown'/); // empty view => unknown
  assert.match(l, /auth_method <> 'reject'/);
  assert.match(l, /type like 'host%'/);
  assert.match(l, /database && array\['all', current_database\(\)::text/); // current database scope, 'all' only (never replication)
  assert.doesNotMatch(l, /'replication'/);
  assert.match(l, /samerole\|sameuser\|samegroup/); // keywords that cannot be resolved here => unknown
  assert.match(l, /else 'no' end/);
});

test("BRA-289 hba line sits after every other label, so a refused view (psql stops) cannot cost another label", () => {
  const lines = rlsSql();
  const i = lines.indexOf(hbaLine());
  assert.equal(lines[i + 1], "commit;");
  assert.ok(lines.slice(1, i).every((x) => !x.includes("pg_hba_file_rules")));
});

test("BRA-289 hba label is registered in the runner filter with a yes|no|unknown value shape; missing or hostile is unknown", () => {
  assert.match(workflow, / labels="[^"]* app_role_hba_rule\b[^"]*"/);
  const ok = (v) => runRlsFilter(`app_role_hba_rule=${v}\n`, {}).split("\n").find((x) => x.startsWith("app_role_hba_rule="));
  for (const v of ["yes", "no", "unknown"]) assert.equal(ok(v), `app_role_hba_rule=${v}`);
  for (const bad of ["true", "host all all 10.0.0.0/8 md5", "md5", "/etc/postgresql/pg_hba.conf", "yes;touch x", "10.0.0.1/32", "scram-sha-256"]) {
    assert.equal(ok(bad), "app_role_hba_rule=unknown", bad);
  }
  assert.equal(runRlsFilter("probe_role_superuser=false\n", {}).split("\n").find((x) => x.startsWith("app_role_hba_rule=")), "app_role_hba_rule=unknown");
});

test("rls-readout heredoc terminators sit at column 0 after YAML dedent", () => {
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^SQL$/m);
  assert.match(dedented, /^REMOTE_RLS$/m);
  assert.match(dedented, /^REMOTE_ENV$/m);
  assert.match(dedented, /^REMOTE$/m);
});

test("rls-readout filter: no migration rows is 'unavailable', not 'nothing applied'; strict hex/name; duplicates ok", () => {
  const empty = runRlsFilter("probe_role_superuser=false\n", { a_one: "A" });
  for (const k of ["match", "mismatch", "applied_not_in_repo", "repo_not_applied"]) {
    assert.match(empty, new RegExp(`^migration_${k === "match" || k === "mismatch" ? "checksum_" : ""}${k}=unavailable$`, "m"));
  }
  const raw = [
    `MIG|a_one|${sha("A").toUpperCase()}`, `MIG|a_one|${sha("A").slice(0, 63)}`, `MIG|a_one|${sha("A")}0`, `MIG|a-one|${sha("A")}`,
    `MIG|a_one|${sha("A")}`, `MIG|a_one|${sha("A")}`, "probe_role_superuser=true", "probe_role_superuser=false",
  ].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", b_two: "B" });
  assert.match(out, /^probe_role_superuser=true$/m); // first line of a label wins
  assert.match(out, /^migration_checksum_match=2$/m); // only the two exact lowercase-hex rows
  assert.doesNotMatch(out, /=-/);
  // The clamp really runs: one repo directory, two identical applied rows => 1+1 > 1, clamped to 0.
  const clamp = runRlsFilter(`MIG|a_one|${sha("A")}\nMIG|a_one|${sha("A")}\n`, { a_one: "A" });
  assert.match(clamp, /^migration_checksum_match=2$/m);
  assert.match(clamp, /^migration_repo_not_applied=0$/m);
  // mismatch and applied-not-in-repo paths are asserted too.
  const paths = runRlsFilter(`MIG|b_two|${"0".repeat(64)}\nMIG|gone_x|${sha("G")}\n`, { b_two: "B" });
  assert.match(paths, /^migration_checksum_mismatch=1$/m);
  assert.match(paths, /^migration_applied_not_in_repo=1$/m);
  assert.match(paths, /^migration_checksum_match=0$/m);
});

// ---- API role vs probe role (server-side comparison) ----
function runApiRoleAwk(input) {
  const m = workflow.match(/awk -v probe=aicos '([\s\S]*?)' 2>\/dev\/null\n\s+else\n\s+echo "api_db_user_matches_probe_role=unavailable"/);
  assert.ok(m, "api role awk present");
  const r = spawnSync("awk", ["-v", "probe=aicos", m[1]], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split("\n")[0] + "\n"; // role line only; target lines are tested separately
}
function runApiAwkFull(input) {
  const m = workflow.match(/awk -v probe=aicos '([\s\S]*?)' 2>\/dev\/null\n\s+else\n\s+echo "api_db_user_matches_probe_role=unavailable"/);
  assert.ok(m, "api role awk present");
  const r = spawnSync("awk", ["-v", "probe=aicos", m[1]], { input, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}
const MATCH = (v) => `api_db_user_matches_probe_role=${v}\n`;
const ROLE_LINE = /^api_db_user_matches_probe_role=(true|false|unavailable)$/;

test("api role comparison: default compose shape (probe/owner role) is true; another role is false", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/aicos_prod?schema=public\nNODE_ENV=production\n"), MATCH("true"));
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos_app:PW@postgres:5432/aicos_prod\n"), MATCH("false"));
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://AICOS:PW@postgres:5432/x\n"), MATCH("false")); // case-sensitive
});

test("api role comparison: password edge cases and CRLF never change the answer or leak", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:p@ss@postgres:5432/x\n"), MATCH("true")); // '@' in password
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos@postgres:5432/x\n"), MATCH("true")); // no password
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/x\r\n"), MATCH("true")); // CRLF
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://other:PW@h/x\nDATABASE_URL=postgresql://aicos:PW@h/x\n"), MATCH("true")); // last wins, as in docker
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@postgres:5432/x"), MATCH("true")); // no trailing newline
});

test("api role comparison: the container's RUNTIME_DATABASE_URL is deliberately ignored (compose does not pass it)", () => {
  assert.equal(runApiRoleAwk("DATABASE_URL=postgresql://aicos:PW@h/x\nRUNTIME_DATABASE_URL=postgresql://aicos_app:PW@h/x\n"), MATCH("true"));
  assert.doesNotMatch(workflow, /runtime_db_user/);
});

test("api role comparison: unparsable or missing values are unavailable; nothing but the fixed words ever prints", () => {
  assert.equal(runApiRoleAwk(""), MATCH("unavailable"));
  assert.equal(runApiRoleAwk("NODE_ENV=production\n"), MATCH("unavailable"));
  for (const bad of ["DATABASE_URL=host=db password=PW user=aicos", "DATABASE_URL=postgres://dbhost:5432/x", "DATABASE_URL=:pw@h",
    "XDATABASE_URL=postgres://aicos:pw@h/x", "DATABASE_URL=postgres://aicos%40x:pw@h/x", "DATABASE_URL=postgres://aicos:p/w@h/x"]) {
    assert.equal(runApiRoleAwk(bad + "\n"), MATCH("unavailable"), bad);
  }
  const out = runApiRoleAwk(["DATABASE_URL=host=db password=PW user=aicos", "-----BEGIN PRIVATE KEY-----", "DATABASE_URL=postgres://dbhost:5432/x"].join("\n") + "\n");
  for (const l of out.split("\n").filter(Boolean)) assert.match(l, ROLE_LINE, `unsafe line: ${l}`);
  for (const bad of ["PW", "dbhost", "aicos", "PRIVATE"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("api role line passes the runner filter only with its own fixed words", () => {
  assert.match(runRlsFilter("api_db_user_matches_probe_role=true\n", {}), /^api_db_user_matches_probe_role=true$/m);
  assert.match(runRlsFilter("api_db_user_matches_probe_role=same\n", {}), /^api_db_user_matches_probe_role=unavailable$/m);
  assert.match(runRlsFilter("api_db_user_matches_probe_role=aicos\n", {}), /^api_db_user_matches_probe_role=unavailable$/m);
});

test("api role block: awk stderr is discarded and only a single api container is inspected", () => {
  const block = workflow.match(/api_names="[\s\S]*?\n\s+fi\n/)[0];
  assert.match(block, /api_count/);
  assert.match(block, /-eq 1/);
  assert.match(block, /docker inspect[^\n]*2>\/dev\/null/);
  assert.match(block, /' 2>\/dev\/null\n/);
});

// ---- BRA-165: DB target match, migration row counters, missing repo name ----
test("api db target: true only for the local postgres service and aicos_prod; migrate URL checked separately; no names leak", () => {
  const T = (a, b) => `api_db_target_matches_probe_db=${a}\nmigrate_db_target_matches_probe_db=${b}\n`;
  const full = (input) => runApiAwkFull(input).split("\n").slice(1).join("\n");
  const ok = "postgresql://aicos:PW@postgres:5432/aicos_prod?schema=public";
  assert.equal(full(`DATABASE_URL=${ok}\nMIGRATE_DATABASE_URL=${ok}\n`), T("true", "true"));
  assert.equal(full(`DATABASE_URL=postgresql://aicos:PW@postgres:5432/other\nMIGRATE_DATABASE_URL=${ok}\n`), T("false", "true"));
  assert.equal(full(`DATABASE_URL=postgresql://aicos:PW@db.example.com:5432/aicos_prod\nMIGRATE_DATABASE_URL=${ok}\n`), T("false", "true"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:p@ss@postgres:5432/aicos_prod\n"), T("true", "unavailable")); // '@' in password
  assert.equal(full("DATABASE_URL=postgresql://aicos@aicos-postgres/aicos_prod\n"), T("true", "unavailable"));
  assert.equal(full("DATABASE_URL=nonsense\n"), T("unavailable", "unavailable"));
  // Codex P2 (#301): the port is part of the target; omitted means 5432, any other port is a different target
  assert.equal(full(`DATABASE_URL=postgresql://aicos:PW@postgres:5433/aicos_prod\nMIGRATE_DATABASE_URL=postgresql://aicos:PW@postgres:5432/aicos_prod\n`), T("false", "true"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres:5432/aicos_prod\nMIGRATE_DATABASE_URL=postgresql://aicos:PW@postgres:6432/aicos_prod\n"), T("true", "false"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres:05432/aicos_prod\n"), T("true", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres:0/aicos_prod\n"), T("false", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres:/aicos_prod\n"), T("unavailable", "unavailable"));
  // ambiguous shapes are unavailable, never false
  assert.equal(full("DATABASE_URL=postgresql://aicos:p/w@postgres:5432/aicos_prod\n"), T("unavailable", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:p?w@postgres:5432/aicos_prod\n"), T("unavailable", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://postgres:5432/aicos_prod\n"), T("unavailable", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres.evil.com:5432/aicos_prod\n"), T("false", "unavailable"));
  assert.equal(full("DATABASE_URL=postgresql://aicos:PW@postgres%40evil/aicos_prod\n"), T("unavailable", "unavailable"));
  assert.equal(full(""), T("unavailable", "unavailable"));
  const out = runApiAwkFull("DATABASE_URL=postgresql://aicos:SECRETPW@evilhost:5432/privdb\nMIGRATE_DATABASE_URL=postgresql://x:y@h2/d2\n");
  for (const bad of ["SECRETPW", "evilhost", "privdb", "h2", "d2"]) assert.ok(!out.includes(bad), `leaked: ${bad}`);
});

test("table counts exclude the Prisma ledger table; its presence is a separate true/false line", () => {
  const lines = rlsSql();
  for (const label of ["tables_total=", "tables_owned_by_connection_role=", "tables_rls_enabled=", "tables_rls_forced="]) {
    const l = lines.find((x) => x.startsWith(`select '${label}`));
    assert.ok(l, label);
    assert.match(l, /c\.relname <> '_prisma_migrations'/, `${label} must exclude the ledger`);
  }
  assert.ok(lines.some((l) => /^select 'prisma_ledger_present=' \|\| \(count\(\*\) > 0\)::text .*c\.relname = '_prisma_migrations';$/.test(l)));
  assert.match(runRlsFilter("prisma_ledger_present=true\n", {}), /^prisma_ledger_present=true$/m);
  assert.match(runRlsFilter("prisma_ledger_present=yes\n", {}), /^prisma_ledger_present=unavailable$/m);
});

test("migration readout: counter SQL is fixed, runner counts skipped rows instead of dropping them, repo names only from the repo list", () => {
  const sql = rlsSql().join("\n");
  for (const l of ["total", "finished", "rolled_back", "unfinished", "distinct_names"]) assert.match(sql, new RegExp(`'migration_rows_${l}=`));
  const out = runRlsFilter(["migration_rows_total=67", "migration_rows_finished=66", "migration_rows_rolled_back=1", "migration_rows_unfinished=1", "migration_rows_distinct_names=66",
    `MIG|a_one|${sha("A")}`, "MIG|b_two|NOTHEX", `MIG|bad-name|${sha("Q")}`, `MIG|zzz_db_only|${sha("Z")}`].join("\n") + "\n", { a_one: "A", b_two: "B", c_three: "C" });
  assert.match(out, /^migration_rows_total=67$/m);
  assert.match(out, /^migration_rows_rolled_back=1$/m);
  assert.match(out, /^migration_rows_skipped_bad_name=1$/m);
  assert.match(out, /^migration_rows_skipped_bad_checksum=1$/m);
  assert.match(out, /^migration_checksum_match=1$/m);
  assert.match(out, /^migration_repo_not_applied=2$/m);
  assert.match(out, /^migration_repo_not_applied_name=b_two$/m);
  assert.match(out, /^migration_repo_not_applied_name=c_three$/m);
  assert.doesNotMatch(out, /zzz_db_only|bad-name|NOTHEX/);
  const all = runRlsFilter(`MIG|a_one|${sha("A")}\nMIG|b_two|${sha("B")}\nMIG|c_three|${sha("C")}\n`, { a_one: "A", b_two: "B", c_three: "C" });
  assert.match(all, /^migration_repo_not_applied_name=none$/m);
  assert.match(all, /^migration_repo_not_applied=0$/m);
  const none = runRlsFilter("migration_rows_total=0\n", { a_one: "A" });
  assert.match(none, /^migration_repo_not_applied=unavailable$/m);
  assert.match(none, /^migration_repo_not_applied_name=unavailable$/m);
});

// ---- BRA-223 migration ledger diagnostics ----
const LEDGER = ["migration_rows_total=67", "migration_rows_finished=66", "migration_rows_rolled_back=1", "migration_rows_unfinished=1", "migration_rows_distinct_names=66"];
const lineOf = (out, k) => out.split("\n").filter((l) => l.startsWith(`${k}=`));

test("BRA-223: a row with a non-standard checksum is named only from the repo list, otherwise other; the checksum never prints", () => {
  const upper = sha("A").toUpperCase();
  const raw = [...LEDGER, `MIG|a_one|${upper}`, "MIG|b_two|", "MIG|b_two_x", `MIG|gone_x|${"z".repeat(64)}`, `MIG|bad-name|${upper}`, `MIG|c_three|${sha("C")}`, "RBEND"].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", b_two: "B", c_three: "C" });
  // uppercase hex, empty checksum and a missing checksum field are all "not standard"; names come from the repo list
  assert.deepEqual(lineOf(out, "migration_rows_bad_checksum_name"), ["migration_rows_bad_checksum_name=a_one", "migration_rows_bad_checksum_name=b_two", "migration_rows_bad_checksum_name=other", "migration_rows_bad_checksum_name=other"]);
  assert.match(out, /^migration_rows_skipped_bad_checksum=4$/m);
  assert.match(out, /^migration_rows_skipped_bad_name=1$/m);
  assert.doesNotMatch(out, /bad-name|gone_x|b_two_x|zzzz|[0-9a-fA-F]{64}/);
  // an empty checksum is "other" only when the repo has no such directory; a repo directory name is printed
  assert.deepEqual(lineOf(runRlsFilter([...LEDGER, "MIG|b_two|", "RBEND"].join("\n") + "\n", { b_two: "B" }), "migration_rows_bad_checksum_name"), ["migration_rows_bad_checksum_name=b_two"]);
  // none, and at most five lines
  assert.deepEqual(lineOf(runRlsFilter([...LEDGER, `MIG|a_one|${sha("A")}`, "RBEND"].join("\n") + "\n", { a_one: "A" }), "migration_rows_bad_checksum_name"), ["migration_rows_bad_checksum_name=none"]);
  const many = runRlsFilter([...LEDGER, ...Array.from({ length: 8 }, (_, i) => `MIG|m_${i}|short`), "RBEND"].join("\n") + "\n", {});
  assert.equal(lineOf(many, "migration_rows_bad_checksum_name").length, 5);
  assert.match(many, /^migration_rows_skipped_bad_checksum=8$/m);
  // no ledger counters at all: unknown, not "none"
  assert.deepEqual(lineOf(runRlsFilter("probe_role_superuser=false\n", {}), "migration_rows_bad_checksum_name"), ["migration_rows_bad_checksum_name=unavailable"]);
});

test("BRA-223: rolled-back / unfinished rows are named only from the repo list; no end marker means unavailable", () => {
  const raw = [...LEDGER, "RB|c_three", "RB|zzz_db_only", "RB|bad name", "RB|a_one|extra", "RBEND"].join("\n") + "\n";
  const out = runRlsFilter(raw, { a_one: "A", c_three: "C" });
  assert.deepEqual(lineOf(out, "migration_rows_rolled_back_name"), ["migration_rows_rolled_back_name=c_three", "migration_rows_rolled_back_name=other", "migration_rows_rolled_back_name=other", "migration_rows_rolled_back_name=a_one"]);
  assert.doesNotMatch(out, /zzz_db_only|bad name|extra/);
  assert.deepEqual(lineOf(runRlsFilter([...LEDGER, "RBEND"].join("\n") + "\n", {}), "migration_rows_rolled_back_name"), ["migration_rows_rolled_back_name=none"]);
  // the RB query did not finish (no end marker): unavailable, never "none"
  assert.deepEqual(lineOf(runRlsFilter([...LEDGER, "RB|c_three"].join("\n") + "\n", { c_three: "C" }), "migration_rows_rolled_back_name"), ["migration_rows_rolled_back_name=unavailable"]);
  assert.deepEqual(lineOf(runRlsFilter("RBEND\n", {}), "migration_rows_rolled_back_name"), ["migration_rows_rolled_back_name=unavailable"]);
  assert.equal(lineOf(runRlsFilter([...LEDGER, ...Array.from({ length: 9 }, (_, i) => `RB|r_${i}`), "RBEND"].join("\n") + "\n", {}), "migration_rows_rolled_back_name").length, 5);
});

test("BRA-223: stripe table / index presence and the template rating consistency pass only yes|no|unavailable", () => {
  for (const k of ["stripe_webhook_events_table_present", "stripe_webhook_events_indexes_present", "template_rating_counter_consistent"]) {
    for (const v of ["yes", "no", "unavailable"]) assert.deepEqual(lineOf(runRlsFilter(`${k}=${v}\n`, {}), k), [`${k}=${v}`]);
    for (const v of ["true", "false", "1", "37", "yes please", "YES", ""]) assert.deepEqual(lineOf(runRlsFilter(`${k}=${v}\n`, {}), k), [`${k}=unavailable`], `${k}=${v}`);
    assert.deepEqual(lineOf(runRlsFilter("probe_role_superuser=true\n", {}), k), [`${k}=unavailable`]);
    // a count in first position is dropped (never printed); the first line that is exactly yes|no|unavailable wins
    const mixed = runRlsFilter(`${k}=7\n${k}=yes\n`, {});
    assert.deepEqual(lineOf(mixed, k), [`${k}=yes`]);
    assert.doesNotMatch(mixed, new RegExp(`${k}=7`));
  }
});

test("BRA-223: a huge ledger does not break the pipe: five lines out, filter exits 0 under pipefail (Codex P2)", () => {
  const long = (i) => `r${i}_${"x".repeat(200)}`;
  const rb = runRlsFilter([...LEDGER, ...Array.from({ length: 3000 }, (_, i) => `RB|${long(i)}`), "RBEND"].join("\n") + "\n", {});
  assert.equal(lineOf(rb, "migration_rows_rolled_back_name").length, 5);
  const bad = runRlsFilter([...LEDGER, ...Array.from({ length: 3000 }, (_, i) => `MIG|${long(i)}|short`), "RBEND"].join("\n") + "\n", {});
  assert.equal(lineOf(bad, "migration_rows_bad_checksum_name").length, 5);
  assert.match(bad, /^migration_rows_skipped_bad_checksum=3000$/m);
});

test("BRA-223: a failing SQL statement (missing table) cannot kill the step; the filter then prints unavailable for what is missing", () => {
  // psql runs with ON_ERROR_STOP; its exit status would be the remote script's (and ssh's) and the step would die
  // under set -e before the filter ran. The remote script must end with a command that always succeeds.
  const block = workflow.match(/<<'REMOTE_RLS' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_RLS\n/)[1].split("\n").map((l) => l.replace(/^ {10}/, ""));
  const lastCode = block.filter((l) => l.trim() !== "" && !l.trim().startsWith("#")).at(-1);
  assert.equal(lastCode, "true");
  assert.equal(block[block.lastIndexOf("SQL") + 1 + 2], "true", "true directly follows the SQL terminator (after its comment)");
  // and the filter, given output cut off before the new statements, reports them unavailable (not yes/no, not a crash)
  const cut = runRlsFilter([...LEDGER, `MIG|a_one|${sha("A")}`, "RBEND"].join("\n") + "\n", { a_one: "A" });
  for (const k of ["stripe_webhook_events_table_present", "stripe_webhook_events_indexes_present", "template_rating_counter_consistent"]) assert.deepEqual(lineOf(cut, k), [`${k}=unavailable`]);
});

test("BRA-223: the stripe objects are the ones the migration creates; the rating check reads the columns the schema maps", () => {
  const mig = readFileSync(join(ROOT, "packages/db/prisma/migrations/20260429_stripe_webhook_events/migration.sql"), "utf8");
  assert.match(mig, /CREATE TABLE IF NOT EXISTS "stripe_webhook_events"/);
  const idx = [...mig.matchAll(/CREATE INDEX IF NOT EXISTS "([a-z_]+)"/g)].map((m) => m[1]).sort();
  assert.deepEqual(idx, ["stripe_webhook_events_created_at_idx", "stripe_webhook_events_type_idx"]);
  const sql = rlsSql().join("\n");
  assert.match(sql, /to_regclass\('public\.stripe_webhook_events'\)/);
  for (const i of idx) assert.match(sql, new RegExp(`to_regclass\\('public\\.${i}'\\)`));
  // read-only: no write keyword anywhere in the rls SQL, and the PGOPTIONS keep statement_timeout and read-only
  assert.doesNotMatch(sql, /\b(insert|update|delete|alter|create|drop|truncate|grant|revoke|analyze|vacuum|refresh|copy)\b/i);
  assert.match(workflow, /PGOPTIONS='-c default_transaction_read_only=on -c statement_timeout=5000 -c idle_in_transaction_session_timeout=5000'[^\n]*\n[^\n]*"\$names" psql/);
  const schema = readFileSync(join(ROOT, "packages/db/prisma/schema.prisma"), "utf8");
  for (const f of ['@map("rating_avg")', '@map("rating_count")', '@map("template_id")', '@@map("company_templates")', '@@map("template_ratings")']) assert.ok(schema.includes(f), f);
  const q = sql.split("\n").find((l) => l.includes("'template_rating_counter_consistent="));
  assert.ok(q, "rating query present");
  assert.match(q, /t\.rating_count <> \(select count\(\*\) from public\.template_ratings r where r\.template_id = t\.id\)/);
  assert.match(q, /abs\(t\.rating_avg - coalesce\(\(select avg\(r\.rating\) from public\.template_ratings r where r\.template_id = t\.id\), 0\)\) >= 1e-6/);
  assert.match(q, /case when exists \(.*\) then 'no' else 'yes' end;$/);
});

// ---- BRA-162 backup-health ----
const backupBlock = () => workflow.match(/<<'REMOTE_BACKUP' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_BACKUP\n/)[1];

test("backup-health is a dispatch option and a validated mode", () => {
  assert.match(workflow, /- backup-health\n/);
  assert.match(workflow, /"\$PROBE_MODE" == backup-health( \|\| "\$PROBE_MODE" == [a-z-]+)* \]\]/);
  assert.match(workflow, /BRA-162\. Is the production backup healthy TODAY/);
});

test("backup-health remote script is read-only: no write/delete/restart/dump, only fixed-label echoes", () => {
  const b = backupBlock();
  assert.doesNotMatch(b, /\b(rm|mv|cp|tee|dd|touch|mkdir|pg_dump|pg_restore|kill|reboot)\b|docker (restart|stop|start|kill|rm|run|pull|prune|compose)|printenv|\.Config\.Env/);
  assertNoWriteForms(b, "backup-health body");
  // BRA-166: the aws tool may appear ONLY as the capability probe and ONE read-only listing call.
  const code = b.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  // split on ; && || | and $( so a second aws command on the same line is counted separately
  const awsUses = code.split(/;|&&|\|\||\||\$\(|\(/).flatMap((seg) => [...seg.matchAll(/\baws\b[^\n]*/g)].map((x) => x[0]));
  assert.equal(awsUses.length, 2, awsUses.join(" | "));
  assert.match(awsUses[0], /^aws >\/dev\/null/); // command -v aws >/dev/null
  assert.match(awsUses[1], /^aws s3api list-objects-v2 --bucket "\$BACKUP_S3_BUCKET" --prefix "\$\{BACKUP_S3_PREFIX\}aicos_prod_" --query "Contents\[\]\.LastModified" --output text 2>\/dev\/null/);
  assert.doesNotMatch(b, /\bs3 (cp|mv|rm|sync|mb|rb)\b|s3api (put|delete|copy|create|upload|restore)|--delete|--acl/);
  assert.doesNotMatch(b, /> *\/backups/);
  for (const l of b.split("\n").filter((x) => !x.trim().startsWith("num()"))) {
    for (const m of l.matchAll(/echo "([^"]*)"/g)) assert.match(m[1], /^[a-z0-9_]+=(\$|[a-z_]+$)/, `unsafe echo: ${l.trim()}`);
  }
  assert.match(b, /docker exec "\$bk" sh -c '/);
  assert.match(b, /docker exec "\$target" sh -c '/);
  assert.match(b, /timeout 60 nice -n 19 \$IO gzip -t/);
  assert.match(b, /default_transaction_read_only=on -c statement_timeout=5000/);
  assert.match(b, /begin read only;[\s\S]*pg_database_size[\s\S]*public\.memory_embeddings[\s\S]*commit;/);
  // no business-table row count in the public log: memory_embeddings is reported as yes|no only
  assert.match(b, /select 'memory_embeddings_nonempty=' \|\| case when exists \(select 1 from public\.memory_embeddings\) then 'yes' else 'no' end;/);
  assert.doesNotMatch(b, /memory_embeddings_rows|count\(\*\)/);
});

// Run the inner container script against a fake /backups, with portable stat/timeout/nice shims.
let lastAwsCalls = "";
function runInner({ files = {}, partial = [], env = {}, ageHours = 1, ages = {}, aws = null }) {
  const m = backupBlock().match(/docker exec "\$bk" sh -c '\n([\s\S]*?)\n\s+' 2>\/dev\/null/);
  const copier = backupBlock().match(/docker exec "\$target" sh -c '\n([\s\S]*?)\n\s+' 2>\/dev\/null/);
  assert.ok(m && copier, "both inner scripts present");
  const dir = mkdtempSync(join(tmpdir(), "backup-health-"));
  try {
    mkdirSync(join(dir, "backups"));
    mkdirSync(join(dir, "bin"));
    for (const [n, c] of Object.entries(files)) {
      writeFileSync(join(dir, "backups", n), c);
      const t = new Date(Date.now() - (ages[n] ?? ageHours) * 3600 * 1000 - 60000);
      spawnSync("touch", ["-t", [t.getFullYear(), t.getMonth() + 1, t.getDate(), t.getHours(), t.getMinutes()].map((n, i) => String(n).padStart(i ? 2 : 4, "0")).join(""), join(dir, "backups", n)]);
    }
    for (const p of partial) writeFileSync(join(dir, "backups", p), "x");
    const mac = process.platform === "darwin";
    writeFileSync(join(dir, "bin/stat"), `#!/bin/sh\ncase "$2" in %s) exec /usr/bin/stat ${mac ? "-f %z" : "-c %s"} "$3";; %Y) exec /usr/bin/stat ${mac ? "-f %m" : "-c %Y"} "$3";; esac\n`, { mode: 0o755 });
    writeFileSync(join(dir, "bin/timeout"), "#!/bin/sh\nshift\nexec \"$@\"\n", { mode: 0o755 });
    writeFileSync(join(dir, "bin/nice"), "#!/bin/sh\nshift 2\nexec \"$@\"\n", { mode: 0o755 });
    // Fake aws (BRA-166): records its arguments, prints canned output, exits with the given code. Absent = no aws tool.
    if (aws) writeFileSync(join(dir, "bin/aws"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${dir}/aws.log"\ncat "${dir}/aws.out"\nexit ${aws.rc ?? 0}\n`, { mode: 0o755 });
    if (aws) writeFileSync(join(dir, "aws.out"), aws.out ?? "");
    const script = m[1].replaceAll("/backups", `${dir}/backups`) + "\n" + copier[1];
    const r = spawnSync("sh", ["-c", script], { env: { PATH: `${dir}/bin:/usr/bin:/bin`, ...env }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    try { lastAwsCalls = readFileSync(join(dir, "aws.log"), "utf8").replaceAll(dir, "<dir>"); } catch { lastAwsCalls = ""; }
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const goodGz = () => gzipSync(randomBytes(6000));

test("backup-health inner script: healthy dump is reported with numbers and yes only", () => {
  const out = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": goodGz() }, ageHours: 3, env: { BACKUP_S3_BUCKET: "", AWS_ACCESS_KEY_ID: "placeholder-not-a-real-id" } });
  assert.match(out, /^local_dumps=1$/m);
  assert.match(out, /^partial_files_left=0$/m);
  assert.match(out, /^newest_dump_age_hours=[234]$/m);
  assert.match(out, /^newest_dump_non_empty=yes$/m);
  assert.match(out, /^newest_dump_gzip_valid=yes$/m);
  assert.match(out, /^offsite_bucket=empty$/m);
  assert.match(out, /^offsite_key=set$/m);
  assert.doesNotMatch(out, /placeholder|aicos_prod_|sql\.gz|\//);
});

test("backup-health inner script: corrupt and header-only dumps are not healthy; leftovers counted; unset env", () => {
  const out = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": Buffer.from("not gzip".repeat(300)), "aicos_prod_20261130-100000.sql.gz": goodGz() }, partial: ["aicos_prod_20261201-110000.sql.gz.part.123"] });
  assert.match(out, /^local_dumps=2$/m);
  assert.match(out, /^partial_files_left=1$/m);
  assert.match(out, /^newest_dump_non_empty=yes$/m);
  assert.match(out, /^newest_dump_gzip_valid=no$/m);
  assert.match(out, /^offsite_bucket=unset$/m);
  assert.match(out, /^offsite_key=unset$/m);
  const tiny = runInner({ files: { "aicos_prod_20261201-100000.sql.gz": gzipSync(Buffer.alloc(0)) } });
  assert.match(tiny, /^newest_dump_non_empty=no$/m);
});

test("backup-health inner script: no dumps prints only counters", () => {
  const out = runInner({});
  assert.match(out, /^local_dumps=0$/m);
  assert.doesNotMatch(out, /newest_dump_/);
});

// Run the runner-side filter exactly as shipped, against hostile raw output.
function runBackupFilter(raw) {
  const m = workflow.match(/( {12}labels="backup_container_state[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "backup-health runner filter present");
  const dir = mkdtempSync(join(tmpdir(), "backup-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const BH_LABELS = ["backup_container_state", "local_dumps", "newest_dump_age_hours", "oldest_dump_age_hours", "dumps_eligible_for_removal", "newest_dump_size_mb", "newest_dump_non_empty", "newest_dump_gzip_valid", "partial_files_left", "offsite_bucket", "offsite_key", "offsite_prefix", "offsite_region", "offsite_remote_objects", "offsite_remote_newest_age_hours", "log_dump_done", "log_dump_failed", "log_retention_removed", "offsite_last_upload_age_hours", "db_size_mb", "host_disk_free_mb", "host_mem_available_mb", "postgres_mem_limit_mb", "memory_embeddings_nonempty", "tenants_nonempty", "users_nonempty", "runs_nonempty", "approvals_nonempty", "paid_plan_company_present", "agents_with_elevated_tool_present", "postgres_oom_24h", "postgres_starts_24h", "api_oom_24h", "api_starts_24h", "backup_container_health"];

// Run the backup selection, actual container shell snippets and upload log parser
// together. Only this allowlisted PATH is visible, with no host Docker or AWS tools.
function runBackupLayout(mode) {
  const dir = mkdtempSync(join(tmpdir(), "backup-layout-"));
  try {
    for (const tool of ["sh", "grep", "sed", "wc", "tr", "sort", "head", "tail", "ls"]) {
      symlinkSync(realTool(tool), join(dir, tool));
    }
    writeFileSync(join(dir, "date"), `#!/bin/sh
case "$*" in
  "+%s") echo 1800000000 ;;
  "-d 2026-12-01T00:00:00+00:00 +%s") echo 1799989200 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
    const part = backupBlock().split('echo "host_disk_free_mb=')[0].replaceAll("/backups", "./absent");
    const r = spawnSync(realTool("bash"), ["-c", `
timeout() { shift; "$@"; }
sudo() {
  [[ "$1 $2" == "-n docker" ]] || return 1
  shift 2
  case "$1" in
    ps)
      echo aicos-backup
      case "$mode" in
        legacy*|missing) ;;
        unrelated) echo other-backup-offsite ;;
        duplicate) echo aicos-backup-offsite; echo other-backup-offsite ;;
        *) echo aicos-backup-offsite ;;
      esac ;;
    inspect)
      if [[ "$3" != '{{.State.Running}}' ]]; then echo healthy
      elif [[ "$4" == aicos-backup-offsite && "$mode" == stopped ]]; then echo false
      else echo true; fi ;;
    exec)
      name="$2"; shift 2
      if [[ "$name" == aicos-backup-offsite || "$mode" == legacy* || "$mode" == stale ]]; then
        BACKUP_S3_BUCKET=private-bucket AWS_ACCESS_KEY_ID=placeholder AWS_DEFAULT_REGION=eu-central-1 "$@"
        [[ "$mode" != failed-exec ]]
      else "$@"; fi ;;
    logs)
      if [[ "$4" == aicos-backup ]]; then
        echo read >> local-reads
        [[ "$mode" == legacy-empty ]] && return 0
        echo 'dump done'
        echo '[2026-12-01T00:00:00+00:00] off-site sync done'
        [[ "$mode" != *-local-failure ]]
      else
        echo 'ERROR: backup creation failed'
        if [[ "$mode" != no-copy ]]; then echo '[2026-12-01T00:00:00+00:00] off-site copy done: private-file'; fi
        [[ "$mode" != failed-log ]]
      fi ;;
    *) return 1 ;;
  esac
}
${part}`], { cwd: dir, encoding: "utf8", env: { PATH: dir, mode } });
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /private-|placeholder|aicos-|off-site /);
    assert.equal(readFileSync(join(dir, "local-reads"), "utf8"), "read\n");
    if (!mode.endsWith("-local-failure") && mode !== "legacy-empty") {
      assert.match(r.stdout, /^log_dump_done=1$/m);
      assert.match(r.stdout, /^log_dump_failed=0$/m);
    }
    return runBackupFilter(r.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const layout of ["legacy", "split"]) {
  test(`backup-health reads ${layout} copier settings and last successful upload`, () => {
    const out = runBackupLayout(layout);
    assert.match(out, /^offsite_bucket=set$/m);
    assert.match(out, /^offsite_key=set$/m);
    assert.match(out, /^offsite_region=eu-central-1$/m);
    assert.match(out, /^offsite_last_upload_age_hours=3$/m);
  });
}

test("backup-health does not guess a copier on partial or ambiguous deployments", () => {
  for (const mode of ["missing", "unrelated", "duplicate", "stopped", "stale", "failed-exec"]) {
    const out = runBackupLayout(mode);
    for (const line of out.split("\n").filter((l) => l.startsWith("offsite_"))) {
      assert.match(line, /=unavailable$/, mode + " " + line);
    }
  }
});

test("backup-health distinguishes an empty copy history from failed log reads", () => {
  assert.match(runBackupLayout("no-copy"), /^offsite_last_upload_age_hours=none$/m);
  assert.match(runBackupLayout("failed-log"), /^offsite_last_upload_age_hours=unavailable$/m);
});

test("backup-health distinguishes a failed dump log read from a successful empty log", () => {
  const empty = runBackupLayout("legacy-empty");
  const legacy = runBackupLayout("legacy-local-failure");
  const split = runBackupLayout("split-local-failure");
  for (const label of ["log_dump_done", "log_dump_failed", "log_retention_removed"]) {
    assert.match(empty, new RegExp(`^${label}=0$`, "m"));
    assert.match(legacy, new RegExp(`^${label}=unavailable$`, "m"));
    assert.match(split, new RegExp(`^${label}=unavailable$`, "m"));
  }
  assert.match(empty, /^offsite_last_upload_age_hours=none$/m);
  assert.match(legacy, /^offsite_last_upload_age_hours=unavailable$/m);
  assert.match(split, /^offsite_last_upload_age_hours=3$/m);
});

test("backup-health filter: always the fixed labels in order; anything else becomes unavailable; no value leaks", () => {
  const raw = [
    "backup_container_state=running", "local_dumps=7", "newest_dump_age_hours=5", "newest_dump_non_empty=yes",
    "newest_dump_gzip_valid=yes", "offsite_bucket=some-bucket-name", "offsite_key=set", "log_dump_done=3",
    "log_dump_failed=0 trailing words", "db_size_mb=1234", "evil_label=whatever", "scheme-like/path.gz", "api_oom_24h=-",
  ].join("\n");
  const out = runBackupFilter(raw);
  const lines = out.split("\n").filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split("=")[0]), BH_LABELS);
  assert.match(out, /^offsite_bucket=unavailable$/m);
  assert.match(out, /^log_dump_failed=unavailable$/m);
  assert.match(out, /^api_oom_24h=unavailable$/m);
  assert.match(out, /^db_size_mb=1234$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=none\n"), /^offsite_last_upload_age_hours=none$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=unset\n"), /^offsite_last_upload_age_hours=unset$/m);
  assert.match(runBackupFilter("offsite_last_upload_age_hours=my-bucket\n"), /^offsite_last_upload_age_hours=unavailable$/m);
  assert.doesNotMatch(out, /some-bucket-name|trailing|scheme-like|evil/);
  const re = /^(backup_container_state=(running|not_running|not_found|ambiguous)|newest_dump_non_empty=(yes|no|unavailable)|newest_dump_gzip_valid=(yes|no|unavailable)|offsite_(bucket|key)=(set|empty|unset|unavailable)|offsite_prefix=(set|unset|unavailable)|offsite_region=([a-z]{2}(-[a-z]+)+-[0-9]|other|unset|unavailable)|offsite_remote_objects=([0-9]+|unset|unavailable)|offsite_(last_upload|remote_newest)_age_hours=(none|unset)|[a-z_]+_nonempty=(yes|no|unavailable)|(paid_plan_company_present|agents_with_elevated_tool_present)=(yes|no|unavailable)|backup_container_health=(healthy|unhealthy|starting|none|unknown)|[a-z0-9_]+=(-?[0-9]+|unavailable))$/;
  for (const l of lines) assert.match(l, re);
  // memory_embeddings_nonempty passes only yes|no; a count (the old memory_embeddings_rows style) never reaches the log
  for (const v of ["yes", "no"]) assert.match(runBackupFilter(`memory_embeddings_nonempty=${v}\n`), new RegExp(`^memory_embeddings_nonempty=${v}$`, "m"));
  for (const v of ["1", "37", "unavailable", "true"]) assert.match(runBackupFilter(`memory_embeddings_nonempty=${v}\n`), /^memory_embeddings_nonempty=unavailable$/m, v);
  const old = runBackupFilter("memory_embeddings_rows=37\n");
  assert.doesNotMatch(old, /memory_embeddings_rows|37/);
  assert.match(old, /^memory_embeddings_nonempty=unavailable$/m);
});

// ---- BRA-166 backup-health additions ----
const fmtTs = (ms, offsetMin = 0, style = "colon") => {
  const base = new Date(ms + offsetMin * 60000).toISOString();
  const sign = offsetMin < 0 ? "-" : "+";
  const a = Math.abs(offsetMin);
  const off = `${sign}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
  return style === "z" ? base : base.slice(0, 19) + off;
};
const H = 3600 * 1000;
const dumpNames = Array.from({ length: 10 }, (_, i) => `aicos_prod_202611${String(i + 1).padStart(2, "0")}-100000.sql.gz`);
// name 01 is the oldest name; ages in hours. 04 is old on disk but inside the newest 7.
const dumpAges = [480, 408, 300, 500, 100, 80, 60, 40, 20, 1];

test("backup-health inner script: oldest dump age and dumps eligible for removal follow the retention rule", () => {
  const files = Object.fromEntries(dumpNames.map((n) => [n, goodGz()]));
  const ages = Object.fromEntries(dumpNames.map((n, i) => [n, dumpAges[i]]));
  // default 7 / 14 days: outside the newest 7 = names 01,02,03; >= 15 full days = 01 (480 h), 02 (408 h) => 2. 03 is 12.5 days. 04 is 500 h but kept.
  const d = runInner({ files, ages });
  assert.match(d, /^local_dumps=10$/m);
  assert.match(d, /^oldest_dump_age_hours=(479|480|481)$/m);
  assert.match(d, /^dumps_eligible_for_removal=2$/m);
  // custom settings are honoured exactly as the backup loop reads them: keep 3, 10 days => names 01..04 are beyond 3 and older than 10 days.
  assert.match(runInner({ files, ages, env: { BACKUP_KEEP_MIN: "3", BACKUP_RETENTION_DAYS: "10" } }), /^dumps_eligible_for_removal=4$/m);
  // invalid / zero settings fall back to 7 and 14 (never "remove everything")
  for (const env of [{ BACKUP_KEEP_MIN: "0" }, { BACKUP_KEEP_MIN: "abc", BACKUP_RETENTION_DAYS: "-5" }, { BACKUP_KEEP_MIN: "$(id)", BACKUP_RETENTION_DAYS: "1; touch x" }]) {
    assert.match(runInner({ files, ages, env }), /^dumps_eligible_for_removal=2$/m, JSON.stringify(env));
  }
  // fewer dumps than KEEP: nothing eligible; hostile file name (space, quote) never breaks the count nor reaches the output
  const few = runInner({ files: { "aicos_prod_20261101-100000.sql.gz": goodGz(), "aicos_prod_20261102 evil';x.sql.gz": goodGz() }, ageHours: 900 });
  assert.match(few, /^dumps_eligible_for_removal=0$/m);
  assert.match(few, /^oldest_dump_age_hours=(89[89]|90[01])$/m);
  assert.doesNotMatch(few, /evil|aicos_prod_|;/);
  assert.doesNotMatch(runInner({}), /oldest_dump_age_hours|dumps_eligible_for_removal/);
});

test("backup-health inner script: offsite_prefix is only set|unset and offsite_region is printed only when region-shaped", () => {
  const out = runInner({ env: { BACKUP_S3_PREFIX: "secret-team/path/", AWS_DEFAULT_REGION: "eu-central-1" } });
  assert.match(out, /^offsite_prefix=set$/m);
  assert.match(out, /^offsite_region=eu-central-1$/m);
  assert.doesNotMatch(out, /secret-team|path/);
  assert.match(runInner({ env: { BACKUP_S3_PREFIX: "" } }), /^offsite_prefix=unset$/m);
  assert.match(runInner({}), /^offsite_prefix=unset$/m);
  assert.match(runInner({}), /^offsite_region=unset$/m);
  assert.match(runInner({ env: { AWS_DEFAULT_REGION: "" } }), /^offsite_region=unset$/m);
  assert.match(runInner({ env: { AWS_DEFAULT_REGION: "us-gov-west-1" } }), /^offsite_region=us-gov-west-1$/m);
  const hostile = ["EU-CENTRAL-1", "eu-central-1; rm -rf /", "eu-central-1\nbucket_name=leaked", "my-minio-region", "eu_central_1", "eu-central-1 ", "https://s3.example.com", "eu-central-12", "x".repeat(300), "$(id)", "eu-central-1\n", "..", "a-1"];
  for (const region of hostile) {
    const o = runInner({ env: { AWS_DEFAULT_REGION: region } });
    assert.match(o, /^offsite_region=other$/m, JSON.stringify(region));
    assert.doesNotMatch(o, /leaked|minio|example|rm -rf|xxxx|EU-CENTRAL/);
    assert.equal(o.split("\n").filter((l) => l.startsWith("offsite_region=")).length, 1);
  }
});

test("backup-health inner script: remote object count and newest age come from ONE read-only listing, only numbers printed", () => {
  const now = Date.now();
  const env = { BACKUP_S3_BUCKET: "my-private-bucket-name", AWS_ACCESS_KEY_ID: "placeholder-not-a-real-id", BACKUP_S3_PREFIX: "aicos-prod/" };
  // timestamps in several offset styles; the newest is 5 h ago (written with +02:00). Garbage and hostile tokens are ignored.
  const outTxt = [fmtTs(now - 30 * H), fmtTs(now - 5 * H, 120), fmtTs(now - 9 * H, -300), fmtTs(now - 12 * H, 0, "z"), "s3://my-private-bucket-name/aicos-prod/aicos_prod_x.sql.gz", "AccessDenied", "2026-13-45T25:61:61+00:00", "1970-01-01T00:00:00+00:00"].join("\t") + "\n" + fmtTs(now - 40 * H) + "\n";
  const o = runInner({ env, aws: { out: outTxt } });
  assert.match(o, /^offsite_remote_objects=5$/m);
  assert.match(o, /^offsite_remote_newest_age_hours=[456]$/m);
  assert.doesNotMatch(o, /my-private-bucket-name|aicos-prod|s3:|AccessDenied/);
  assert.equal(lastAwsCalls.trim(), "s3api list-objects-v2 --bucket my-private-bucket-name --prefix aicos-prod/aicos_prod_ --query Contents[].LastModified --output text");
  // date arithmetic across a leap day and in January/February (days-from-civil edge cases)
  for (const iso of ["2024-02-29T23:59:59+00:00", "2023-01-01T00:00:00Z", "2022-03-01T00:00:00+00:00", "2000-01-31T10:00:00-05:00", "2024-06-30T10:00:00.123456+02:00", "2024-06-30T10:00:00.5Z"]) {
    const m = iso.match(/^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.\d+)?(Z|([+-])(\d\d):(\d\d))$/);
    let epoch = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
    if (m[8]) epoch -= (m[8] === "-" ? -1 : 1) * (+m[9] * 3600 + +m[10] * 60) * 1000;
    const expected = Math.floor((Date.now() - epoch) / H);
    const got = Number(runInner({ env, aws: { out: iso + "\n" } }).match(/^offsite_remote_newest_age_hours=(-?\d+)$/m)?.[1]);
    assert.ok(Math.abs(got - expected) <= 1, `${iso}: got ${got}, expected ${expected}`);
  }
  // listing denied / failed => unavailable (never a guess); empty bucket => 0 and none
  const denied = runInner({ env, aws: { out: "AccessDenied: User is not authorized to perform s3:ListBucket on my-private-bucket-name\n", rc: 255 } });
  assert.match(denied, /^offsite_remote_objects=unavailable$/m);
  assert.match(denied, /^offsite_remote_newest_age_hours=unavailable$/m);
  assert.doesNotMatch(denied, /my-private|AccessDenied|ListBucket/);
  const none = runInner({ env, aws: { out: "None\n" } });
  assert.match(none, /^offsite_remote_objects=0$/m);
  assert.match(none, /^offsite_remote_newest_age_hours=none$/m);
  // rc 0 but garbage or empty output is NOT "zero objects": unavailable
  for (const garbage of ["<html>proxy error</html>\n", "", "none\n", "0\n"]) {
    const junk = runInner({ env, aws: { out: garbage } });
    assert.match(junk, /^offsite_remote_objects=unavailable$/m, JSON.stringify(garbage));
    assert.match(junk, /^offsite_remote_newest_age_hours=unavailable$/m);
  }
  // no aws tool in the container => unavailable
  const noTool = runInner({ env });
  assert.match(noTool, /^offsite_remote_objects=unavailable$/m);
  assert.match(noTool, /^offsite_remote_newest_age_hours=unavailable$/m);
  // bucket empty / key empty => unset and aws is not even called
  const noBucket = runInner({ env: { ...env, BACKUP_S3_BUCKET: "" }, aws: { out: fmtTs(now) } });
  assert.match(noBucket, /^offsite_remote_objects=unset$/m);
  assert.match(noBucket, /^offsite_remote_newest_age_hours=unset$/m);
  assert.equal(lastAwsCalls, "");
  const noKey = runInner({ env: { ...env, AWS_ACCESS_KEY_ID: "" }, aws: { out: fmtTs(now) } });
  assert.match(noKey, /^offsite_remote_objects=unset$/m);
  assert.equal(lastAwsCalls, "");
});

test("backup-health filter: BRA-166 labels accept only their fixed words and never echo hostile values", () => {
  const ok = runBackupFilter(["offsite_prefix=set", "offsite_region=eu-central-1", "offsite_remote_objects=12", "offsite_remote_newest_age_hours=3", "oldest_dump_age_hours=400", "dumps_eligible_for_removal=2"].join("\n") + "\n");
  for (const l of ["offsite_prefix=set", "offsite_region=eu-central-1", "offsite_remote_objects=12", "offsite_remote_newest_age_hours=3", "oldest_dump_age_hours=400", "dumps_eligible_for_removal=2"]) assert.match(ok, new RegExp(`^${l}$`, "m"));
  for (const l of ["offsite_region=other", "offsite_region=unset", "offsite_remote_objects=unset", "offsite_remote_newest_age_hours=none", "offsite_remote_newest_age_hours=unset", "offsite_prefix=unset"]) assert.match(runBackupFilter(l + "\n"), new RegExp(`^${l}$`, "m"), l);
  const bad = runBackupFilter(["offsite_prefix=aicos-prod/", "offsite_region=eu-central-1; echo hi", "offsite_remote_objects=12abc", "offsite_remote_newest_age_hours=s3://x", "oldest_dump_age_hours=many", "dumps_eligible_for_removal=1 2"].join("\n") + "\n");
  for (const l of ["offsite_prefix", "offsite_region", "offsite_remote_objects", "offsite_remote_newest_age_hours", "oldest_dump_age_hours", "dumps_eligible_for_removal"]) assert.match(bad, new RegExp(`^${l}=unavailable$`, "m"), l);
  assert.doesNotMatch(bad, /aicos-prod|echo|12abc|s3:|many/);
  // a multi-line region value in the raw log cannot smuggle a second label or an unknown line
  const inj = runBackupFilter("offsite_region=EU\nbucket_name=leaked\nsome/path.gz\n");
  assert.match(inj, /^offsite_region=unavailable$/m);
  assert.doesNotMatch(inj, /leaked|path/);
  assert.equal(inj.split("\n").filter((l) => l.startsWith("offsite_region=")).length, 1);
});

test("backup-health heredoc terminators sit at column 0 after YAML dedent", () => {
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_BACKUP$/m);
  assert.match(dedented, /^SQLB$/m);
});

// ---- BRA-007 (i): *_nonempty flags, never a row count ----
test("backup-health SQL: tenants/users/runs/approvals are existence checks inside the read-only block, no counts", () => {
  const sql = workflow.match(/<<'SQLB'\n([\s\S]*?)\n\s+SQLB\n/)[1].split("\n").map((l) => l.trim()).filter(Boolean);
  assert.equal(sql[0], "begin read only;");
  assert.equal(sql.at(-1), "commit;");
  for (const t of ["tenants", "users", "runs", "approvals"]) {
    const l = sql.filter((x) => x.startsWith(`select '${t}_nonempty='`));
    assert.equal(l.length, 1, t);
    assert.equal(l[0], `select '${t}_nonempty=' || case when exists (select 1 from public.${t}) then 'yes' else 'no' end;`);
    assert.doesNotMatch(sql.filter((x) => new RegExp(`public\\.${t}\\b`).test(x)).join("\n"), /count|sum\(|array_agg|string_agg|limit/i);
  }
  assert.doesNotMatch(sql.join("\n"), /\b(insert|update|delete|truncate|drop|alter|create|grant|revoke|copy|set |vacuum|analyze)\b/i);
});

test("backup-health filter: *_nonempty passes only yes|no; counts and hostile values become unavailable", () => {
  const L = ["tenants_nonempty", "users_nonempty", "runs_nonempty", "approvals_nonempty"];
  const ok = runBackupFilter("tenants_nonempty=yes\nusers_nonempty=no\nruns_nonempty=yes\napprovals_nonempty=no\n");
  assert.match(ok, /^tenants_nonempty=yes$/m);
  assert.match(ok, /^users_nonempty=no$/m);
  const bad = runBackupFilter(["tenants_nonempty=12", "users_nonempty=1", "runs_nonempty=true", "approvals_nonempty=yes please", "tenants_nonempty=42"].join("\n") + "\n");
  for (const l of L) assert.match(bad, new RegExp(`^${l}=unavailable$`, "m"), l);
  assert.doesNotMatch(bad, /=(12|1|42|true)$|please/m);
  // a count smuggled in first position never reaches the log, even if a valid line follows later
  const mixed = runBackupFilter("tenants_nonempty=7\ntenants_nonempty=yes\n");
  assert.equal(mixed.split("\n").filter((l) => l.startsWith("tenants_nonempty=")).length, 1);
  assert.match(mixed, /^tenants_nonempty=yes$/m);
  assert.doesNotMatch(mixed, /=7$/m);
  assert.deepEqual(runBackupFilter("").split("\n").filter((l) => /_nonempty=/.test(l)), ["memory_embeddings_nonempty", ...L].map((l) => `${l}=unavailable`));
});

// ---- paid_plan_company_present: one exists() query, yes|no|unavailable, never a count ----
test("backup-health SQL: paid_plan_company_present is one exists() over companies joined to tenants.plan, no count, name or id", () => {
  const sql = workflow.match(/<<'SQLB'\n([\s\S]*?)\n\s+SQLB\n/)[1].split("\n").map((l) => l.trim()).filter(Boolean);
  const l = sql.filter((x) => x.startsWith("select 'paid_plan_company_present='"));
  assert.equal(l.length, 1);
  assert.equal(l[0], "select 'paid_plan_company_present=' || case when exists (select 1 from public.companies c join public.tenants t on t.id = c.tenant_id where t.plan::text not in ('FREE', 'MANUAL_REVIEW')) then 'yes' else 'no' end;");
  assert.doesNotMatch(l[0], /count|sum\(|array_agg|string_agg|limit|slug|\.name/i);
  assert.equal(sql.at(-1), "commit;");
  assert.equal(sql.at(-3), l[0], "the plan line comes right after the *_nonempty lines, before agents_with_elevated_tool_present");
  // The free/unset set is derived from the code: every value of the Plan enum (schema.prisma) that is
  // neither a new-sale plan (PLAN_ORDER in plans.ts) nor an InternalPaidPlan (iap/catalog.ts).
  const schema = readFileSync(join(ROOT, "packages/db/prisma/schema.prisma"), "utf8");
  const enumNames = schema.match(/enum Plan \{([^}]*)\}/)[1].split("\n").map((x) => x.trim()).filter(Boolean);
  const plans = readFileSync(join(ROOT, "packages/core/src/constants/plans.ts"), "utf8");
  const catalog = readFileSync(join(ROOT, "packages/api/src/modules/billing/iap/catalog.ts"), "utf8");
  const newSale = plans.match(/NEW_SALE_PLAN_ORDER = \[([^\]]*)\]/)[1].match(/"[A-Z_]+"/g).map((x) => x.slice(1, -1));
  const internalPaid = catalog.match(/InternalPaidPlan = ([^;]*);/)[1].match(/"[A-Z_]+"/g).map((x) => x.slice(1, -1));
  const free = enumNames.filter((n) => !newSale.includes(n) && !internalPaid.includes(n)).sort();
  assert.deepEqual(free, ["FREE", "MANUAL_REVIEW"]);
  const listed = l[0].match(/not in \(([^)]*)\)/)[1].match(/'[A-Z_]+'/g).map((x) => x.slice(1, -1)).sort();
  assert.deepEqual(listed, free);
  // and the schema default is the unset value
  assert.match(schema, /plan\s+Plan\s+@default\(MANUAL_REVIEW\)/);
});

// ---- agents_with_elevated_tool_present: fixed name list tied to registry.ts ToolMeta ----
test("backup-health SQL: agents_with_elevated_tool_present is one exists() over agents.tools with a list equal to the registry's elevated tools", () => {
  const sql = workflow.match(/<<'SQLB'\n([\s\S]*?)\n\s+SQLB\n/)[1].split("\n").map((l) => l.trim()).filter(Boolean);
  const l = sql.filter((x) => x.startsWith("select 'agents_with_elevated_tool_present='"));
  assert.equal(l.length, 1);
  assert.match(l[0], /^select 'agents_with_elevated_tool_present=' \|\| case when exists \(select 1 from public\.agents a where a\.tools \?\| array\[('[a-z_]+'(, )?)+\]\) then 'yes' else 'no' end;$/);
  assert.doesNotMatch(l[0], /count|sum\(|array_agg|string_agg|limit|\.name|\bid\b/i);
  assert.equal(sql.at(-1), "commit;");
  assert.equal(sql.at(-2), l[0], "the new line is last, so an error here cannot hide the earlier fields");
  // The set is derived from the code with the runtime's own rule: a tool whose meta says paidExternalCall: true,
  // or that isMoneyTouching() treats as money-touching: `meta.moneyTouching ?? meta.requiresApproval`
  // (registry.ts isMoneyTouching), so an approval-gated tool without an explicit moneyTouching is included.
  const isMoneyTouchingRule = readFileSync(join(ROOT, "packages/api/src/modules/agent/registry.ts"), "utf8");
  assert.match(isMoneyTouchingRule, /return meta\.moneyTouching \?\? meta\.requiresApproval;/, "the runtime rule changed: update this test's derivation");
  const registry = readFileSync(join(ROOT, "packages/api/src/modules/agent/registry.ts"), "utf8");
  const heads = [...registry.matchAll(/^ {2}name: "([a-z0-9_]+)",$/gm)];
  assert.ok(heads.length >= 30, `expected to find the registry tools, got ${heads.length}`);
  // Guards against a registry shape this parser cannot read: every 2-space `meta:` must be an object literal
  // (no spread or shared constant), and every one of them must be matched to a tool below.
  // (`meta: ToolMeta | undefined,` is the parameter of a helper function, not a tool.)
  assert.doesNotMatch(registry, /^ {2}meta:(?! \{|\s*ToolMeta\b)/m, "a tool meta is not an object literal: update the derivation");
  const metaCount = (registry.match(/^ {2}meta: \{/gm) || []).length;
  // Balanced-brace body of the 2-space `meta: { ... }` in a tool block (handles nested braces and many lines).
  const metaBody = (block) => {
    const at = block.search(/^ {2}meta: \{/m);
    if (at < 0) return null;
    const open = block.indexOf("{", at);
    let depth = 0;
    for (let j = open; j < block.length; j++) {
      if (block[j] === "{") depth++;
      else if (block[j] === "}" && --depth === 0) return block.slice(open + 1, j);
    }
    assert.fail("unbalanced meta braces");
  };
  const elevated = [];
  let metaSeen = 0;
  heads.forEach((h, i) => {
    const block = registry.slice(h.index, i + 1 < heads.length ? heads[i + 1].index : registry.length);
    const m = metaBody(block);
    if (m === null) return; // no meta: isMoneyTouching(undefined) is false
    metaSeen++;
    const flag = (k) => { const x = m.match(new RegExp(`\\b${k}:\\s*(true|false)\\b`)); return x ? x[1] === "true" : undefined; };
    const money = flag("moneyTouching") ?? flag("requiresApproval") ?? false; // moneyTouching ?? requiresApproval
    if (flag("paidExternalCall") === true || money) elevated.push(h[1]);
  });
  assert.equal(metaSeen, metaCount, "a tool block with a meta was not matched (single-quoted name, other indentation, ...)");
  assert.ok(elevated.length >= 8, `registry elevated tools: ${elevated.join(",")}`);
  const listed = l[0].match(/array\[([^\]]*)\]/)[1].match(/'[a-z_]+'/g).map((x) => x.slice(1, -1)).sort();
  assert.deepEqual(listed, [...elevated].sort());
  for (const must of ["generate_image", "generate_video", "text_to_speech", "web_research_deep", "ad_spend", "make_outbound_call", "external_control", "create_pull_request"]) assert.ok(listed.includes(must), must);
});

test("backup-health filter: agents_with_elevated_tool_present passes only yes|no|unavailable", () => {
  assert.match(runBackupFilter("agents_with_elevated_tool_present=yes\n"), /^agents_with_elevated_tool_present=yes$/m);
  assert.match(runBackupFilter("agents_with_elevated_tool_present=no\n"), /^agents_with_elevated_tool_present=no$/m);
  for (const v of ["2", "true", "ad_spend", "yes please"]) {
    const o = runBackupFilter(`agents_with_elevated_tool_present=${v}\n`);
    assert.match(o, /^agents_with_elevated_tool_present=unavailable$/m, v);
    assert.doesNotMatch(o, /ad_spend|please|=2$|=true$/m);
  }
  assert.match(runBackupFilter(""), /^agents_with_elevated_tool_present=unavailable$/m);
});

test("backup-health filter: paid_plan_company_present passes only yes|no|unavailable", () => {
  assert.match(runBackupFilter("paid_plan_company_present=yes\n"), /^paid_plan_company_present=yes$/m);
  assert.match(runBackupFilter("paid_plan_company_present=no\n"), /^paid_plan_company_present=no$/m);
  for (const v of ["3", "true", "yes please", "Acme Inc"]) {
    const o = runBackupFilter(`paid_plan_company_present=${v}\n`);
    assert.match(o, /^paid_plan_company_present=unavailable$/m, v);
    assert.doesNotMatch(o, /Acme|please|=3$|=true$/m);
  }
  const mixed = runBackupFilter("paid_plan_company_present=5\npaid_plan_company_present=yes\n");
  assert.equal(mixed.split("\n").filter((x) => x.startsWith("paid_plan_company_present=")).length, 1);
  assert.match(runBackupFilter(""), /^paid_plan_company_present=unavailable$/m);
});

// ---- Guard: every remote script must PARSE the way the server's bash will parse it ----
// Live run 46820157325 (rls-readout) failed with a bash syntax error: an apostrophe in an awk comment ended the
// single-quoted awk program. The tests ran that awk program directly, never through bash, so nothing caught it.
// Here every `ssh ... 'bash -s' <<'TAG'` heredoc body is extracted exactly as the runner sends it (the YAML
// `run: |` indentation removed) and parsed with `bash -n` (parse only, nothing is executed).
const probeModes = (text) => {
  const m = text.match(/^ +options:\n((?: +- [a-z-]+\n)+)/m);
  assert.ok(m, "mode options list present");
  return [...m[1].matchAll(/- ([a-z-]+)/g)].map((x) => x[1]);
};
function remoteScripts(text) {
  const lines = text.split("\n");
  const out = [];
  lines.forEach((l, i) => {
    // deploy-look sends its script through `cat`, behind lines that carry the switch names and the deploy script.
    const m = l.match(/(?:'bash -s'|^\s*cat) <<'(REMOTE[A-Z_]*)'/);
    if (!m) return;
    const end = lines.findIndex((x, j) => j > i && x.trim() === m[1]);
    assert.ok(end > i, `heredoc ${m[1]} has no terminator`);
    let r = i;
    while (r >= 0 && !/^\s*run:\s*\|/.test(lines[r])) r--;
    assert.ok(r >= 0, `no "run: |" block above heredoc ${m[1]}`);
    let f = r + 1;
    while (lines[f].trim() === "") f++;
    const indent = lines[f].match(/^ */)[0].length; // the block's common YAML indentation
    const body = lines.slice(i + 1, end).map((x) => x.slice(Math.min(indent, x.match(/^ */)[0].length))).join("\n") + "\n";
    out.push({ tag: m[1], body });
  });
  return out;
}
function bashParses(body) {
  const dir = mkdtempSync(join(tmpdir(), "remote-syntax-"));
  try {
    const f = join(dir, "remote.sh");
    writeFileSync(f, body);
    const r = spawnSync("bash", ["-n", f], { encoding: "utf8" });
    return { ok: r.status === 0, err: r.stderr.replaceAll(dir, "").trim().split("\n").slice(0, 2).join(" | ") };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("every mode's remote script parses with bash -n (one script per mode in the dispatch list)", () => {
  const modes = probeModes(workflow);
  assert.ok(modes.length >= 5, `modes: ${modes.join(",")}`);
  const scripts = remoteScripts(workflow);
  // A new mode must come with its own remote script, which is then covered here; a mode without one needs a human look.
  assert.equal(scripts.length, modes.length, `modes (${modes.join(",")}) vs remote scripts (${scripts.map((s) => s.tag).join(",")})`);
  for (const s of scripts) {
    assert.ok(s.body.length > 200, `${s.tag}: suspiciously short script`);
    const p = bashParses(s.body);
    assert.ok(p.ok, `${s.tag} does not parse: ${p.err}`);
  }
});

test("the parse guard can fail: the historical apostrophe-in-awk-comment bug and an unterminated quote are both rejected", () => {
  const scripts = remoteScripts(workflow);
  // Mutation 1 (the real bug): an apostrophe inside a comment of the single-quoted awk program of rls-readout.
  const rls = scripts.find((s) => s.tag === "REMOTE_RLS");
  assert.ok(rls, "rls-readout script present");
  const lines = rls.body.split("\n");
  const start = lines.findIndex((l) => l.includes("awk -v probe=aicos '"));
  assert.ok(start >= 0, "awk program found");
  const comment = lines.findIndex((l, i) => i > start && l.trim().startsWith("#"));
  assert.ok(comment > start, "a comment inside the awk program found");
  const mutated = lines.map((l, i) => (i === comment ? `${l} the probe's psql` : l)).join("\n");
  const bad = bashParses(mutated);
  assert.equal(bad.ok, false, "an apostrophe in the awk comment must make bash -n fail");
  assert.match(bad.err, /syntax error|unexpected/);
  // Mutation 2: any script with an unterminated quote at the end must fail too (proves the guard parses every script).
  for (const s of scripts) assert.equal(bashParses(`${s.body}echo 'oops\n`).ok, false, `${s.tag}: unterminated quote accepted`);
});

test("shellcheck (errors only) on every remote script, when shellcheck is on the PATH", (t) => {
  const have = spawnSync("shellcheck", ["--version"], { encoding: "utf8" });
  if (have.error || have.status !== 0) {
    t.skip("shellcheck is not installed here (GitHub's ubuntu runners ship it); bash -n above is the always-on guard");
    return;
  }
  for (const s of remoteScripts(workflow)) {
    const dir = mkdtempSync(join(tmpdir(), "remote-shellcheck-"));
    try {
      const f = join(dir, "remote.sh");
      writeFileSync(f, s.body);
      const r = spawnSync("shellcheck", ["-s", "bash", "-S", "error", f], { encoding: "utf8" });
      assert.equal(r.status, 0, `${s.tag}: ${r.stdout.replaceAll(dir, "").slice(0, 400)}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ---- BRA-183 mem-peaks ----
const memBlock = () => workflow.match(/<<'REMOTE_MEMPEAKS' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_MEMPEAKS\n/)[1];
const MIB = 1048576;
const ROLES = ["postgres", "api", "redis", "ui", "backup"];
const hexId = (c) => c.repeat(64);

test("mem-peaks is a dispatch option, a validated mode, and its heredoc terminator sits at column 0", () => {
  assert.match(workflow, /- mem-peaks\n/);
  assert.match(workflow, /"\$PROBE_MODE" == mem-peaks( \|\| "\$PROBE_MODE" == [a-z-]+)* \]\]/);
  assert.match(workflow, /elif \[\[ "\$PROBE_MODE" == mem-peaks \]\]; then/);
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_MEMPEAKS$/m);
});

test("mem-peaks remote script: fixed read-only command list; no exec, stats, writes, or event counters", () => {
  const b = memBlock();
  const code = b.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  // every docker call is one of three fixed shapes
  const dockerCalls = [...code.matchAll(/docker [^\n)]*/g)].map((x) => x[0].trim());
  assert.ok(dockerCalls.length >= 2);
  // anchored: nothing may follow the fixed arguments except the stderr discard (a pipe to grep is cut off first)
  for (const c of dockerCalls) assert.match(c.split(" | ")[0].trim(), /^docker (ps -a --format '\{\{\.Names\}\}'|inspect -f '\{\{\.Id\}\}' "\$names"|inspect -f '\{\{\.State\.StartedAt\}\}' "\$names"|system df --format '\{\{\.Type\}\}\|\{\{\.TotalCount\}\}\|\{\{\.Size\}\}'|info --format '\{\{\.DockerRootDir\}\}'|info --format '\{\{\.Driver\}\}\|\{\{json \.DriverStatus\}\}'|images -f dangling=true -q)( 2>\/dev\/null)?$/, c);
  assert.doesNotMatch(code, /docker (exec|stats|events|image\b|rmi|builder|buildx|network|volume|container|system prune|run|rm|stop|start|restart|kill|pull|prune|compose|cp|update)|\b(rm|mv|cp|tee|dd|touch|mkdir|pg_dump|kill|reboot|ssh|curl|wget|nc)\b|printenv|\.Config\.Env|_starts_24h|api_starts/);
  assertNoWriteForms(code, "mem-peaks body");
  // no output redirection except to /dev/null
  assert.doesNotMatch(code.replaceAll("2>/dev/null", "").replaceAll(">/dev/null", ""), />/);
  // sudo is only ever used for docker
  for (const m of code.matchAll(/sudo -n (\S+)/g)) assert.equal(m[1], "docker");
});

// Run the remote script against a fake docker, fake cgroup tree, fake /proc and fake free.
const DISK_DEFAULT = { sdf: "Images|12|3.456GB\nContainers|5|120MB\nLocal Volumes|3|2.1GB\nBuild Cache|0|0B\n", sdfRc: 0, info: "/var/lib/docker\n", dangling: "sha256aaaa\nsha256bbbb\n", danglingRc: 0, driverInfo: 'overlay2|[["Backing Filesystem","extfs"],["Supports d_type","true"]]\n', driverRc: 0, rootDev: "64769", dockerDev: "64769", freeRoot: 5000, freeDocker: 5000 };
function runMem({ containers = {}, cgroups = {}, psi = null, vmstat = null, controllers = true, disk = {}, free ="              total        used        free      shared  buff/cache   available\nMem:           1910        1100         100          10         700         790\nSwap:          4095         300        3795\n" }) {
  const dir = mkdtempSync(join(tmpdir(), "mem-peaks-"));
  try {
    const bin = join(dir, "bin"), cg = join(dir, "cg"), fx = join(dir, "fx");
    for (const d of [bin, cg, fx, join(fx, "id"), join(fx, "started")]) mkdirSync(d, { recursive: true });
    writeFileSync(join(fx, "names"), Object.values(containers).map((c) => c.name).join("\n") + (Object.keys(containers).length ? "\n" : ""));
    for (const c of Object.values(containers)) {
      writeFileSync(join(fx, "id", encodeURIComponent(c.name)), c.id ?? "");
      writeFileSync(join(fx, "started", encodeURIComponent(c.name)), c.started ?? "");
    }
    for (const [rel, files] of Object.entries(cgroups)) {
      mkdirSync(join(cg, rel), { recursive: true });
      for (const [f, content] of Object.entries(files)) writeFileSync(join(cg, rel, f), content);
    }
    if (controllers) writeFileSync(join(cg, "cgroup.controllers"), "cpuset cpu io memory pids\n");
    if (psi !== null) writeFileSync(join(dir, "psi"), psi);
    if (vmstat !== null) writeFileSync(join(dir, "vmstat"), vmstat);
    const sh = (n, body) => writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    sh("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
    sh("docker", `echo "$*" >> "${dir}/docker.log"
enc() { printf %s "$1" | "${process.execPath}" -e "process.stdin.on('data',d=>process.stdout.write(encodeURIComponent(d.toString())))"; }
if [ "$1" = ps ] && [ "$2" = -a ] && [ "$3" = --format ] && [ "$4" = '{{.Names}}' ]; then cat "${fx}/names"
elif [ "$1" = inspect ] && [ "$2" = -f ] && [ "$3" = '{{.Id}}' ]; then cat "${fx}/id/$(enc "$4")"
elif [ "$1" = inspect ] && [ "$2" = -f ] && [ "$3" = '{{.State.StartedAt}}' ]; then cat "${fx}/started/$(enc "$4")"
elif [ "$1" = system ] && [ "$2" = df ] && [ "$3" = --format ] && [ "$4" = '{{.Type}}|{{.TotalCount}}|{{.Size}}' ]; then cat "${fx}/sdf"; exit $(cat "${fx}/sdf.rc")
elif [ "$1" = info ] && [ "$2" = --format ] && [ "$3" = '{{.DockerRootDir}}' ]; then cat "${fx}/info"
elif [ "$1" = info ] && [ "$2" = --format ] && [ "$3" = '{{.Driver}}|{{json .DriverStatus}}' ]; then cat "${fx}/driver"; exit $(cat "${fx}/driver.rc")
elif [ "$1" = images ] && [ "$2" = -f ] && [ "$3" = dangling=true ] && [ "$4" = -q ]; then cat "${fx}/dangling"; exit $(cat "${fx}/dangling.rc")
else exit 1; fi`);
    const dk = { ...DISK_DEFAULT, ...disk };
    writeFileSync(join(fx, "sdf"), dk.sdf); writeFileSync(join(fx, "sdf.rc"), String(dk.sdfRc));
    writeFileSync(join(fx, "info"), dk.info);
    writeFileSync(join(fx, "driver"), dk.driverInfo); writeFileSync(join(fx, "driver.rc"), String(dk.driverRc));
    writeFileSync(join(fx, "dangling"), dk.dangling); writeFileSync(join(fx, "dangling.rc"), String(dk.danglingRc));
    // stat -c %d PATH and df -Pm PATH: "/" is the root fs, any other path is the docker root
    // The shim is strict on purpose: "/" answers to plain "stat -c %d /"; the docker root answers ONLY to
    // "stat -L -c %d <path>". A trailing "/." (needs search permission inside the directory, which the live SSH user
    // lacks) or a missing -L makes stat fail, exactly the way the first live run ended in unavailable.
    sh("stat", `p=""; k=""
if [ "$1" = -c ] && [ "$2" = %d ]; then p="$3"; k=plain
elif [ "$1" = -L ] && [ "$2" = -c ] && [ "$3" = %d ]; then p="$4"; k=follow
else exit 1; fi
case "$p" in
  /) if [ "$k" != plain ]; then exit 1; fi; v="${dk.rootDev ?? ""}" ;;
  */.) exit 1 ;;
  *) if [ "$k" != follow ]; then exit 1; fi; v="${dk.dockerDev ?? ""}" ;;
esac
if [ -z "$v" ]; then exit 1; fi; echo "$v"`);
    sh("df", `if [ "$1" = -Pm ]; then v="${dk.freeDocker ?? ""}"; if [ "$2" = / ]; then v="${dk.freeRoot ?? ""}"; fi; if [ -z "$v" ]; then exit 1; fi; echo "Filesystem 1M-blocks Used Available Capacity Mounted on"; echo "/dev/x 99999 1 $v 5% /mnt"; else exit 1; fi`);
    sh("free", `printf '%s' '${free.replaceAll("'", "")}'`);
    sh("date", `if [ "$1" = -d ]; then "${process.execPath}" -e "const t=Date.parse(process.argv[1]); if(Number.isNaN(t)) process.exit(1); console.log(Math.floor(t/1000))" "$2"; else exec /bin/date "$@"; fi`);
    const script = memBlock().replaceAll("/sys/fs/cgroup", cg).replaceAll("/proc/pressure/memory", join(dir, "psi")).replaceAll("/proc/vmstat", join(dir, "vmstat"));
    const r = spawnSync("bash", ["-c", script], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return { out: r.stdout, dir, log: existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "", touched: existsSync(join(dir, "x")) || existsSync(join(dir, "pwned")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const healthyFixture = (startedMs = Date.now() - 5 * 3600 * 1000 - 120000) => {
  const containers = {}, cgroups = {};
  const names = { postgres: "aicos-postgres-1", api: "aicos-api-1", redis: "aicos-redis-1", ui: "aicos-ui-1", backup: "aicos-postgres-backup-1" };
  ROLES.forEach((role, i) => {
    const id = hexId("0123456789abcdef"[i + 1]);
    containers[role] = { name: names[role], id, started: new Date(startedMs).toISOString().replace("Z", "123456Z") };
    cgroups[`system.slice/docker-${id}.scope`] = {
      "memory.current": String((100 + i) * MIB), "memory.peak": String((800 + i) * MIB), "memory.max": role === "ui" ? "max" : String(1024 * MIB),
      "memory.events": `low 0\nhigh 0\nmax 3\noom ${i}\noom_kill ${i}\n`, "memory.swap.current": String((5 + i) * MIB),
    };
  });
  return { containers, cgroups };
};
const MEM_LINE = /^(cgroup_mode=(v2|other)|root_and_docker_root_same_fs=(true|false|unavailable)|docker_storage_driver=(overlay2|overlayfs|containerd-snapshotter|other|unavailable)|[a-z_0-9]+=([0-9]+|[0-9]+\.[0-9]+|unavailable))$/;

test("mem-peaks remote script: healthy host prints per-role numbers under fixed role labels and nothing else", () => {
  const { containers, cgroups } = healthyFixture();
  const r = runMem({ containers, cgroups, psi: "some avg10=0.10 avg60=1.25 avg300=0.50 total=99\nfull avg10=0.00 avg60=0.05 avg300=0.00 total=1\n", vmstat: "nr_free_pages 1\noom_kill 7\npgfault 3\n" });
  assert.match(r.out, /^cgroup_mode=v2$/m);
  ROLES.forEach((role, i) => {
    assert.match(r.out, new RegExp(`^${role}_mem_current_mib=${100 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_mem_peak_mib=${800 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_mem_limit_mib=${role === "ui" ? 0 : 1024}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_oom_kill_count=${i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_swap_current_mib=${5 + i}$`, "m"));
    assert.match(r.out, new RegExp(`^${role}_started_hours_ago=[45]$`, "m"));
  });
  assert.match(r.out, /^host_mem_available_mib=790$/m);
  assert.match(r.out, /^host_swap_used_mib=300$/m);
  assert.match(r.out, /^host_psi_mem_some_avg60=1\.25$/m);
  assert.match(r.out, /^host_psi_mem_full_avg60=0\.05$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=7$/m);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out.split("\n").map((l) => l.split("=")[1]).join("\n"), /aicos|docker|scope|cg\/|0{20}|1{20}/);
  // "postgres" must not capture the backup container and vice versa; only the fixed commands ran
  for (const l of r.log.split("\n").filter(Boolean)) assert.match(l, /^(system df --format \{\{\.Type\}\}\|\{\{\.TotalCount\}\}\|\{\{\.Size\}\}|info --format \{\{\.DockerRootDir\}\}|info --format \{\{\.Driver\}\}\|\{\{json \.DriverStatus\}\}|images -f dangling=true -q|ps -a --format \{\{\.Names\}\}|inspect -f \{\{\.(Id|State\.StartedAt)\}\} aicos-[a-z-]+-1)$/, l);
});

test("mem-peaks remote script: old kernel (no memory.peak), missing files, ambiguous or absent containers are not guessed", () => {
  const { containers, cgroups } = healthyFixture();
  for (const k of Object.keys(cgroups)) delete cgroups[k]["memory.peak"];
  delete cgroups[`system.slice/docker-${containers.api.id}.scope`]["memory.events"];
  containers.redis = { name: "aicos-redis-1\nother-redis-2", id: hexId("a") }; // two matches => ambiguous
  delete containers.ui; // absent
  const r = runMem({ containers, cgroups, controllers: false });
  assert.match(r.out, /^cgroup_mode=other$/m);
  assert.doesNotMatch(r.out, /_mem_peak_mib=\d/);
  assert.match(r.out, /^postgres_mem_current_mib=100$/m);
  assert.match(r.out, /^api_oom_kill_count=unavailable$/m);
  assert.doesNotMatch(r.out, /^redis_|^ui_/m); // nothing printed; the runner filter reports unavailable
  assert.match(r.out, /^host_psi_mem_some_avg60=unavailable$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=unavailable$/m);
});

test("mem-peaks remote script: hostile container names, ids, cgroup files and start times never leak or execute", () => {
  // matching container names but hostile ids (short, traversal, non-hex, upper-case, empty) and start times
  const evilId = [hexId("a").slice(1), "../../../etc", hexId("g"), hexId("A"), ""];
  const containers = {};
  ROLES.forEach((role, i) => { containers[role] = { name: `aicos-${role}-1`, id: evilId[i], started: "2026-12-01T10:00:00Z; touch pwned" }; });
  // plus container names that look like commands: they match no role and must be ignored
  ["$(touch x)", "aicos-api-1; touch pwned", "`touch x`", "aicos-ui-1 evil"].forEach((n, i) => { containers[`x${i}`] = { name: n, id: hexId("c"), started: "" }; });
  const junkCg = { "memory.current": "12abc", "memory.peak": "-5", "memory.max": "9".repeat(40), "memory.events": "oom_kill $(touch x)\n", "memory.swap.current": "max" };
  const cgroups = { [`system.slice/docker-${hexId("b")}.scope`]: junkCg, [`docker/${hexId("0")}`]: junkCg };
  const r = runMem({ containers, cgroups, psi: "some avg60=abc;touch x\nfull avg60=1.2.3\n", vmstat: "oom_kill 99999999999999999999\n" });
  assert.equal(r.touched, false);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out, /touch|pwned|evil|etc|\$\(|`/);
  assert.match(r.out, /^host_psi_mem_some_avg60=unavailable$/m);
  assert.match(r.out, /^host_psi_mem_full_avg60=unavailable$/m);
  assert.match(r.out, /^host_oom_kill_since_boot=unavailable$/m);
  // junk numbers in a real cgroup are unavailable, never a partial number
  const good = healthyFixture();
  good.cgroups[`system.slice/docker-${good.containers.postgres.id}.scope`] = junkCg;
  good.containers.postgres.started = "not a time";
  const g = runMem({ containers: good.containers, cgroups: good.cgroups });
  for (const f of ["postgres_mem_current_mib", "postgres_mem_peak_mib", "postgres_mem_limit_mib", "postgres_oom_kill_count", "postgres_swap_current_mib", "postgres_started_hours_ago"]) assert.match(g.out, new RegExp(`^${f}=unavailable$`, "m"), f);
});

test("mem-peaks remote script: leading zeros are decimal and a multi-line start time is refused", () => {
  const f = healthyFixture();
  const id = f.containers.postgres.id;
  f.cgroups[`system.slice/docker-${id}.scope`]["memory.current"] = "00000008" + "0".repeat(0) + String(9 * MIB).slice(1); // would be octal-invalid (08...) without 10#
  f.cgroups[`system.slice/docker-${id}.scope`]["memory.peak"] = "0" + String(300 * MIB);
  f.containers.postgres.started = `${new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 19)}Z\nsecond line`;
  const r = runMem(f);
  assert.match(r.out, /^postgres_mem_peak_mib=300$/m);
  assert.match(r.out, /^postgres_mem_current_mib=\d+$/m);
  assert.match(r.out, /^postgres_started_hours_ago=unavailable$/m);
});

// ---- BRA-208: image and disk numbers (read-only; no names, tags, digests, paths) ----
test("mem-peaks disk fields: healthy host prints image count and sizes, same-fs flag and free space as plain numbers", () => {
  const { containers, cgroups } = healthyFixture();
  const r = runMem({ containers, cgroups });
  assert.match(r.out, /^images_count=12$/m);
  assert.match(r.out, /^images_total_mb=3456$/m);
  assert.match(r.out, /^build_cache_mb=0$/m);
  assert.match(r.out, /^dangling_images_count=2$/m);
  assert.match(r.out, /^root_and_docker_root_same_fs=true$/m);
  assert.match(r.out, /^free_root_mb=5000$/m);
  assert.match(r.out, /^free_docker_root_mb=5000$/m);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.doesNotMatch(r.out.split("\n").map((l) => l.split("=")[1]).join("\n"), /sha256|var\/lib|docker/);
  // a separate docker data disk
  const sep = runMem({ containers, cgroups, disk: { dockerDev: "64800", freeDocker: 1200 } });
  assert.match(sep.out, /^root_and_docker_root_same_fs=false$/m);
  assert.match(sep.out, /^free_docker_root_mb=1200$/m);
  // docker sizes: kB / MB / GB / TB and plain B, decimal, truncated
  const units = (s) => Number(runMem({ containers, cgroups, disk: { sdf: s } }).out.match(/^images_total_mb=(\w+)$/m)[1]);
  assert.equal(units("Images|1|512kB\nBuild Cache|0|0B\n"), 0);
  assert.equal(units("Images|1|250MB\nBuild Cache|0|0B\n"), 250);
  assert.equal(units("Images|1|1.5GB\nBuild Cache|0|0B\n"), 1500);
  assert.equal(units("Images|1|2TB\nBuild Cache|0|0B\n"), 2000000);
  assert.match(runMem({ containers, cgroups, disk: { sdf: "Images|1|1GB\nBuild Cache|3|7.25GB\n" } }).out, /^build_cache_mb=7250$/m);
});

test("mem-peaks disk fields: failures and hostile docker output give unavailable, never a guess or a leak", () => {
  const { containers, cgroups } = healthyFixture();
  // docker system df fails / prints nothing
  const none = runMem({ containers, cgroups, disk: { sdf: "", sdfRc: 1 } }).out;
  for (const f of ["images_count", "images_total_mb", "build_cache_mb"]) assert.match(none, new RegExp(`^${f}=unavailable$`, "m"), f);
  // hostile lines: image names, digests, shell text, huge or malformed numbers, a second Images row
  const hostile = runMem({ containers, cgroups, disk: { sdf: "Images|12abc|3GB; touch pwned\nImages|9|1GB\nBuild Cache|x|$(touch x)\nregistry.example.com/secret/app:tag@sha256:deadbeef|1|1MB\n" } });
  assert.equal(hostile.touched, false);
  assert.match(hostile.out, /^images_count=unavailable$/m);
  assert.match(hostile.out, /^images_total_mb=unavailable$/m);
  assert.match(hostile.out, /^build_cache_mb=unavailable$/m);
  assert.doesNotMatch(hostile.out, /example|secret|deadbeef|touch|pwned/);
  assert.match(runMem({ containers, cgroups, disk: { sdf: `Images|${"9".repeat(30)}|1MB\nBuild Cache|0|1e9MB\n` } }).out, /^images_count=unavailable$/m);
  // an absurdly long size is refused (reviewer note), and the docker root is stat-ed with -L (follows a symlink, no trailing "/.")
  assert.match(runMem({ containers, cgroups, disk: { sdf: `Images|3|${"9".repeat(25)}MB\nBuild Cache|0|0B\n` } }).out, /^images_total_mb=unavailable$/m);
  // same_fs: the docker root is stat-ed with -L and WITHOUT a trailing "/." (that needs search permission inside the
  // docker root; the live SSH user has none, which made the first live run print unavailable)
  assert.match(workflow, /d_dev="\$\(stat -L -c %d "\$droot" 2>\/dev\/null\)"/);
  assert.doesNotMatch(workflow, /stat [^\n]*"\$droot\/\."/);
  // dangling: docker failure is unavailable, not 0
  assert.match(runMem({ containers, cgroups, disk: { dangling: "", danglingRc: 1 } }).out, /^dangling_images_count=unavailable$/m);
  assert.match(runMem({ containers, cgroups, disk: { dangling: "", danglingRc: 0 } }).out, /^dangling_images_count=0$/m);
  // docker root path: unreadable or hostile => the same-fs and free numbers are unavailable, and the path never prints
  for (const info of ["", "relative/path\n", "/var/lib/docker; touch pwned\n", "/var/lib/docker\n/etc\n", `/${"a".repeat(300)}\n`, "/var/lib/$(touch x)\n"]) {
    const o = runMem({ containers, cgroups, disk: { info } });
    assert.equal(o.touched, false, JSON.stringify(info));
    assert.match(o.out, /^root_and_docker_root_same_fs=unavailable$/m, JSON.stringify(info));
    assert.match(o.out, /^free_docker_root_mb=unavailable$/m, JSON.stringify(info));
    assert.match(o.out, /^free_root_mb=5000$/m);
    assert.doesNotMatch(o.out, /var|lib|etc|touch|relative/);
  }
  // stat / df unavailable
  const nostat = runMem({ containers, cgroups, disk: { rootDev: "", dockerDev: "" } }).out;
  assert.match(nostat, /^root_and_docker_root_same_fs=unavailable$/m);
  const nodf = runMem({ containers, cgroups, disk: { freeRoot: "", freeDocker: "" } }).out;
  assert.match(nodf, /^free_root_mb=unavailable$/m);
  assert.match(nodf, /^free_docker_root_mb=unavailable$/m);
  // junk device ids are not compared
  assert.match(runMem({ containers, cgroups, disk: { rootDev: "12abc", dockerDev: "12abc" } }).out, /^root_and_docker_root_same_fs=unavailable$/m);
});

// ---- BRA-249: docker storage driver as one fixed word ----
test("mem-peaks storage driver: one fixed word (overlay2, overlayfs, containerd-snapshotter, other, unavailable); the raw docker text never prints", () => {
  const { containers, cgroups } = healthyFixture();
  const run = (driverInfo, driverRc = 0) => runMem({ containers, cgroups, disk: { driverInfo, driverRc } });
  const drv = (driverInfo, driverRc = 0) => run(driverInfo, driverRc).out.match(/^docker_storage_driver=(.*)$/m)[1];
  const SNAP = '[["driver-type","io.containerd.snapshotter.v1"]]';
  assert.equal(drv('overlay2|[["Backing Filesystem","extfs"],["Supports d_type","true"]]\n'), "overlay2");
  assert.equal(drv("overlayfs|null\n"), "overlayfs");
  // the containerd image store names its snapshotter in the driver status: the marker wins over the driver name
  assert.equal(drv(`overlayfs|${SNAP}\n`), "containerd-snapshotter");
  assert.equal(drv(`overlay2|${SNAP}\n`), "containerd-snapshotter");
  assert.equal(drv(`stargz|${SNAP}\n`), "containerd-snapshotter");
  // any other driver name, case or spelling is "other", never echoed
  for (const d of ["btrfs", "zfs", "fuse-overlayfs", "vfs", "OVERLAY2", "Overlay2", "overlay2 ", " overlay2", "overlay"]) assert.equal(drv(`${d}|[]\n`), "other", d);
  // unreadable: failure, empty output, no separator
  assert.equal(drv("", 1), "unavailable");
  assert.equal(drv("overlay2|[]\n", 1), "unavailable");
  assert.equal(drv("", 0), "unavailable");
  assert.equal(drv("overlay2\n"), "unavailable");
  // hostile text: nothing runs, nothing but the fixed word is printed
  for (const info of ["overlay2; touch pwned|[]\n", "$(touch x)|[]\n", "`touch x`|[]\n", "overlay2\nbtrfs|[]\n", "registry.example.com/secret/app:tag@sha256:deadbeef|[]\n"]) {
    const o = run(info);
    assert.equal(o.touched, false, JSON.stringify(info));
    assert.match(o.out, /^docker_storage_driver=(other|overlay2|unavailable)$/m, JSON.stringify(info));
    assert.doesNotMatch(o.out, /touch|pwned|secret|deadbeef|example|btrfs|snapshotter\.v1/, JSON.stringify(info));
  }
  // the one new docker call is read-only and has the fixed shape
  assert.match(run('overlay2|[]\n').log, /^info --format \{\{\.Driver\}\}\|\{\{json \.DriverStatus\}\}$/m);
  // the storage driver does not disturb the other lines
  const all = run('overlay2|[]\n').out;
  for (const l of all.split("\n").filter(Boolean)) assert.match(l, MEM_LINE, l);
  assert.match(all, /^free_docker_root_mb=5000$/m);
});

test("mem-peaks filter: docker_storage_driver is the last label and only the five fixed words pass", () => {
  assert.equal(MEM_LABELS.at(-1), "docker_storage_driver");
  const word = (raw) => runMemFilter(raw).match(/^docker_storage_driver=(.*)$/m)[1];
  for (const w of ["overlay2", "overlayfs", "containerd-snapshotter", "other", "unavailable"]) assert.equal(word(`docker_storage_driver=${w}\n`), w);
  for (const bad of ["Overlay2", "overlay2; ls", "overlay2 ", "btrfs", "", "containerd", "containerd-snapshotter\r", "/var/lib/docker"]) assert.equal(word(`docker_storage_driver=${bad}\n`), "unavailable", JSON.stringify(bad));
  assert.equal(word(""), "unavailable");
  assert.equal(word("docker_storage_driver=other\ndocker_storage_driver=overlay2\n"), "other"); // first well-formed line wins
});

// The runner-side filter, exactly as shipped, against hostile raw output.
function runMemFilter(raw) {
  const m = workflow.match(/( {12}labels="cgroup_mode"[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "mem-peaks runner filter present");
  const dir = mkdtempSync(join(tmpdir(), "mem-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${m[1]}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const MEM_LABELS = ["cgroup_mode", ...ROLES.flatMap((r) => ["mem_current_mib", "mem_peak_mib", "mem_limit_mib", "oom_kill_count", "swap_current_mib", "started_hours_ago"].map((s) => `${r}_${s}`)), "host_mem_available_mib", "host_swap_used_mib", "host_psi_mem_some_avg60", "host_psi_mem_full_avg60", "host_oom_kill_since_boot", "images_count", "images_total_mb", "dangling_images_count", "build_cache_mb", "root_and_docker_root_same_fs", "free_root_mb", "free_docker_root_mb", "docker_storage_driver"];

test("mem-peaks filter: always the fixed labels in order; unknown or malformed lines become unavailable", () => {
  const { containers, cgroups } = healthyFixture();
  const raw = runMem({ containers, cgroups, psi: "some avg60=0.50\nfull avg60=0.00\n", vmstat: "oom_kill 0\n" }).out;
  const out = runMemFilter(raw + "evil_label=1\naicos-api-1=5\napi_mem_peak_mib=12 MiB\npostgres_oom_kill_count=3; ls\nhost_psi_mem_some_avg60=high\ncgroup_mode=v1\nui_mem_limit_mib=/sys/fs/cgroup/x\n");
  const lines = out.split("\n").filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split("=")[0]), MEM_LABELS);
  for (const l of lines) assert.match(l, MEM_LINE, l);
  assert.match(out, /^api_mem_peak_mib=801$/m); // first well-formed line wins over a later malformed one
  assert.match(out, /^postgres_oom_kill_count=0$/m);
  assert.match(out, /^host_psi_mem_some_avg60=0\.50$/m);
  assert.match(out, /^cgroup_mode=v2$/m);
  assert.match(out, /^ui_mem_limit_mib=0$/m);
  assert.doesNotMatch(out, /evil|aicos|12 MiB|; ls|sys\/fs/);
  // all-missing raw output still yields every label, all unavailable
  const empty = runMemFilter("").split("\n").filter(Boolean);
  assert.deepEqual(empty.map((l) => l.split("=")[0]), MEM_LABELS);
  assert.ok(empty.every((l) => l.endsWith("=unavailable")));
  // injected value shapes are refused
  const inj = runMemFilter("cgroup_mode=v2\nredis_mem_current_mib=5\nredis_mem_current_mib=6;id\nhost_mem_available_mib=\nhost_mem_available_mib=1e3\n");
  assert.match(inj, /^redis_mem_current_mib=5$/m);
  assert.match(inj, /^host_mem_available_mib=unavailable$/m);
});


// ---- BRA-244 census mode: fixed labels, every value one of five buckets (0 | 1-4 | 5-19 | 20-99 | 100+), converted on the server ----
const censusScript = () => workflow.match(/<<'REMOTE_CENSUS' > "\$raw_out"\n([\s\S]*?)\n\s+REMOTE_CENSUS\n/)[1].split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
const censusBlocks = () => [...censusScript().matchAll(/pgq <<'(SQLC\d+)'\n([\s\S]*?)\n\1\n/g)].map((m) => ({ tag: m[1], sql: m[2] }));
const censusFilterText = () => workflow.match(/( {12}labels="census_utc_date[\s\S]*?)\n {12}cat "\$probe_out"/)[1];
// BRA-314 (Orchestration md.38): the candidate buckets of the BRA-297a re-verification sweeper (all four categories + the grace upper bound + the closed upper bound), read without opening any flag
const REVERIFY_CENSUS_LABELS = ["reverify_candidates_expiring_soon", "reverify_candidates_lapsed_recent", "reverify_candidates_lapsed_old", "reverify_candidates_stale_unverified", "reverify_candidates_in_grace", "reverify_candidates_closed_real_env_60d"];
const REVERIFY_COLUMN_FREE_LABELS = REVERIFY_CENSUS_LABELS.filter((l) => l !== "reverify_candidates_closed_real_env_60d");
const CENSUS_LABELS = ["census_utc_date", "users_total", ...Array.from({ length: 12 }, (_, i) => `users_created_month_${i}`), "users_created_older_than_12_months", "users_email_example_invalid", "users_email_yulalab_com", "users_email_apple_private_relay", "users_email_other", "users_active_7d", "users_active_30d", "tenants_total", "tenants_with_run", "tenants_with_store_subscription", "users_in_tenants_with_store_subscription", "external_connections_total", "external_connections_http", "templates_published_total", "templates_published_unregistered_tool", "templates_published_connector_tool", "templates_unpublished_unregistered_tool", "agent_versions_total", "agent_versions_unregistered_tool", "agent_versions_connector_tool", "approvals_total", "approvals_created_last_30d", "approvals_approved", "approvals_pending_expired_total", "approvals_pending_expired_run_waiting", "approvals_pending_expired_run_other", "runs_waiting_approval_total", "mobile_subscriptions_total", "mobile_subscriptions_status_active", "mobile_subscriptions_status_in_grace_period", "mobile_subscriptions_status_expired", "mobile_subscriptions_status_revoked", "mobile_subscriptions_status_paused", "mobile_subscriptions_status_other", "mobile_subscriptions_auto_renew", "mobile_subscriptions_updated_30d", "mobile_subscriptions_verified_30d", "mobile_subscriptions_plan_tier_paid", "tenants_with_store_subscription_plan_paid", "mobile_subscriptions_active_past_expiry", "tenants_with_store_subscription_only_yulalab_users", "tenants_with_store_subscription_only_yulalab_or_relay_users", "tenants_paid_plan_without_entitlement_events", "tenants_with_stripe_customer_id", "tenants_with_stripe_subscription_id", "tenants_with_stripe_record", ...REVERIFY_CENSUS_LABELS];
const CENSUS_BUCKETS = ["0", "1-4", "5-19", "20-99", "100+"];
const CENSUS_MASK = "case when n = 0 then '0' when n < 5 then '1-4' when n < 20 then '5-19' when n < 100 then '20-99' else '100+' end";
function runCensusFilter(raw) {
  const dir = mkdtempSync(join(tmpdir(), "census-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\n${censusFilterText()}\ncat out.txt`], { cwd: dir, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("census is a dispatch option and a validated mode, has its own remote script, and its heredoc terminator sits at column 0", () => {
  assert.match(workflow, /- census\n/);
  assert.match(workflow, /"\$PROBE_MODE" == census( \|\| "\$PROBE_MODE" == [a-z-]+)* \]\]/);
  assert.match(workflow, /elif \[\[ "\$PROBE_MODE" == census \]\]; then/);
  assert.match(workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n"), /^REMOTE_CENSUS$/m);
  assert.ok(remoteScripts(workflow).some((s) => s.tag === "REMOTE_CENSUS"), "covered by the bash -n guard above");
  // The other modes keep their own labels: the census labels exist nowhere else.
  const others = workflow.split("\n").filter((l) => /^ +labels="/.test(l) && !l.includes('labels="census_utc_date'));
  assert.ok(others.length >= 2, "the other modes' label lists were found");
  for (const line of others) for (const l of CENSUS_LABELS) assert.ok(!line.split(/[ "=]/).includes(l), `${l} leaked into another mode's label list`);
});

test("census: twelve separate psql calls, each a READ ONLY transaction in a read-only UTC session with a statement limit", () => {
  const script = censusScript();
  const blocks = censusBlocks();
  assert.deepEqual(blocks.map((b) => b.tag), ["SQLC1", "SQLC2", "SQLC3", "SQLC4", "SQLC5", "SQLC6", "SQLC7", "SQLC8", "SQLC9", "SQLC10", "SQLC11", "SQLC12"]);
  const fn = script.match(/pgq\(\) \{ (.*) \}\n/)[1];
  assert.match(fn, /-e PGOPTIONS='-c TimeZone=UTC -c default_transaction_read_only=on -c statement_timeout=20000 -c idle_in_transaction_session_timeout=20000'/);
  assert.match(fn, /psql -X -q -At -v ON_ERROR_STOP=1 -U aicos -d aicos_prod 2>\/dev\/null/);
  assert.equal((script.match(/docker exec/g) || []).length, 1, "the one psql entry point");
  assert.equal((script.match(/\bpgq\b/g) || []).length, 1 + blocks.length);
  for (const b of blocks) {
    assert.ok(b.sql.startsWith("begin read only;\n") && b.sql.endsWith("\ncommit;"), b.tag);
    assert.doesNotMatch(b.sql, /\b(insert|update|delete|drop|create|alter|truncate|copy|grant|lock|vacuum|set|do|call|execute)\b/i, b.tag);
  }
  // Exactly one postgres container, else nothing is read.
  assert.match(script, /if \[ "\$pg_n" -eq 1 \]; then/);
  // The script must exit 0 even when its LAST group fails (else ssh fails and set -e hides the finished groups): a final `true`.
  assert.ok(script.trimEnd().endsWith("\nfi\ntrue"),"the census script ends with `fi` then `true`");
  // The activity groups read each big table once (no per-user probe of activity_log).
  assert.doesNotMatch(blocks[1].sql, /u\.id in \(select/);
});

test("census: every printed value goes through the same five-bucket conversion on the server; nothing but 'k || = || bucket of n' is ever selected for output", () => {
  const blocks = censusBlocks();
  const mask = `select k || '=' || ${CENSUS_MASK}\n`;
  for (const b of blocks) {
    assert.equal((b.sql.match(/\|\| '=' \|\|/g) || []).length, 1, `${b.tag}: one output expression`);
    assert.equal((b.sql.match(/case when n = 0 then '0'/g) || []).length, 1, `${b.tag}: one bucket conversion`);
    assert.equal((b.sql.match(/\bn::text/g) || []).length, 0, `${b.tag}: no exact count is ever cast to text`);
    assert.ok(b.sql.includes(mask), `${b.tag}: the mask is the output statement`);
    // no raw 'label=' literal bypasses the mask, no aggregate that could carry text out
    assert.doesNotMatch(b.sql, /'[a-z_0-9]+=' *\|\|/, b.tag);
    assert.doesNotMatch(b.sql, /string_agg|array_agg|json_agg|jsonb_agg|row_to_json|\bslug\b|\bname\b|\blimit\b|\bid::text\b.*\|\| '='/i, b.tag);
  }
  assert.equal(blocks.length, (censusScript().match(/\bpgq <</g) || []).length);
});

test("census: the labels the SQL prints are exactly the labels the filter loops over, in the order of the shipped list", () => {
  const sqlLabels = [];
  for (const b of censusBlocks()) {
    // literal labels (`'name' as k`, `union all select 'name'`, `('name', n)`), plus the two generated families
    for (const m of b.sql.matchAll(/(?:select '([a-z_0-9]+)'(?: as k)?|\('([a-z_0-9]+)', [a-z_]+\))/g)) sqlLabels.push(m[1] ?? m[2]);
    if (b.sql.includes("'users_created_month_' || g.i") && b.sql.includes("generate_series(0, 11)")) {
      const at = sqlLabels.indexOf("users_total");
      sqlLabels.splice(at + 1, 0, ...Array.from({ length: 12 }, (_, i) => `users_created_month_${i}`));
    }
  }
  const filterLabels = censusFilterText().match(/labels="([^"]*)"/)[1].split(" ");
  assert.deepEqual(filterLabels, CENSUS_LABELS);
  assert.equal(new Set(filterLabels).size, filterLabels.length, "no duplicate label");
  // census_utc_date comes from `date -u`, everything else from SQL: same set, same order of groups
  // (`'tpl'` / `'ver'` are row-kind tags inside the tool-list CTE and `'users_created_month_' ||` / `'users_active_' ||` are prefixes of the generated families: not labels)
  const printedLabels = sqlLabels.filter((l) => !["tpl", "ver"].includes(l) && !l.endsWith("_"));
  assert.deepEqual(printedLabels.sort(), filterLabels.filter((l) => l !== "census_utc_date").sort());
  assert.match(censusScript(), /echo "census_utc_date=\$\(date -u \+%F\)"/);
  // labels hold no personal wording
  for (const l of filterLabels) assert.match(l, /^[a-z0-9_]+$/);
});

test("census filter: only the five bucket tokens (0, 1-4, 5-19, 20-99, 100+) or unavailable pass; every exact count (1..4, 5, 6, 19, 20, 99, 100, 1000), the old <5 text, padded, signed, decimal and trailing text never do", () => {
  const good = CENSUS_LABELS.filter((l) => l !== "census_utc_date");
  // one filter run per value: every label carries the same value in one raw file
  const all = (v) => Object.fromEntries(runCensusFilter(good.map((l) => `${l}=${v}\n`).join("")).split("\n").filter(Boolean).map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
  for (const v of [...CENSUS_BUCKETS, "unavailable"]) {
    const r = all(v);
    for (const l of good) assert.equal(r[l], v, `${l}=${v}`);
  }
  // NEGATIVE: a whole number never gets through (except 0, which IS the 0 bucket), nor the old masked text
  for (const v of ["1", "2", "3", "4", "5", "6", "9", "10", "12", "19", "20", "21", "50", "99", "100", "101", "1000", "123456", "<5", "00", "01", "04", "05", "007", "-1", "-5", "5.0", "4.9", "1-5", "1-3", "5-20", "5-9", "20-100", "19-99", "0-4", "100", "100+1", "1000+", "99+", "+100", "100 +", "<4", "<6", "<05", "< 5", "<5 ", "5 ", " 5", "0 ", " 0", "<5;ls", "5;id", "5-19;ls", "100+;id", "12 trailing", "yes", "no", "", "a@b.c", "some_tool_name", "http://x", "<", "Unavailable", "unavailable2"]) {
    const r = all(v);
    for (const l of good) assert.equal(r[l], "unavailable", `${l}=${JSON.stringify(v)}`);
  }
  // the date label takes only a plain date
  assert.match(runCensusFilter("census_utc_date=2026-12-02\n"), /^census_utc_date=2026-12-02$/m);
  for (const v of ["2026-12-02T10:00", "26-12-02", "2026-1-2", "5", "<5", "2026-12-02 x", "today"]) assert.match(runCensusFilter(`census_utc_date=${v}\n`), /^census_utc_date=unavailable$/m, v);
});

test("census filter: always every label once, in order; unknown labels, other modes' labels and the first-match rule hold", () => {
  const raw = [
    "evil_label=7", "aicos-postgres-1=9", "users_total=44", "users_total=20-99", "users_total=100+", "users_email_other=1-4", "users_active_7d=4",
    "db_size_mb=900", "tenants_nonempty=yes", "templates_published_total=6;ls", "users_created_month_12=8", "census_utc_date=2026-12-02", "",
  ].join("\n");
  const out = runCensusFilter(raw);
  const lines = out.split("\n").filter(Boolean);
  assert.deepEqual(lines.map((l) => l.split("=")[0]), CENSUS_LABELS);
  assert.match(out, /^users_total=20-99$/m); // 44 is no bucket, so it is skipped; the first well-formed line wins
  assert.match(out, /^users_email_other=1-4$/m);
  assert.match(out, /^users_active_7d=unavailable$/m); // a bare 4 is never passed
  assert.match(out, /^templates_published_total=unavailable$/m);
  assert.doesNotMatch(out, /evil|aicos|db_size|nonempty|month_12|;/);
  const empty = runCensusFilter("").split("\n").filter(Boolean);
  assert.deepEqual(empty.map((l) => l.split("=")[0]), CENSUS_LABELS);
  assert.ok(empty.every((l) => l.endsWith("=unavailable")));
});

test("census BRA-314: the re-verification buckets mirror ALL FOUR sweeper categories (+ grace upper bound), are Apple-only and count rows only", () => {
  const blocks = censusBlocks();
  const block = blocks.find((x) => REVERIFY_COLUMN_FREE_LABELS.every((l) => x.sql.includes(`'${l}'`)));
  assert.ok(block, "the column-free labels sit in one read-only group");
  assert.equal(block.tag, "SQLC11");
  assert.doesNotMatch(block.sql, /store_environment/, "SQLC11 needs no store_environment column");
  const closedBlock = blocks.find((x) => x.sql.includes("'reverify_candidates_closed_real_env_60d'"));
  assert.equal(closedBlock.tag, "SQLC12", "closed_real_env_60d is alone: a missing store_environment column blanks only this label");
  assert.equal([...closedBlock.sql.matchAll(/'reverify_candidates_[a-z_0-9]+'/g)].length, 1);
  assert.equal([...block.sql.matchAll(/'reverify_candidates_[a-z_0-9]+'/g)].length, REVERIFY_COLUMN_FREE_LABELS.length);
  // each label's own statement (a label line plus its where clause lines up to the next union / end of the group)
  const stmtOf = (b) => { const parts = b.sql.split(/\n\s*union all /); return (label) => parts.find((x) => x.includes(`'${label}'`)); };
  const stmt = stmtOf(block);
  const NOW = "\\(now\\(\\) at time zone 'utc'\\)";
  const OPEN = /status in \('active', 'in_grace_period'\)/; // the sweeper's OPEN states
  const old = stmt("reverify_candidates_lapsed_old"); // a_lapsed_old
  assert.match(old, /provider = 'apple'/);
  assert.match(old, OPEN);
  assert.match(old, new RegExp(`expires_at < ${NOW} - interval '24 hours'`));
  assert.doesNotMatch(old, /expires_at >=/);
  const stale = stmt("reverify_candidates_stale_unverified"); // c_stale: active, ends after now + 2 h, last verified before now - 7 days
  assert.match(stale, /provider = 'apple'/);
  assert.match(stale, /status = 'active'/);
  assert.doesNotMatch(stale, /in_grace_period/);
  assert.match(stale, new RegExp(`expires_at > ${NOW} \\+ interval '2 hours'`));
  assert.match(stale, new RegExp(`last_verified_at < ${NOW} - interval '7 days'`));
  // the sweeper constants those windows stand for
  const sweeper = readFileSync(new URL("../packages/api/src/modules/billing/iap/reverify-sweeper.ts", import.meta.url), "utf8");
  assert.match(sweeper, /REVERIFY_LEAD_MS = 2 \* 3_600_000/);
  assert.match(sweeper, /REVERIFY_RECENT_LAPSE_MS = 24 \* 3_600_000/);
  assert.match(sweeper, /REVERIFY_STALE_MS = 7 \* 24 \* 3_600_000/);
  const soon = stmt("reverify_candidates_expiring_soon");
  assert.match(soon, /provider = 'apple'/);
  assert.match(soon, /status in \('active', 'in_grace_period'\)/); // the sweeper's OPEN states
  assert.match(soon, /expires_at >= \(now\(\) at time zone 'utc'\)/);
  assert.match(soon, /expires_at <= \(now\(\) at time zone 'utc'\) \+ interval '2 hours'/);
  const lapsed = stmt("reverify_candidates_lapsed_recent");
  assert.match(lapsed, /provider = 'apple'/);
  assert.match(lapsed, /status in \('active', 'in_grace_period'\)/); // the sweeper's OPEN states
  assert.match(lapsed, /expires_at < \(now\(\) at time zone 'utc'\)/);
  assert.match(lapsed, /expires_at >= \(now\(\) at time zone 'utc'\) - interval '24 hours'/);
  const grace = stmt("reverify_candidates_in_grace");
  assert.match(grace, /provider = 'apple'/);
  assert.match(grace, /status = 'in_grace_period'/);
  const closed = stmtOf(closedBlock)("reverify_candidates_closed_real_env_60d");
  assert.match(closed, /provider = 'apple'/);
  assert.match(closed, /status = 'expired'/);
  assert.match(closed, /coalesce\(store_environment, ''\) <> 'sandbox'/);
  assert.match(closed, /expires_at <= \(now\(\) at time zone 'utc'\)/);
  assert.match(closed, /expires_at >= \(now\(\) at time zone 'utc'\) - interval '60 days'/);
  // rows are only counted: no column of the table is selected for output
  for (const [b, labels] of [[block, REVERIFY_COLUMN_FREE_LABELS], [closedBlock, ["reverify_candidates_closed_real_env_60d"]]]) {
    const f = stmtOf(b);
    for (const l of labels) assert.match(f(l).slice(f(l).indexOf(`'${l}'`) - 7), /^(?:select )?'[a-z_0-9]+'(?: as k)?, count\(\*\)(?: as n)? from public\.mobile_subscriptions/, l);
  }
});

test("census BRA-314: no store_environment column (SQLC12 fails and prints nothing) blanks only closed_real_env_60d; the other buckets are still printed", () => {
  const raw = REVERIFY_COLUMN_FREE_LABELS.map((l, i) => `${l}=${CENSUS_BUCKETS[i % CENSUS_BUCKETS.length]}\n`).join(""); // no closed line
  const lines = Object.fromEntries(runCensusFilter(raw).split("\n").filter(Boolean).map((x) => [x.slice(0, x.indexOf("=")), x.slice(x.indexOf("=") + 1)]));
  REVERIFY_COLUMN_FREE_LABELS.forEach((l, i) => assert.equal(lines[l], CENSUS_BUCKETS[i % CENSUS_BUCKETS.length], l));
  assert.equal(lines["reverify_candidates_closed_real_env_60d"], "unavailable");
  // an exact count for a new label is refused like for every other label
  assert.match(runCensusFilter("reverify_candidates_lapsed_old=37\n"), /^reverify_candidates_lapsed_old=unavailable$/m);
  assert.match(runCensusFilter("reverify_candidates_stale_unverified=1234\n"), /^reverify_candidates_stale_unverified=unavailable$/m);
});

test("census: nothing of census is written to the job summary (the log only); every other mode still is", () => {
  const writes = workflow.match(/>> "\$GITHUB_STEP_SUMMARY"/g) || [];
  assert.equal(writes.length, 1, "one summary writer, shared by the modes");
  const at = workflow.indexOf('>> "$GITHUB_STEP_SUMMARY"');
  const guard = workflow.lastIndexOf('if [[ "$PROBE_MODE" != census ]]; then', at);
  assert.ok(guard > 0, "the census guard sits before the summary write");
  const block = workflow.slice(guard, at + '>> "$GITHUB_STEP_SUMMARY"'.length);
  assert.match(block, /^if \[\[ "\$PROBE_MODE" != census \]\]; then\n\s+\{\n\s+echo "### Read-only probe \(mode: \$PROBE_MODE\)"\n[\s\S]*cat "\$probe_out"[\s\S]*\} >> "\$GITHUB_STEP_SUMMARY"$/);
  assert.ok(workflow.slice(at, at + 80).includes("\n          fi"), "the guard is closed right after the summary write");
  // no artifact upload and no other sink for the census output in this workflow
  assert.doesNotMatch(workflow, /upload-artifact/);
  const census = workflow.match(/elif \[\[ "\$PROBE_MODE" == census \]\]; then[\s\S]*?elif \[\[ "\$PROBE_MODE" == mem-peaks \]\]/)[0];
  assert.doesNotMatch(census, /GITHUB_STEP_SUMMARY|GITHUB_OUTPUT|GITHUB_ENV|upload|\btee\b/);
});

test("census: the e-mail rule is the last @, lowercased, exact domains; the three classes are listed in the header exactly as coded", () => {
  const sql = censusBlocks()[0].sql;
  assert.match(sql, /lower\(coalesce\(substring\(email from '@\(\[\^@\]\*\)\$'\), ''\)\) as d/);
  assert.match(sql, /where d = 'example\.invalid'/);
  assert.match(sql, /where d = 'yulalab\.com'/);
  assert.match(sql, /where d = 'privaterelay\.appleid\.com'/);
  assert.match(sql, /where d not in \('example\.invalid', 'yulalab\.com', 'privaterelay\.appleid\.com'\)/);
  const header = workflow.split("\n").filter((l) => l.startsWith("#")).join("\n");
  for (const t of ["example.invalid", "yulalab.com", "privaterelay.appleid.com", "BRA-093", "mobile_subscriptions is per TENANT", "lower bound"]) assert.ok(header.includes(t), `header mentions ${t}`);
});

test("census #355: the SQL's registered-name list, name patterns and list limit equal the code (registry.ts, tool-policy-config.ts)", () => {
  const sql = censusBlocks().find((b) => b.tag === "SQLC5").sql;
  const registry = readFileSync(join(ROOT, "packages/api/src/modules/agent/registry.ts"), "utf8");
  const config = readFileSync(join(ROOT, "packages/api/src/modules/agent/tool-policy-config.ts"), "utf8");
  const heads = [...registry.matchAll(/^ {2}name: "([a-z0-9_]+)",$/gm)].map((m) => m[1]);
  assert.ok(heads.length >= 30, `registry tools found: ${heads.length}`);
  const lazy = config.match(/LAZY_REGISTERED_OPEN_TOOLS: readonly string\[\] = \[([^\]]*)\]/)[1].match(/"[a-z0-9_]+"/g).map((s) => s.slice(1, -1));
  assert.ok(lazy.includes("delegate"));
  const listed = sql.match(/with reg as \(select array\[([^\]]*)\]::text\[\] as n\)/)[1].match(/'[a-z0-9_]+'/g).map((s) => s.slice(1, -1));
  assert.deepEqual([...listed].sort(), [...new Set([...heads, ...lazy])].sort());
  assert.equal(new Set(listed).size, listed.length, "no duplicates");
  assert.equal((registry.match(/registerZodTool\(\{|registerTool\(\{/g) || []).length >= heads.length, true);
  const toolRe = config.match(/export const TOOL_NAME_PATTERN = \/(.+)\/;/)[1];
  const connRe = config.match(/export const CONNECTOR_TOOL_NAME_PATTERN = \/(.+)\/;/)[1];
  const max = Number(config.match(/export const MAX_TOOLS_PER_AGENT = (\d+);/)[1]);
  assert.equal(toolRe, "^[a-z0-9_]{1,64}$");
  assert.equal(connRe, "^mcp_(?:p_[a-z0-9]{25}_[a-z0-9-]{3,62}_[A-Za-z0-9_.-]{1,80}|[A-Za-z0-9_.-]{1,143})$");
  assert.ok(sql.includes(`'${toolRe}'`), "SQL uses TOOL_NAME_PATTERN");
  assert.ok(sql.includes(`'${connRe}'`), "SQL uses CONNECTOR_TOOL_NAME_PATTERN");
  assert.ok(sql.includes(`jsonb_array_length(x) > ${max}`), "SQL uses MAX_TOOLS_PER_AGENT");
  // Where the lists live: template install validates snapshot.agents[].tools, rollback restores snapshot.tools.
  const svc = readFileSync(join(ROOT, "packages/api/src/modules/templates/templates.service.ts"), "utf8");
  // Since EK3-06 a signed bundle adds the installer's own connector tools; the same check still sees the whole list.
  assert.match(svc, /for \(const a of snapshot\.agents\) \{\n\s+const bound = opts\.bundle && [^\n]+ : \[\];\n\s+checkedTools\.push\(await guardAgentTools\(\{\n\s+tenantId, role: toolActor\.role, requested: bound\.length \? \[\.\.\.\(a\.tools as unknown\[\] \?\? \[\]\), \.\.\.bound\] : a\.tools \?\? \[\], previous: \[\]/);
  assert.ok(sql.includes("t.snapshot -> 'agents'") && sql.includes("a -> 'tools'") && sql.includes("v.snapshot -> 'tools'"));
  // The catalog definition of "published" (templates.service.ts list query).
  assert.match(svc, /visibility: "PUBLIC", isApproved: true/);
  assert.ok(sql.includes("t.visibility::text = 'PUBLIC' and t.is_approved"));
});

test("deploy and ops-readonly-probe workflows pin every action to a 40-hex commit SHA with a tag comment", () => {
  for (const name of ["deploy", "ops-readonly-probe"]) {
    const text = readFileSync(join(ROOT, `.github/workflows/${name}.yml`), "utf8");
    const uses = [...text.matchAll(/^\s*(?:-\s+)?uses:\s*(\S.*)$/gm)].map((m) => m[1].trim());
    assert.ok(uses.length > 0, `${name}.yml has uses: lines`);
    for (const ref of uses) {
      assert.match(ref, /^[\w.-]+\/[\w./-]+@[0-9a-f]{40} # \S+$/, `${name}.yml unpinned action: ${ref}`);
    }
  }
});

test("dependabot.yml: weekly single-group github-actions updates only, no automerge/labels/assignees (BRA-325)", () => {
  const text = readFileSync(join(ROOT, ".github/dependabot.yml"), "utf8");
  const ecosystems = [...text.matchAll(/package-ecosystem:\s*"?([\w-]+)"?/g)].map((m) => m[1]);
  assert.deepEqual(ecosystems, ["github-actions"]);
  assert.match(text, /^version:\s*2\b/m);
  assert.match(text, /^\s+directory:\s*"\/"/m);
  assert.match(text, /interval:\s*"weekly"/);
  assert.match(text, /day:\s*"monday"/);
  assert.match(text, /open-pull-requests-limit:\s*1\b/);
  assert.match(text, /^\s+groups:\s*\n\s+[\w-]+:\s*\n\s+patterns:\s*\n\s+- "\*"/m);
  assert.doesNotMatch(text, /^\s*(labels|assignees|reviewers|automerge)\b/m);
});

// ---- BRA-345 reverify-readout: read-only buckets from the API container log of the subscription sweeper ----
const rvRemote = () => {
  const m = workflow.match(/<<'REMOTE_REVERIFY' > "\$raw_out" \|\| true\n([\s\S]*?)\n\s+REMOTE_REVERIFY\n/);
  assert.ok(m, "reverify-readout remote script present");
  return m[1].split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
};
const rvFilterText = () => {
  const m = workflow.match(/( {12}rv_bad=0[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "reverify-readout runner filter present");
  return m[1];
};
// The runner-side filter exactly as shipped. Returns the output and the exit code the job would end with.
function rvFilter(raw, { mutate = (s) => s } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rv-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync("bash", ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\nprobe_rc=0\n${mutate(rvFilterText())}\ncat out.txt\nexit "$probe_rc"`], { cwd: dir, encoding: "utf8" });
    return { out: r.stdout, status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// The remote script against a fake docker (ps + logs only) and a fake sudo/timeout.
function rvRemoteRun({ names = ["braavolabs-api-1"], log = "", logsRc = 0, script = rvRemote() } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "rv-remote-"));
  try {
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(dir, "names"), names.join("\n") + (names.length ? "\n" : ""));
    writeFileSync(join(dir, "log"), log);
    const sh = (n, body) => writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    sh("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
    sh("timeout", 'if [ "$1" = -k ]; then shift 2; fi\nshift\nexec "$@"');
    sh("docker", `echo "$*" >> "${dir}/docker.log"
if [ "$1" = ps ] && [ "$2" = --format ] && [ "$3" = '{{.Names}}' ]; then cat "${dir}/names"
elif [ "$1" = logs ]; then cat "${dir}/log"; echo "stderr noise" >&2; exit ${logsRc}
else echo "unexpected docker call" >> "${dir}/bad.log"; exit 1; fi`);
    const r = spawnSync("bash", ["-c", script], { cwd: dir, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    return { out: r.stdout, stderr: r.stderr, status: r.status, calls: existsSync(join(dir, "docker.log")) ? readFileSync(join(dir, "docker.log"), "utf8") : "", bad: existsSync(join(dir, "bad.log")) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const rvFull = (opts) => {
  const remote = rvRemoteRun(opts);
  const f = rvFilter(remote.out);
  return { ...f, remote };
};
const FIELDS = ["a_lapsed_recent", "a_expiring", "a_lapsed_old", "c_stale", "d_recovery", "processed", "held", "recovery_held", "providerErrors", "notFound", "productMismatch", "errors"];
const minAgo = (m) => Date.now() - m * 60_000;
// A pino line exactly as the API writes it: level, time, pid, hostname, fields, msg last.
function tickLine({ minutes = 10, mode = "shadow", aborted = false, msg = "IAP reverify tick", fields = {}, prefixed = true, extra = "" } = {}) {
  const would = prefixed ? "would_" : "";
  const f = { a_lapsed_recent: "1-4", a_expiring: "0", a_lapsed_old: "5-19", c_stale: "20-99", d_recovery: "0", processed: "5-19", held: "0", recovery_held: "0", providerErrors: "0", notFound: "0", productMismatch: "0", errors: "0", ...fields };
  const body = [`"mode":"${mode}"`, `"aborted":${aborted}`, ...FIELDS.slice(0, 6).map((k) => `"${k}":"${f[k]}"`), `"${would}closed":"${f.closed ?? "1-4"}"`, `"${would}updated":"${f.updated ?? "0"}"`, `"held":"${f.held}"`, `"${would}recovered":"${f.recovered ?? "0"}"`, ...FIELDS.slice(7).map((k) => `"${k}":"${f[k]}"`)].join(",");
  return `{"level":30,"time":${Math.round(minAgo(minutes))},"pid":1,"hostname":"h",${extra}${body},"msg":"${msg}"}\n`;
}
const initLine = (dryRun, shadow, minutes = 600) => `{"level":30,"time":${Math.round(minAgo(minutes))},"pid":1,"hostname":"h","dryRun":${dryRun},"shadow":${shadow},"msg":"IAP reverify sweeper initialized"}\n`;
const RV_LAST = ["a_lapsed_recent", "a_expiring", "a_lapsed_old", "c_stale", "d_recovery", "processed", "would_closed", "would_updated", "held", "would_recovered", "recovery_held", "providerErrors", "notFound", "productMismatch", "errors"];

// BRA-355: the 26-hour totals, in the order the readout prints them (each fam field: shadow/count name first, then the write name)
const RV_SUM_ORDER = ["a_lapsed_recent", "a_expiring", "a_lapsed_old", "c_stale", "d_recovery", "processed", "would_closed", "closed", "would_updated", "updated", "held", "would_recovered", "recovered", "recovery_held", "providerErrors", "notFound", "productMismatch", "errors"];
// totals for the four default shadow rounds of test (a): lower bounds 1+1+1+1, 5*4, 20*4, 5+5+5+20, would_closed 1*4, all others 0
const RV_SUM_A = { a_lapsed_recent: "1-4", a_lapsed_old: "20-99", c_stale: "20-99", processed: "20-99", would_closed: "1-4" };
const RV_SUM_LINES_A = RV_SUM_ORDER.map((k) => `reverify_sum_min_${k}=${RV_SUM_A[k] ?? "0"}`);

test("reverify-readout is a dispatch option and a validated mode; the existing six modes stay in place", () => {
  const modes = probeModes(workflow);
  assert.deepEqual(modes, ["memory", "env-inventory", "rls-readout", "backup-health", "mem-peaks", "census", "reverify-readout", "predeploy-preflight", "deploy-look"]);
  assert.match(workflow, /"\$PROBE_MODE" == census \|\| "\$PROBE_MODE" == reverify-readout \|\| "\$PROBE_MODE" == predeploy-preflight \|\| "\$PROBE_MODE" == deploy-look \]\]/);
  assert.match(workflow, /elif \[\[ "\$PROBE_MODE" == reverify-readout \]\]; then/);
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_REVERIFY$/m);
});

test("reverify-readout header states the contract: names, buckets and what is never printed", () => {
  const header = workflow.split("\non:")[0];
  assert.match(header, /reverify-readout/);
  for (const t of ["reverify_ticks_26h", "reverify_ticks_mode_shadow", "reverify_ticks_mode_other", "reverify_ticks_aborted", "reverify_init_dry_run", "reverify_init_shadow", "reverify_last_mode", "reverify_last_aborted", "reverify_last_age", "reverify_last_write_keys", "reverify_readout_complete", "REJECTED", "0-90m", "13-30", "100+", "would_"]) assert.ok(header.includes(t), `header mentions ${t}`);
  assert.match(header, /never printed|ASLA|never (a|any) raw/i);
});

test("reverify-readout remote script is read-only: docker ps and docker logs only, no exec, no write, no temp file", () => {
  const code = rvRemote().split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  const dockerCalls = [...code.matchAll(/docker [^\n)]*/g)].map((x) => x[0].trim());
  assert.ok(dockerCalls.length >= 2);
  for (const c of dockerCalls) assert.match(c.split(" | ")[0].trim(), /^docker (ps --format '\{\{\.Names\}\}'|logs --since 26h --tail 200000 "\$names" 2>&1)( 2>\/dev\/null)?$/, c);
  assert.doesNotMatch(code, /docker (exec|stats|events|inspect|image\b|rm|stop|start|restart|kill|pull|prune|compose|cp|update|run)|\b(rm|mv|cp|tee|dd|touch|mkdir|mktemp|kill|reboot|ssh|curl|wget|nc|psql|redis-cli)\b|printenv|set -x/);
  assertNoWriteForms(code, "reverify-readout body");
  assert.doesNotMatch(code.replaceAll("2>/dev/null", "").replaceAll("2>&1", ""), />/);
  for (const m of code.matchAll(/sudo -n (\S+)/g)) assert.equal(m[1], "docker");
  assert.match(code, /timeout 60 sudo -n docker logs/);
});

test("(a) a log with shadow ticks gives the expected fixed lines and nothing else", () => {
  const log = [
    "plain startup line\n",
    initLine(true, true),
    tickLine({ minutes: 300 }),
    tickLine({ minutes: 200, mode: "count", msg: "IAP reverify count", prefixed: true }),
    tickLine({ minutes: 100, aborted: true }),
    tickLine({ minutes: 20, fields: { closed: "1-4", processed: "20-99" } }),
    '{"level":50,"time":1,"pid":1,"hostname":"h","msg":"IAP reverify: claim store failed"}\n',
  ].join("");
  const r = rvFull({ log });
  assert.equal(r.status, 0, r.stderr);
  const lines = r.out.split("\n").filter(Boolean);
  assert.deepEqual(lines, [
    "reverify_ticks_26h=2-5",
    "reverify_ticks_mode_shadow=2-5",
    "reverify_ticks_mode_other=1",
    "reverify_ticks_aborted=1",
    "reverify_init_dry_run=true",
    "reverify_init_shadow=true",
    "reverify_last_mode=shadow",
    "reverify_last_aborted=false",
    "reverify_last_age=0-90m",
    "reverify_last_a_lapsed_recent=1-4",
    "reverify_last_a_expiring=0",
    "reverify_last_a_lapsed_old=5-19",
    "reverify_last_c_stale=20-99",
    "reverify_last_d_recovery=0",
    "reverify_last_processed=20-99",
    "reverify_last_would_closed=1-4",
    "reverify_last_would_updated=0",
    "reverify_last_held=0",
    "reverify_last_would_recovered=0",
    "reverify_last_recovery_held=0",
    "reverify_last_providerErrors=0",
    "reverify_last_notFound=0",
    "reverify_last_productMismatch=0",
    "reverify_last_errors=0",
    "reverify_last_write_keys=no",
    // BRA-355: 26-hour totals follow the last_* lines (lower bounds of the tick buckets, summed)
    "reverify_ticks_nonzero_processed=2-5",
    "reverify_ticks_with_write_keys=0",
    ...RV_SUM_LINES_A,
    "reverify_readout_complete=yes",
  ]);
  assert.match(r.remote.calls, /^ps --format \{\{\.Names\}\}$/m);
  assert.match(r.remote.calls, /^logs --since 26h --tail 200000 braavolabs-api-1$/m);
  assert.equal(r.remote.bad, false);
});

test("(b) no sweeper line in the window: ticks 0, last_* none/unknown, complete=yes, job green", () => {
  const r = rvFull({ log: "just some other line\n" });
  assert.equal(r.status, 0, r.stderr);
  const o = r.out;
  for (const k of ["reverify_ticks_26h", "reverify_ticks_mode_shadow", "reverify_ticks_mode_other", "reverify_ticks_aborted"]) assert.match(o, new RegExp(`^${k}=0$`, "m"));
  for (const k of ["reverify_init_dry_run", "reverify_init_shadow", "reverify_last_mode", "reverify_last_aborted"]) assert.match(o, new RegExp(`^${k}=unknown$`, "m"));
  assert.match(o, /^reverify_last_age=none$/m);
  for (const f of RV_LAST) assert.match(o, new RegExp(`^reverify_last_${f}=unknown$`, "m"), f);
  assert.match(o, /^reverify_last_write_keys=no$/m);
  assert.match(o, /^reverify_readout_complete=yes$/m);
  assert.equal(rvFull({ log: "" }).status, 0);
});

test("(c) a last tick in write mode with un-prefixed keys: last_mode=write, write_keys=yes, names as they came", () => {
  const log = tickLine({ minutes: 30 }) + tickLine({ minutes: 5, mode: "write", prefixed: false, fields: { closed: "5-19", updated: "1-4", recovered: "1-4" } });
  const r = rvFull({ log });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.out, /^reverify_last_mode=write$/m);
  assert.match(r.out, /^reverify_last_write_keys=yes$/m);
  assert.match(r.out, /^reverify_last_closed=5-19$/m);
  assert.match(r.out, /^reverify_last_updated=1-4$/m);
  assert.match(r.out, /^reverify_last_recovered=1-4$/m);
  assert.doesNotMatch(r.out, /reverify_last_would_/); // BRA-355: the new reverify_sum_min_would_* lines legitimately carry the word
  assert.match(r.out, /^reverify_ticks_mode_shadow=1$/m);
  assert.match(r.out, /^reverify_ticks_mode_other=1$/m);
  // the shadow-only keys in a shadow line never give write_keys=yes
  assert.match(rvFull({ log: tickLine({}) }).out, /^reverify_last_write_keys=no$/m);
});

test("the last tick's age and the tick-count buckets use the fixed sets", () => {
  const age = (m) => rvFull({ log: tickLine({ minutes: m }) }).out.match(/^reverify_last_age=(.*)$/m)[1];
  assert.equal(age(5), "0-90m");
  assert.equal(age(120), "90m-6h");
  assert.equal(age(7 * 60), "6h+");
  const ticks = (n) => rvFull({ log: Array.from({ length: n }, (_, i) => tickLine({ minutes: 20 + i })).join("") }).out.match(/^reverify_ticks_26h=(.*)$/m)[1];
  const expect = { 0: "0", 1: "1", 2: "2-5", 5: "2-5", 6: "6-12", 12: "6-12", 13: "13-30", 30: "13-30", 31: "31+", 80: "31+" };
  for (const [n, want] of Object.entries(expect)) assert.equal(ticks(Number(n)), want, `n=${n}`);
  // a time field that is not 13 digits gives unknown, never a guess
  const odd = tickLine({}).replace(/"time":\d+/, '"time":"2026-12-06T10:00:00Z"');
  assert.match(rvFull({ log: odd }).out, /^reverify_last_age=unknown$/m);
  assert.match(rvFull({ log: odd }).out, /^reverify_ticks_26h=1$/m);
});

test("(d) a foreign log line with e-mail, long numbers or ids never reaches the output, at the remote or the runner filter", () => {
  const secrets = ["victim@example.com", "123456789012345678", "user_id=7f3a9c10-aaaa-bbbb-cccc-0123456789ab", "SG.verysecret", "10.20.30.40", "Jane Doe"];
  const hostile = [
    `{"level":30,"time":${Date.now()},"msg":"login ok","email":"victim@example.com","userId":"7f3a9c10-aaaa-bbbb-cccc-0123456789ab","name":"Jane Doe"}\n`,
    "GET /x?token=SG.verysecret 10.20.30.40 123456789012345678\n",
    // a tick whose extra fields carry personal data and unexpected values: only recognised buckets are read
    tickLine({ extra: '"email":"victim@example.com","tenantId":"123456789012345678","name":"Jane Doe",', fields: { processed: "123456789012345678", errors: "victim@example.com" } }),
    initLine(false, true),
  ].join("");
  const r = rvFull({ log: hostile });
  assert.equal(r.status, 0, r.stderr);
  for (const s of secrets) assert.ok(!r.out.includes(s) && !r.remote.out.includes(s), `leaked: ${s}`);
  assert.match(r.out, /^reverify_last_processed=unknown$/m);
  assert.match(r.out, /^reverify_last_errors=unknown$/m);
  assert.match(r.out, /^reverify_init_dry_run=false$/m);
  assert.doesNotMatch(r.stderr + r.remote.stderr, /victim|Jane|SG\./);
  // runner filter, fed raw output that carries foreign lines next to good ones: only the allowlisted labels with valid values pass
  const good = rvRemoteRun({ log: tickLine({}) }).out;
  // foreign lines that do not look like a reverify label are dropped without a trace; the job stays green
  const f = rvFilter(`${good}victim@example.com\nuser_email=victim@example.com\n123456789012345678\n`);
  assert.equal(f.status, 0, f.stderr);
  for (const s of secrets) assert.ok(!f.out.includes(s), `filter leaked: ${s}`);
  assert.doesNotMatch(f.out, /user_email/);
  for (const l of f.out.split("\n").filter(Boolean)) assert.match(l, /^reverify_[a-zA-Z_0-9]+=[0-9a-z+-]+$/, l);
  // BRA-345 r2: an unexpected reverify_* name is not printed, is REJECTED under a fixed label and the job is red
  const g = rvFilter(`${good}reverify_evil=1\nreverify_last_note=Jane Doe\n`);
  assert.notEqual(g.status, 0);
  for (const s of secrets) assert.ok(!g.out.includes(s), `filter leaked: ${s}`);
  assert.doesNotMatch(g.out, /evil|note/);
  for (const l of g.out.split("\n").filter(Boolean)) assert.match(l, /^reverify_[a-zA-Z_0-9]+=[0-9a-zA-Z+-]+$/, l);
});

test("(e) a label value outside the fixed set prints <name>=REJECTED, never the value, and the job ends red", () => {
  const good = rvRemoteRun({ log: tickLine({}) }).out;
  for (const [label, bad] of [["reverify_last_processed", "17"], ["reverify_ticks_26h", "2-4"], ["reverify_last_mode", "bogusmode"], ["reverify_last_age", "3h"], ["reverify_init_dry_run", "yes"], ["reverify_last_write_keys", "maybe"], ["reverify_last_errors", "victim@example.com"]]) {
    const raw = good.split("\n").map((l) => (l.startsWith(`${label}=`) ? `${label}=${bad}` : l)).join("\n");
    const f = rvFilter(raw);
    assert.notEqual(f.status, 0, `${label}: job must be red`);
    assert.match(f.out, new RegExp(`^${label}=REJECTED$`, "m"), label);
    assert.ok(!f.out.includes(bad), `${label}: the value must not be printed`);
    assert.match(f.out, /^reverify_readout_complete=no$/m);
    assert.doesNotMatch(f.out, /complete=yes/);
  }
  // a missing label is also not a clean result
  const lacking = rvFilter(good.split("\n").filter((l) => !l.startsWith("reverify_last_held=")).join("\n"));
  assert.notEqual(lacking.status, 0);
  assert.match(lacking.out, /^reverify_last_held=REJECTED$/m);
});

test("(f) docker logs failing, no api container or two api containers: complete=no and a red job, never a partial 'complete'", () => {
  const cases = [
    rvFull({ log: tickLine({}), logsRc: 1 }),
    rvFull({ names: [] }),
    rvFull({ names: ["braavolabs-api-1", "braavolabs-api-2"], log: tickLine({}) }),
  ];
  for (const r of cases) {
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /^reverify_readout_complete=no$/m);
    assert.doesNotMatch(r.out, /complete=yes|reverify_ticks_|reverify_last_/);
  }
  assert.ok(!cases[2].remote.calls.includes("logs"), "two api containers: logs are not read, nothing is guessed");
  // the ssh transport failing leaves an empty raw file: also red
  const empty = rvFilter("");
  assert.notEqual(empty.status, 0);
  assert.match(empty.out, /^reverify_readout_complete=no$/m);
  // a log bigger than the line cap would undercount: refused instead of reported
  const small = rvRemote().replaceAll("200000", "50");
  const big = Array.from({ length: 60 }, () => tickLine({})).join("");
  const t = { ...rvFilter(rvRemoteRun({ log: big, script: small }).out) };
  assert.notEqual(t.status, 0);
  assert.match(t.out, /^reverify_readout_complete=no$/m);
});

test("(g) malformed, truncated or non-JSON lines are not counted and never crash the readout", () => {
  const good = tickLine({ minutes: 15 });
  const log = [
    good.slice(0, good.length - 4) + "\n",
    good.trim().replace(/^\{/, "") + "\n",
    "IAP reverify tick\n",
    '{"msg":"IAP reverify tick"}\n',
    '{"level":30,"time":1,"msg":"IAP reverify tick","mode":"shadow"}\n',
    "\u0000\u0001garbage IAP reverify tick\n",
    "x".repeat(200000) + "\n",
    good,
  ].join("");
  const r = rvFull({ log });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.out, /^reverify_ticks_26h=1$/m);
  assert.match(r.out, /^reverify_last_mode=shadow$/m);
  assert.match(r.out, /^reverify_readout_complete=yes$/m);
});

test("a changed log format never reads as shadow: an unknown mode counts as other, unknown shape gives unknown", () => {
  const r = rvFull({ log: tickLine({ mode: "weird" }) });
  assert.match(r.out, /^reverify_ticks_mode_shadow=0$/m);
  assert.match(r.out, /^reverify_ticks_mode_other=1$/m);
  assert.match(r.out, /^reverify_last_mode=unknown$/m);
  const renamed = tickLine({}).replace('"mode":"shadow"', '"sweepMode":"shadow"');
  const r2 = rvFull({ log: renamed });
  assert.match(r2.out, /^reverify_ticks_mode_shadow=0$/m);
  assert.match(r2.out, /^reverify_last_mode=unknown$/m);
});

test("the sweeper's own bucket labels and field names equal what the probe accepts (read from the code)", () => {
  const src = readFileSync(join(ROOT, "packages/api/src/modules/billing/iap/reverify-sweeper.ts"), "utf8");
  const labels = [...src.match(/export function bucketLabel[\s\S]*?\n\}/)[0].matchAll(/return "([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(labels, ["0", "1-4", "5-19", "20-99", "100+"]);
  const body = src.match(/export function logBuckets[\s\S]*?\n\}/)[0];
  const keys = [...body.matchAll(/^\s+(?:\[`\$\{would\}(\w+)`\]|(\w+)): /gm)].map((m) => (m[1] ? `would_${m[1]}` : m[2])).filter((k) => k !== "mode" && k !== "aborted");
  assert.deepEqual(keys, RV_LAST);
  assert.match(src, /logger\.info\(\{ dryRun: env\.IAP_REVERIFY_DRY_RUN, shadow: env\.IAP_REVERIFY_SHADOW \}, "IAP reverify sweeper initialized"\)/);
  assert.match(src, /logger\.info\(logBuckets\(result\), "IAP reverify tick"\)/);
  assert.match(src, /logger\.info\(logBuckets\(result\), "IAP reverify count"\)/);
});

test("reverify-readout does not change the summary or artifact rules: one summary writer, no upload", () => {
  assert.equal((workflow.match(/>> "\$GITHUB_STEP_SUMMARY"/g) || []).length, 1);
  assert.doesNotMatch(workflow, /upload-artifact/);
  assert.match(workflow, /exit "\$\{probe_rc:-0\}"/);
});

// ---- BRA-345 r2 (mini round): strengthening of the tests (V1) and stricter runner filter (V2) ----
test("r2 V1a: last_mode needs the closing quote; unquoted or look-alike values never read as shadow", () => {
  const unquoted = rvFull({ log: tickLine({}).replace('"mode":"shadow"', '"mode":shadow') });
  assert.match(unquoted.out, /^reverify_last_mode=unknown$/m);
  assert.match(unquoted.out, /^reverify_ticks_mode_shadow=0$/m);
  for (const mode of ["shadow2", "shadowy"]) {
    const r = rvFull({ log: tickLine({ mode }) });
    assert.match(r.out, /^reverify_last_mode=unknown$/m, mode);
    assert.doesNotMatch(r.out, /^reverify_last_mode=shadow$/m, mode);
  }
  // an escaped mode string inside another field's value (as pino writes it) is never read as the mode
  const inner = tickLine({ mode: "write", prefixed: false }).replace('"errors":"0"', '"errors":"a\\",\\"mode\\":\\"shadow\\""');
  const r = rvFull({ log: inner });
  assert.match(r.out, /^reverify_last_mode=write$/m);
  assert.match(r.out, /^reverify_ticks_mode_shadow=0$/m);
});

test("r2 V1b: with two initialized lines in the window the LAST one is read", () => {
  const a = rvFull({ log: initLine(false, false, 700) + tickLine({}) + initLine(true, true, 100) });
  assert.match(a.out, /^reverify_init_dry_run=true$/m);
  assert.match(a.out, /^reverify_init_shadow=true$/m);
  const b = rvFull({ log: initLine(true, true, 700) + tickLine({}) + initLine(false, false, 100) });
  assert.match(b.out, /^reverify_init_dry_run=false$/m);
  assert.match(b.out, /^reverify_init_shadow=false$/m);
});

test("r2 V1c: the shadow counter needs the closing quote too: a look-alike mode counts as other, never shadow", () => {
  const r = rvFull({ log: tickLine({ mode: "shadow2" }) + tickLine({ mode: "shadowy" }) + tickLine({}).replace('"mode":"shadow"', '"mode":shadow') });
  assert.match(r.out, /^reverify_ticks_26h=2-5$/m);
  assert.match(r.out, /^reverify_ticks_mode_shadow=0$/m);
  assert.match(r.out, /^reverify_ticks_mode_other=2-5$/m);
});

const rvGood = () => rvRemoteRun({ log: tickLine({}) }).out;
const redOut = (f) => {
  assert.notEqual(f.status, 0, f.out);
  assert.match(f.out, /^reverify_readout_complete=no$/m);
  assert.doesNotMatch(f.out, /complete=yes/);
};

test("r2 V2a: a label that arrives twice is REJECTED, the readout is not complete, the job is red", () => {
  const good = rvGood();
  for (const dup of ["reverify_last_mode=write", "reverify_last_mode=shadow", "reverify_ticks_26h=31+", "reverify_last_would_closed=1-4"]) {
    const name = dup.split("=")[0];
    const f = rvFilter(`${good}${dup}\n`);
    redOut(f);
    assert.match(f.out, new RegExp(`^${name}=REJECTED$`, "m"), dup);
    assert.equal((f.out.match(new RegExp(`^${name}=`, "gm")) || []).length, 1, `${dup}: printed once`);
  }
  const mid = good.split("\n").flatMap((l) => (l.startsWith("reverify_last_mode=") ? [l, "reverify_last_mode=write"] : [l])).join("\n");
  const f = rvFilter(mid);
  redOut(f);
  assert.match(f.out, /^reverify_last_mode=REJECTED$/m);
  assert.doesNotMatch(f.out, /^reverify_last_mode=(shadow|write)$/m);
});

test("r2 V2b: a reverify_* name outside the allowlist prints reverify_unexpected_label=REJECTED (no name), not complete, red", () => {
  const good = rvGood();
  for (const bad of ["reverify_evil=1", "reverify_last_modex=shadow", "reverify_secret_email=victim@example.com", "reverify_last_would_closedx=0", "reverify_readout_complete=yes", "reverify_last_note=Jane Doe"]) {
    const [bn, bv] = bad.split("=");
    const f = rvFilter(`${good}${bad}\n`);
    redOut(f);
    assert.match(f.out, /^reverify_unexpected_label=REJECTED$/m, bad);
    // the name is never printed (the filter's own readout_complete line is the one name that legitimately appears), nor an e-mail / personal value
    if (bn !== "reverify_readout_complete") assert.ok(!f.out.includes(bn), `${bad}: name not printed`);
    if (bv.length > 3 && bv !== "shadow") assert.ok(!f.out.includes(bv), `${bad}: value not printed`);
    for (const l of f.out.split("\n").filter(Boolean)) assert.match(l, /^reverify_[a-zA-Z_0-9]+=[0-9a-zA-Z+-]+$/, l);
  }
  const ok = rvFilter(`${good}users_total=12345\nfoo=bar\n`);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /^reverify_readout_complete=yes$/m);
  assert.doesNotMatch(ok.out, /users_total|foo/);
});

test("r2 V2c: reverify_remote_status twice is not complete and red, whatever the values", () => {
  const good = rvGood();
  for (const extra of ["reverify_remote_status=ok", "reverify_remote_status=truncated", "reverify_remote_status=ambiguous"]) {
    redOut(rvFilter(`${good}${extra}\n`));
    redOut(rvFilter(`${extra}\n${good}`));
  }
});

test("r2 V2d: the stricter rules change nothing for realistic remote output (3 inputs)", () => {
  const logs = [
    initLine(true, true) + tickLine({ minutes: 300 }) + tickLine({ minutes: 20 }),
    tickLine({ minutes: 50, mode: "write", prefixed: false, fields: { closed: "5-19", updated: "1-4", recovered: "1-4" } }),
    "nothing relevant\n",
  ];
  for (const log of logs) {
    const remote = rvRemoteRun({ log }).out;
    const names = remote.split("\n").filter((l) => l && !l.startsWith("reverify_remote_status="));
    const f = rvFilter(remote);
    assert.equal(f.status, 0, f.out);
    assert.deepEqual(f.out.split("\n").filter(Boolean), [...names, "reverify_readout_complete=yes"]);
  }
});

// ======================= BRA-355 (B): 26-hour totals in reverify-readout =======================
const ZERO = { a_lapsed_recent: "0", a_expiring: "0", a_lapsed_old: "0", c_stale: "0", d_recovery: "0", processed: "0", held: "0", recovery_held: "0", providerErrors: "0", notFound: "0", productMismatch: "0", errors: "0", closed: "0", updated: "0", recovered: "0" };
const sumOf = (out, k) => out.match(new RegExp(`^reverify_sum_min_${k}=(.*)$`, "m"))?.[1];
const lineVal = (out, k) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];

test("BRA-355 B1: first round worked, the rest are 0: totals are bucket LOWER bounds summed, named reverify_sum_min_*, one line per field", () => {
  const log = initLine(true, true) + tickLine({ minutes: 300, fields: { ...ZERO, processed: "20-99", closed: "5-19", a_lapsed_old: "5-19" } }) + [250, 200, 150, 100, 50].map((m) => tickLine({ minutes: m, fields: ZERO })).join("");
  const r = rvFull({ log });
  assert.equal(r.status, 0, r.stderr + r.out);
  for (const k of RV_SUM_ORDER) assert.equal((r.out.match(new RegExp(`^reverify_sum_min_${k}=`, "gm")) || []).length, 1, k);
  assert.equal(sumOf(r.out, "processed"), "20-99");
  assert.equal(sumOf(r.out, "would_closed"), "5-19");
  assert.equal(sumOf(r.out, "a_lapsed_old"), "5-19");
  for (const k of RV_SUM_ORDER.filter((x) => !["processed", "would_closed", "a_lapsed_old"].includes(x))) assert.equal(sumOf(r.out, k), "0", k);
  assert.equal(lineVal(r.out, "reverify_ticks_nonzero_processed"), "1");
  assert.equal(lineVal(r.out, "reverify_ticks_with_write_keys"), "0");
  // the last_* lines still describe the LAST round only
  assert.equal(lineVal(r.out, "reverify_last_processed"), "0");
  assert.equal(lineVal(r.out, "reverify_ticks_26h"), "6-12");
});

test("BRA-355 B1b: the sum is the bucket of the summed lower bounds (1-4 x25 = 25 -> 20-99; 20-99 x5 = 100 -> 100+; 5-19 x4 = 20 -> 20-99)", () => {
  const many = (n, f) => Array.from({ length: n }, (_, i) => tickLine({ minutes: 30 + i, fields: { ...ZERO, ...f } })).join("");
  assert.equal(sumOf(rvFull({ log: many(25, { a_lapsed_recent: "1-4" }) }).out, "a_lapsed_recent"), "20-99");
  assert.equal(sumOf(rvFull({ log: many(5, { c_stale: "20-99" }) }).out, "c_stale"), "100+");
  assert.equal(sumOf(rvFull({ log: many(4, { a_lapsed_old: "5-19" }) }).out, "a_lapsed_old"), "20-99");
  assert.equal(sumOf(rvFull({ log: many(3, { a_lapsed_old: "5-19" }) }).out, "a_lapsed_old"), "5-19");
  assert.equal(sumOf(rvFull({ log: many(4, { errors: "1-4" }) }).out, "errors"), "1-4");
  assert.equal(sumOf(rvFull({ log: many(1, { errors: "100+" }) }).out, "errors"), "100+");
  assert.equal(lineVal(rvFull({ log: many(3, { processed: "1-4" }) }).out, "reverify_ticks_nonzero_processed"), "2-5");
});

test("BRA-355 B2: a field that cannot be read in ONE round makes that total unknown (never 0); the other totals are still given", () => {
  const good = (m) => tickLine({ minutes: m, fields: { ...ZERO, a_lapsed_recent: "1-4" } });
  const bad = tickLine({ minutes: 50, fields: { ...ZERO, a_lapsed_recent: "1-4", processed: "lots", a_lapsed_old: "7" } });
  const r = rvFull({ log: good(80) + bad + good(20) });
  assert.equal(r.status, 0, r.out);
  assert.equal(sumOf(r.out, "processed"), "unknown");
  assert.equal(sumOf(r.out, "a_lapsed_old"), "unknown");
  assert.equal(lineVal(r.out, "reverify_ticks_nonzero_processed"), "unknown");
  assert.equal(sumOf(r.out, "a_lapsed_recent"), "1-4");
  assert.equal(sumOf(r.out, "errors"), "0");
  // a round that lacks both names of a closed/updated/recovered pair: both totals of the pair are unknown
  const noClosed = tickLine({ minutes: 30, fields: ZERO }).replace('"would_closed":"0",', "");
  const r2 = rvFull({ log: noClosed });
  assert.equal(sumOf(r2.out, "would_closed"), "unknown");
  assert.equal(sumOf(r2.out, "closed"), "unknown");
  assert.equal(sumOf(r2.out, "would_updated"), "0");
  // an un-prefixed key that is present but unreadable is not read as 0
  const weird = tickLine({ minutes: 30, fields: ZERO }).replace('"would_closed":"0",', '"would_closed":"0","closed":"weird",');
  assert.equal(sumOf(rvFull({ log: weird }).out, "closed"), "unknown");
  assert.equal(lineVal(rvFull({ log: weird }).out, "reverify_ticks_with_write_keys"), "1");
});

test("BRA-355 B3: a write round with un-prefixed keys gives ticks_with_write_keys >= 1 and the un-prefixed totals; a shadow-only window gives 0", () => {
  const log = tickLine({ minutes: 60, fields: ZERO }) + tickLine({ minutes: 20, mode: "write", prefixed: false, fields: { ...ZERO, closed: "5-19", updated: "1-4", recovered: "1-4" } });
  const r = rvFull({ log });
  assert.equal(r.status, 0, r.out);
  assert.equal(lineVal(r.out, "reverify_ticks_with_write_keys"), "1");
  assert.equal(sumOf(r.out, "closed"), "5-19");
  assert.equal(sumOf(r.out, "updated"), "1-4");
  assert.equal(sumOf(r.out, "recovered"), "1-4");
  assert.equal(sumOf(r.out, "would_closed"), "0");
  const shadowOnly = rvFull({ log: [90, 60, 30].map((m) => tickLine({ minutes: m })).join("") });
  assert.equal(lineVal(shadowOnly.out, "reverify_ticks_with_write_keys"), "0");
  assert.equal(lineVal(shadowOnly.out, "reverify_ticks_26h"), "2-5");
  const three = rvFull({ log: Array.from({ length: 3 }, (_, i) => tickLine({ minutes: 20 + i, mode: "write", prefixed: false, fields: { ...ZERO, closed: "1-4" } })).join("") });
  assert.equal(lineVal(three.out, "reverify_ticks_with_write_keys"), "2-5");
});

// BRA-355: the existing last_* / init / tick-count lines are exactly what the pre-BRA-355 readout printed (golden values taken from the code before this change)
const RV_GOLDEN_PREFIX = /^(reverify_last_|reverify_init_|reverify_ticks_26h|reverify_ticks_mode_|reverify_ticks_aborted)/;
const rvScenarios = () => [
  ["shadow rounds + init", initLine(true, true) + tickLine({ minutes: 300 }) + tickLine({ minutes: 100, aborted: true }) + tickLine({ minutes: 20 })],
  ["no rounds, init only", initLine(false, true)],
  ["nothing", ""],
  ["last round write, un-prefixed", tickLine({ minutes: 60 }) + tickLine({ minutes: 5, mode: "write", prefixed: false, fields: { closed: "100+", updated: "5-19", recovered: "20-99" } })],
  ["write in the middle, last shadow", tickLine({ minutes: 90 }) + tickLine({ minutes: 60, mode: "write", prefixed: false }) + tickLine({ minutes: 30 })],
  ["count rounds", initLine(true, false) + tickLine({ minutes: 200, mode: "count", msg: "IAP reverify count" }) + tickLine({ minutes: 100, mode: "count", msg: "IAP reverify count" })],
  ["aborted last", tickLine({ minutes: 45, aborted: true })],
  ["bucket value outside the set", tickLine({ minutes: 45, fields: { processed: "7", errors: "lots" } })],
  ["iso time", tickLine({}).replace(/"time":\d+/, '"time":"2026-12-06T10:00:00Z"')],
  ["old round", tickLine({ minutes: 600 })],
  ["two inits", initLine(false, false, 700) + tickLine({}) + initLine(true, true, 100)],
  ["unknown mode", tickLine({ mode: "weird" }) + tickLine({ minutes: 5, mode: "shadow2" })],
  // 16 more inputs (28 in all, as the order asked); their golden lines come from the script as it stood on main
  ["one shadow round, large buckets", tickLine({ minutes: 20, fields: { a_lapsed_old: "100+", processed: "100+", errors: "5-19" } })],
  ["write rounds only", tickLine({ minutes: 80, mode: "write", prefixed: false, fields: { closed: "1-4" } }) + tickLine({ minutes: 40, mode: "write", prefixed: false, fields: { updated: "5-19" } })],
  ["shadow then count", tickLine({ minutes: 200 }) + tickLine({ minutes: 20, mode: "count", msg: "IAP reverify count" })],
  ["aborted in the middle", tickLine({ minutes: 120 }) + tickLine({ minutes: 60, aborted: true }) + tickLine({ minutes: 20 })],
  ["init after the ticks", tickLine({ minutes: 200 }) + initLine(false, true, 30)],
  ["a hundred shadow rounds", Array.from({ length: 100 }, (_, i) => tickLine({ minutes: 20 + i })).join("")],
  ["twelve shadow rounds", Array.from({ length: 12 }, (_, i) => tickLine({ minutes: 20 + i })).join("")],
  ["a non-JSON line between rounds", tickLine({ minutes: 100 }) + "not json at all\n" + tickLine({ minutes: 20 })],
  ["a failed round line", tickLine({ minutes: 100 }) + '{"level":50,"time":1,"pid":1,"hostname":"h","msg":"IAP reverify tick failed"}\n'],
  ["recovered and held set", tickLine({ minutes: 30, fields: { held: "5-19", recovered: "1-4", recovery_held: "1-4" } })],
  ["provider errors", tickLine({ minutes: 30, fields: { providerErrors: "20-99", notFound: "5-19", productMismatch: "1-4" } })],
  ["expiring only", tickLine({ minutes: 30, fields: { a_expiring: "100+", processed: "0" } })],
  ["two inits, ticks between", initLine(true, false, 400) + tickLine({ minutes: 200 }) + initLine(true, true, 100) + tickLine({ minutes: 10 })],
  ["count with write keys", tickLine({ minutes: 30, mode: "count", msg: "IAP reverify count", prefixed: false })],
  ["bucket outside the set in the first of two", tickLine({ minutes: 100, fields: { c_stale: "9" } }) + tickLine({ minutes: 20 })],
  ["a round older than 26 hours only", tickLine({ minutes: 26 * 60 + 120 })],
];
const RV_GOLDEN = {
  "shadow rounds + init": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=0|reverify_ticks_aborted=1|reverify_init_dry_run=true|reverify_init_shadow=true|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "no rounds, init only": "reverify_ticks_26h=0|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=false|reverify_init_shadow=true|reverify_last_mode=unknown|reverify_last_aborted=unknown|reverify_last_age=none|reverify_last_a_lapsed_recent=unknown|reverify_last_a_expiring=unknown|reverify_last_a_lapsed_old=unknown|reverify_last_c_stale=unknown|reverify_last_d_recovery=unknown|reverify_last_processed=unknown|reverify_last_would_closed=unknown|reverify_last_would_updated=unknown|reverify_last_held=unknown|reverify_last_would_recovered=unknown|reverify_last_recovery_held=unknown|reverify_last_providerErrors=unknown|reverify_last_notFound=unknown|reverify_last_productMismatch=unknown|reverify_last_errors=unknown|reverify_last_write_keys=no",
  "nothing": "reverify_ticks_26h=0|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=unknown|reverify_last_aborted=unknown|reverify_last_age=none|reverify_last_a_lapsed_recent=unknown|reverify_last_a_expiring=unknown|reverify_last_a_lapsed_old=unknown|reverify_last_c_stale=unknown|reverify_last_d_recovery=unknown|reverify_last_processed=unknown|reverify_last_would_closed=unknown|reverify_last_would_updated=unknown|reverify_last_held=unknown|reverify_last_would_recovered=unknown|reverify_last_recovery_held=unknown|reverify_last_providerErrors=unknown|reverify_last_notFound=unknown|reverify_last_productMismatch=unknown|reverify_last_errors=unknown|reverify_last_write_keys=no",
  "last round write, un-prefixed": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=1|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=write|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_closed=100+|reverify_last_updated=5-19|reverify_last_held=0|reverify_last_recovered=20-99|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=yes",
  "write in the middle, last shadow": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=1|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "count rounds": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=2-5|reverify_ticks_aborted=0|reverify_init_dry_run=true|reverify_init_shadow=false|reverify_last_mode=count|reverify_last_aborted=false|reverify_last_age=90m-6h|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "aborted last": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=1|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=true|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "bucket value outside the set": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=unknown|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=unknown|reverify_last_write_keys=no",
  "iso time": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=unknown|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "old round": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=6h+|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "two inits": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=true|reverify_init_shadow=true|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "unknown mode": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=2-5|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=unknown|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "one shadow round, large buckets": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=100+|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=100+|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=5-19|reverify_last_write_keys=no",
  "write rounds only": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=2-5|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=write|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_closed=1-4|reverify_last_updated=5-19|reverify_last_held=0|reverify_last_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=yes",
  "shadow then count": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=1|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=count|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "aborted in the middle": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=0|reverify_ticks_aborted=1|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "init after the ticks": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=false|reverify_init_shadow=true|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=90m-6h|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "a hundred shadow rounds": "reverify_ticks_26h=31+|reverify_ticks_mode_shadow=31+|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=90m-6h|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "twelve shadow rounds": "reverify_ticks_26h=6-12|reverify_ticks_mode_shadow=6-12|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "a non-JSON line between rounds": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "a failed round line": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=90m-6h|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "recovered and held set": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=5-19|reverify_last_would_recovered=1-4|reverify_last_recovery_held=1-4|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "provider errors": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=20-99|reverify_last_notFound=5-19|reverify_last_productMismatch=1-4|reverify_last_errors=0|reverify_last_write_keys=no",
  "expiring only": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=100+|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=0|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "two inits, ticks between": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=true|reverify_init_shadow=true|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "count with write keys": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=0|reverify_ticks_mode_other=1|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=count|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_closed=1-4|reverify_last_updated=0|reverify_last_held=0|reverify_last_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=yes",
  "bucket outside the set in the first of two": "reverify_ticks_26h=2-5|reverify_ticks_mode_shadow=2-5|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=0-90m|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no",
  "a round older than 26 hours only": "reverify_ticks_26h=1|reverify_ticks_mode_shadow=1|reverify_ticks_mode_other=0|reverify_ticks_aborted=0|reverify_init_dry_run=unknown|reverify_init_shadow=unknown|reverify_last_mode=shadow|reverify_last_aborted=false|reverify_last_age=6h+|reverify_last_a_lapsed_recent=1-4|reverify_last_a_expiring=0|reverify_last_a_lapsed_old=5-19|reverify_last_c_stale=20-99|reverify_last_d_recovery=0|reverify_last_processed=5-19|reverify_last_would_closed=1-4|reverify_last_would_updated=0|reverify_last_held=0|reverify_last_would_recovered=0|reverify_last_recovery_held=0|reverify_last_providerErrors=0|reverify_last_notFound=0|reverify_last_productMismatch=0|reverify_last_errors=0|reverify_last_write_keys=no"
};
test("BRA-355 B4: the existing readout lines are unchanged for 28 realistic inputs (goldens: the script as it stood on main)", () => {
  assert.equal(rvScenarios().length, 28);
  const got = Object.fromEntries(rvScenarios().map(([name, log]) => [name, rvFull({ log }).out.split("\n").filter((l) => RV_GOLDEN_PREFIX.test(l)).join("|")]));
  assert.deepEqual(got, RV_GOLDEN);
});

test("BRA-355 B5: the runner filter covers the new names: bad value, missing, duplicate and foreign sum names are all red and never printed", () => {
  const good = rvRemoteRun({ log: tickLine({}) }).out;
  assert.match(good, /^reverify_sum_min_processed=/m);
  const ok = rvFilter(good);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /^reverify_sum_min_processed=5-19$/m);
  const set = (label, v) => good.split("\n").map((l) => (l.startsWith(`${label}=`) ? `${label}=${v}` : l)).join("\n");
  for (const [label, bad] of [["reverify_sum_min_processed", "17"], ["reverify_sum_min_errors", "victim@example.com"], ["reverify_ticks_nonzero_processed", "7"], ["reverify_ticks_with_write_keys", "unknown"]]) {
    const f = rvFilter(set(label, bad));
    redOut(f);
    assert.match(f.out, new RegExp(`^${label}=REJECTED$`, "m"), label);
    assert.doesNotMatch(f.out, new RegExp(`^${label}=${bad}$`, "m"), `${label}: value not printed`);
    // a unique bad value must appear NOWHERE in the output (not on another line either)
    if (bad.includes("@")) assert.ok(!f.out.includes(bad), `${label}: unique bad value appears nowhere`);
  }
  redOut(rvFilter(good.split("\n").filter((l) => !l.startsWith("reverify_sum_min_held=")).join("\n")));
  const dup = rvFilter(`${good}reverify_sum_min_held=100+\n`);
  redOut(dup);
  assert.match(dup.out, /^reverify_sum_min_held=REJECTED$/m);
  const evil = rvFilter(`${good}reverify_sum_min_evil=1\n`);
  redOut(evil);
  assert.match(evil.out, /^reverify_unexpected_label=REJECTED$/m);
  assert.doesNotMatch(evil.out, /evil/);
  // unknown is a valid value for the nonzero-processed count and for every total
  const unk = rvFilter(set("reverify_sum_min_processed", "unknown").split("\n").map((l) => (l.startsWith("reverify_ticks_nonzero_processed=") ? "reverify_ticks_nonzero_processed=unknown" : l)).join("\n"));
  assert.equal(unk.status, 0, unk.out);
  assert.match(unk.out, /^reverify_sum_min_processed=unknown$/m);
});

// ======================= BRA-355 header =======================
test("BRA-355/349 header states the contracts of the new lines and the new mode", () => {
  const header = workflow.split("\non:")[0];
  for (const t of ["reverify_sum_min_", "reverify_ticks_nonzero_processed", "reverify_ticks_with_write_keys", "LOWER bound", "backup_container_health", "predeploy-preflight", "BRA-349", "predeploy_probe_dump_rc", "predeploy_probe_gz_size", "predeploy_probe_pg_oom_delta", "predeploy_backup_loop_busy", "predeploy_preflight_complete", "predeploy_docker_dashdash", "full read"]) assert.ok(header.includes(t), `header mentions ${t}`);
  assert.doesNotMatch(header, /docker compose/);
});

// ======================= BRA-349 (A): predeploy-preflight =======================
const realTool = (n) => {
  const r = spawnSync("sh", ["-c", `command -v ${n}`], { encoding: "utf8" });
  assert.equal(r.status, 0, `${n} not found on the test host`);
  return r.stdout.trim();
};
const pfRemote = () => {
  const m = workflow.match(/<<'REMOTE_PREDEPLOY' > "\$raw_out" \|\| true\n([\s\S]*?)\n\s+REMOTE_PREDEPLOY\n/);
  assert.ok(m, "predeploy-preflight remote script present");
  return m[1].split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
};
const pfFilterText = () => {
  const m = workflow.match(/( {12}pf_bad=0[\s\S]*?)\n {12}cat "\$probe_out"/);
  assert.ok(m, "predeploy-preflight runner filter present");
  return m[1];
};
function pfFilter(raw) {
  const dir = mkdtempSync(join(tmpdir(), "pf-filter-"));
  try {
    writeFileSync(join(dir, "raw.txt"), raw);
    const r = spawnSync(realTool("bash"), ["-c", `set -euo pipefail\nraw_out=raw.txt\nprobe_out=out.txt\nprobe_rc=0\n${pfFilterText()}\ncat out.txt\nexit "$probe_rc"`], { cwd: dir, encoding: "utf8" });
    return { out: r.stdout, status: r.status, stderr: r.stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const PF_LABELS = ["predeploy_probe_dump_rc", "predeploy_probe_gzip_rc", "predeploy_probe_gz_size", "predeploy_probe_seconds", "predeploy_probe_pg_oom_delta", "predeploy_dir_state", "predeploy_fs_free", "predeploy_fs_enough", "predeploy_tools", "predeploy_docker_dashdash", "predeploy_backup_loop_busy", "predeploy_pg_mem_room", "predeploy_deploy_busy"];
const PF_DUMP = randomBytes(2_000_000);
const walkTree = (d) => {
  const r = spawnSync("find", [d, "-print"], { encoding: "utf8" });
  return r.stdout.split("\n").filter(Boolean).sort().join("\n");
};
// Fake `docker top` output in the REAL shape (docker 29, `-eo pid,comm`): a PID COMMAND header and one aligned row per process.
const topReal = (...rows) => `PID                 COMMAND\n${rows.map(([pid, comm]) => `${String(pid).padEnd(20)}${comm}`).join("\n")}\n`;
const TOP_SHELLS = topReal([1, "sh"], [7, "sleep"]);
const PS_NORMAL = "/sbin/init\n/usr/sbin/sshd -D\nsshd: ubuntu@notty\nbash -s\ndockerd -H fd://\n";
const PF_MARK = "LEAKMARK_7f3a9c"; // every fake binary writes this to stderr: it must never reach the combined output
const PF_FAKE_WRITERS = ["ln", "mkdir", "touch", "rm", "mv", "cp", "tee", "chmod", "chown", "mktemp", "truncate", "dd"];
const posixTool = (n) => (existsSync(`/usr/bin/${n}`) ? `/usr/bin/${n}` : `/bin/${n}`);
// The remote script against fake sudo/timeout/docker/date/stat/df/ps, a private /opt/braavolabs and a private cgroup tree.
function pfRun({ names = ["aicos-postgres", "aicos-backup", "aicos-api"], imageId = `sha256:${"c".repeat(64)}`, imageRc = 0, top = TOP_SHELLS, topRc = 0, dump = PF_DUMP, dumpRc = 0, dir = "dir", stat = "root 700", freeKiB = 50_000_000, stubs = ["sha256sum", "flock", "install"], oomBefore = 0, oomBump = 0, cgroup = true, events = true, memMax = "1073741824", memAnon = 100_000_000, memStat = null, sudoFailTest = false, ps = PS_NORMAL, psRc = 0, elapsed = 5, dateFirst = null, script = pfRemote() } = {}) {
  const d = mkdtempSync(join(tmpdir(), "pf-remote-"));
  try {
    const root = join(d, "root");
    const cg = join(d, "cg");
    mkdirSync(join(root, "app", "ENV"), { recursive: true });
    if (dir === "dir") mkdirSync(join(root, "predeploy-backups"));
    if (dir === "symlink") { mkdirSync(join(d, "elsewhere")); symlinkSync(join(d, "elsewhere"), join(root, "predeploy-backups")); }
    if (dir === "file") writeFileSync(join(root, "predeploy-backups"), "x");
    const pgId = "a".repeat(64);
    if (cgroup) {
      const scope = join(cg, "system.slice", `docker-${pgId}.scope`);
      mkdirSync(scope, { recursive: true });
      if (events) writeFileSync(join(scope, "memory.events"), `low 0\nhigh 0\nmax 0\noom 0\noom_kill ${oomBefore}\n`);
      writeFileSync(join(scope, "memory.max"), `${memMax}\n`);
      writeFileSync(join(scope, "memory.stat"), memStat ?? `anon_thp 999999999999\nfile 5000000000\nanon ${memAnon}\nkernel 12\n`);
    }
    const bin = join(d, "bin");
    mkdirSync(bin);
    for (const t of ["awk", "grep", "head", "tr", "wc", "cat", "gzip", "sed", "sort", "tail", "cut"]) symlinkSync(realTool(t), join(bin, t));
    symlinkSync(posixTool("test"), join(bin, "test"));
    symlinkSync(posixTool("sh"), join(bin, "sh"));
    writeFileSync(join(d, "names"), names.join("\n") + (names.length ? "\n" : ""));
    writeFileSync(join(d, "top"), top);
    writeFileSync(join(d, "ps"), ps);
    writeFileSync(join(d, "dump"), dump);
    writeFileSync(join(d, "stat"), stat + "\n");
    writeFileSync(join(d, "free"), String(freeKiB));
    const sh = (n, body) => writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const rec = (n) => `echo "${n} $*" >> "${d}/all.log"`;
    for (const s of [...stubs, ...PF_FAKE_WRITERS]) sh(s, `${rec(s)}\nexit 0`);
    sh("sudo", `${rec("sudo")}\necho ${PF_MARK} >&2\nif [ "$1" = -n ]; then shift; fi\n${sudoFailTest ? 'if [ "$1" = test ]; then exit 1; fi\n' : ""}exec "$@"`);
    sh("timeout", 'if [ "$1" = -k ]; then shift 2; fi\nshift\nexec "$@"');
    const first = dateFirst === null ? `echo $((1800000000 + c * ${elapsed}))` : `if [ "$c" = 0 ]; then printf '%s\\n' "${dateFirst}"; else echo $((1800000000 + ${elapsed})); fi`;
    sh("date", `${rec("date")}\necho ${PF_MARK} >&2\nif [ "$1" = +%s ]; then c=$(cat "${d}/dcount" 2>/dev/null || echo 0); ${first}; echo $((c + 1)) > "${d}/dcount"; else exec /bin/date "$@"; fi`);
    sh("stat", `${rec("stat")}\necho ${PF_MARK} >&2\ncat "${d}/stat"`);
    sh("df", `${rec("df")}\necho ${PF_MARK} >&2\necho "Filesystem 1024-blocks Used Available Capacity Mounted on"; echo "fake 1 1 $(cat "${d}/free") 1% /"`);
    sh("ps", `${rec("ps")}\necho ${PF_MARK} >&2\ncat "${d}/ps"; exit ${psRc}`);
    // docker behaves like the real one for `top`: a -eo list without pid is refused (moby parsePSOutput: "Couldn't find PID field in ps output")
    sh("docker", `echo "$*" >> "${d}/docker.log"; ${rec("docker")}
echo ${PF_MARK} >&2
case "$1" in
  ps) cat "${d}/names" ;;
  inspect) case "$*" in *'{{.Id}}'*) case "$4" in aicos-postgres) echo ${pgId} ;; *) echo ${"b".repeat(64)} ;; esac ;; *'{{.Image}}'*) printf '%s\\n' "${imageId}" ;; *) echo "unexpected inspect" >> "${d}/bad.log"; exit 1 ;; esac ;;
  image) exit ${imageRc} ;;
  top) if [ "$3" != -eo ]; then echo "unexpected top" >> "${d}/bad.log"; exit 1; fi
       case ",$4," in *,pid,*) ;; *) echo "Error response from daemon: Couldn't find PID field in ps output" >&2; exit 1 ;; esac
       cat "${d}/top"; exit ${topRc} ;;
  compose) ${oomBump ? `printf 'low 0\\nhigh 0\\nmax 0\\noom 0\\noom_kill ${oomBefore + oomBump}\\n' > "${cg}/system.slice/docker-${pgId}.scope/memory.events"` : ":"}; cat "${d}/dump"; exit ${dumpRc} ;;
  *) echo "unexpected docker call" >> "${d}/bad.log"; exit 1 ;;
esac`);
    const text = script.replace("app_root=/opt/braavolabs", `app_root=${root}`).replace("CG=/sys/fs/cgroup", `CG=${cg}`);
    assert.ok(text.includes(`app_root=${root}`) && text.includes(`CG=${cg}`), "script has overridable app_root and CG assignments");
    const snap = () => spawnSync("find", [d, "-print"], { encoding: "utf8" }).stdout.split("\n").filter((x) => x && !/\/(all\.log|docker\.log|dcount|bad\.log)$/.test(x)).sort().join("\n");
    const before = walkTree(root);
    const beforeAll = snap();
    const r = spawnSync(realTool("bash"), ["-c", text], { cwd: d, env: { PATH: bin }, encoding: "utf8" });
    const after = walkTree(root);
    const rd = (f) => (existsSync(join(d, f)) ? readFileSync(join(d, f), "utf8") : "");
    return {
      out: r.stdout, stderr: r.stderr, status: r.status, root, before, after, text,
      combined: r.stdout + r.stderr, treeChanged: snap() !== beforeAll,
      calls: rd("docker.log"), all: rd("all.log").split("\n").filter(Boolean),
      bad: existsSync(join(d, "bad.log")),
    };
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}
const pfFull = (opts) => {
  const remote = pfRun(opts);
  return { ...pfFilter(remote.out), remote };
};
const pfVal = (out, k) => out.match(new RegExp(`^${k}=(.*)$`, "m"))?.[1];

test("BRA-349 A0: predeploy-preflight is a dispatch option and a validated mode with its own remote script, concurrency and a job limit above the dump limit", () => {
  assert.match(workflow, /^ {10}- predeploy-preflight\n/m);
  assert.match(workflow, /elif \[\[ "\$PROBE_MODE" == predeploy-preflight \]\]; then/);
  assert.match(workflow, /<<'REMOTE_PREDEPLOY' > "\$raw_out" \|\| true/);
  assert.match(pfFilterText(), /pf_bad=0/);
  const dedented = workflow.split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
  assert.match(dedented, /^REMOTE_PREDEPLOY$/m);
  // only one probe runs at a time (the queue holds the next one); the dump may take 600 s inside + 660 s outside, so the job limit must be above that
  assert.match(workflow, /concurrency:\n  group: ops-readonly-probe\n  cancel-in-progress: false/);
  assert.match(workflow, /timeout-minutes: 15\n/);
});

test("BRA-349 A1: the backup command is the deploy script's, run only after the busy check; static: only ps, inspect, top and the one compose exec; no write, no file, no exec elsewhere", () => {
  const code = pfRemote().split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
  const calls = [...code.matchAll(/docker [^\n)|]*/g)].map((x) => x[0].trim());
  assert.ok(calls.length >= 4, calls.join(" ; "));
  for (const c of calls) assert.match(c, /^docker (ps --format '\{\{\.Names\}\}'|inspect -f '\{\{\.(Id|Image)\}\}' "\$\w+"|image inspect -- "\$\w+"( >\/dev\/null 2>&1)?|top "\$bk" -eo pid,comm|compose -p env --env-file "\$app_root\/app\/\.env" -f "\$app_root\/app\/ENV\/compose\.prod\.yaml" exec -T postgres timeout 600 pg_dump --no-owner --no-acl -U aicos -d aicos_prod <\/dev\/null)( 2>\/dev\/null)?$/, c);
  assert.doesNotMatch(code, /docker (exec|stats|events|logs|restart|stop|start|kill|rm|run|pull|prune|cp|update|image(?! inspect -- ))|\b(rm|mv|cp|tee|dd|touch|mkdir|mktemp|kill|reboot|ssh|curl|wget|nc|psql|redis-cli|chmod|chown)\b|printenv|set -x/);
  assert.doesNotMatch(code.replaceAll("2>/dev/null", "").replaceAll("2>&1", "").replaceAll("</dev/null", "").replaceAll(">/dev/null", "").replaceAll(">&2", ""), />/);
  assertNoWriteForms(code, "predeploy-preflight body");
  for (const m of code.matchAll(/sudo -n (\S+)/g)) assert.ok(["docker", "test", "stat", "sh", "ps", "df"].includes(m[1]), `sudo -n ${m[1]}`);
  assert.match(code, /timeout -k 10 660 sudo -n docker compose/);
  assert.ok(code.indexOf("docker top") < code.indexOf("docker compose"), "the busy check comes before the dump");
  assert.match(code, /set \+x/);
});

test("BRA-349 A2: healthy run: thirteen fixed lines, exact command, nothing written, complete=yes, green", () => {
  const r = pfFull({});
  assert.equal(r.remote.status, 0, r.remote.stderr);
  const lines = r.remote.out.split("\n").filter(Boolean);
  assert.deepEqual(lines, [
    "predeploy_probe_dump_rc=0", "predeploy_probe_gzip_rc=0", "predeploy_probe_gz_size=1-50m", "predeploy_probe_seconds=0-30", "predeploy_probe_pg_oom_delta=0",
    "predeploy_dir_state=dir_root_0700", "predeploy_fs_free=20g+", "predeploy_fs_enough=yes", "predeploy_tools=ok", "predeploy_docker_dashdash=ok", "predeploy_backup_loop_busy=no",
    "predeploy_pg_mem_room=ok", "predeploy_deploy_busy=no",
  ]);
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(r.out.split("\n").filter(Boolean), [...lines, "predeploy_preflight_complete=yes", "predeploy_ready=yes"]);
  assert.equal(r.remote.bad, false);
  const compose = r.remote.calls.split("\n").filter((l) => l.startsWith("compose "));
  assert.equal(compose.length, 1);
  assert.equal(compose[0], `compose -p env --env-file ${r.remote.root}/app/.env -f ${r.remote.root}/app/ENV/compose.prod.yaml exec -T postgres timeout 600 pg_dump --no-owner --no-acl -U aicos -d aicos_prod`);
  assert.match(r.remote.calls, /^top aicos-backup -eo pid,comm$/m);
  assert.equal(r.remote.after, r.remote.before, "no file or directory was created under the app root");
  assert.ok(!r.remote.out.includes(r.remote.root));
});

test("BRA-349 A3: pg_dump failing (rc 1), timing out (124) or being killed (137): the code is a bucket, size and room are unknown, not complete, red", () => {
  for (const [rc, want] of [[1, "other"], [124, "124"], [137, "137"], [2, "other"]]) {
    const r = pfFull({ dumpRc: rc, dump: Buffer.from("partial\n") });
    assert.equal(pfVal(r.remote.out, "predeploy_probe_dump_rc"), want, `rc ${rc}`);
    assert.equal(pfVal(r.remote.out, "predeploy_probe_gz_size"), "unknown");
    assert.equal(pfVal(r.remote.out, "predeploy_fs_enough"), "unknown");
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /^predeploy_preflight_complete=no$/m);
    assert.doesNotMatch(r.out, /complete=yes/);
  }
});

test("BRA-349 A4: a dump that gzips to under 1024 bytes is lt1k (the deploy step would refuse it): not complete, red", () => {
  const r = pfFull({ dump: Buffer.from("x\n") });
  assert.equal(pfVal(r.remote.out, "predeploy_probe_gz_size"), "lt1k");
  assert.equal(pfVal(r.remote.out, "predeploy_probe_dump_rc"), "0");
  assert.notEqual(r.status, 0);
  assert.match(r.out, /^predeploy_preflight_complete=no$/m);
});

test("BRA-349 A5: the nightly backup is running (pg_dump in the backup container), or cannot be told: NO dump, every other line skipped, red", () => {
  const busy = pfFull({ top: topReal([1, "sh"], [88, "pg_dump"], [89, "gzip"]) });
  assert.equal(pfVal(busy.remote.out, "predeploy_backup_loop_busy"), "yes");
  assert.equal(pfVal(busy.remote.out, "predeploy_deploy_busy"), "no");
  for (const k of PF_LABELS.filter((x) => x !== "predeploy_backup_loop_busy" && x !== "predeploy_deploy_busy")) assert.equal(pfVal(busy.remote.out, k), "skipped", k);
  assert.ok(!busy.remote.calls.includes("compose"), "no dump was started");
  assert.notEqual(busy.status, 0);
  assert.match(busy.out, /^predeploy_preflight_complete=no$/m);
  assert.match(busy.out, /^predeploy_backup_loop_busy=yes$/m);
  for (const opts of [{ topRc: 1 }, { names: ["aicos-postgres"] }, { names: ["aicos-postgres", "aicos-backup", "aicos-backup-2"] }]) {
    const r = pfFull(opts);
    assert.equal(pfVal(r.remote.out, "predeploy_backup_loop_busy"), "unknown", JSON.stringify(opts));
    assert.equal(pfVal(r.remote.out, "predeploy_probe_dump_rc"), "skipped");
    assert.ok(!r.remote.calls.includes("compose"), "unknown busy state: no dump");
    assert.notEqual(r.status, 0);
    assert.match(r.out, /^predeploy_preflight_complete=no$/m);
  }
});

test("BRA-349 A6: the preflight directory is absent, dir_root_0700, symlink or other; a symlink is never followed", () => {
  const state = (o) => pfVal(pfRun(o).out, "predeploy_dir_state");
  assert.equal(state({ dir: "absent" }), "absent");
  assert.equal(state({ dir: "dir", stat: "root 700" }), "dir_root_0700");
  assert.equal(state({ dir: "dir", stat: "root 755" }), "other");
  assert.equal(state({ dir: "dir", stat: "ubuntu 700" }), "other");
  assert.equal(state({ dir: "symlink", stat: "root 700" }), "symlink");
  assert.equal(state({ dir: "file", stat: "root 700" }), "other");
  // a finding is a complete measurement that says "not ready": complete=yes, ready=no, red (T2)
  const f = pfFull({ dir: "symlink" });
  assert.notEqual(f.status, 0, f.out);
  assert.match(f.out, /^predeploy_dir_state=symlink$/m);
  assert.match(f.out, /^predeploy_preflight_complete=yes$/m);
  assert.match(f.out, /^predeploy_ready=no$/m);
});

test("BRA-349 A7: a missing tool gives tools=missing and the tool's name is never printed", () => {
  const r = pfFull({ stubs: ["sha256sum", "install"] });
  assert.equal(pfVal(r.remote.out, "predeploy_tools"), "missing");
  assert.ok(!/flock/.test(r.remote.out + r.out + r.remote.stderr));
  for (const missing of ["sha256sum", "install"]) assert.equal(pfVal(pfRun({ stubs: ["sha256sum", "flock", "install"].filter((x) => x !== missing) }).out, "predeploy_tools"), "missing", missing);
  assert.equal(pfVal(pfRun({}).out, "predeploy_tools"), "ok");
});

test("BRA-349 A8: free space buckets and the enough rule (>= 3 x measured gz size + 1 GB)", () => {
  const free = (kib) => pfVal(pfRun({ freeKiB: kib, dump: Buffer.from("x\n") }).out, "predeploy_fs_free");
  assert.equal(free(500000), "lt1g");
  assert.equal(free(1048575), "lt1g");
  assert.equal(free(1048576), "1-5g");
  assert.equal(free(5242879), "1-5g");
  assert.equal(free(5242880), "5-20g");
  assert.equal(free(20971519), "5-20g");
  assert.equal(free(20971520), "20g+");
  assert.equal(pfVal(pfRun({ freeKiB: "n/a" }).out, "predeploy_fs_free"), "unknown");
  assert.equal(pfVal(pfRun({ freeKiB: "n/a" }).out, "predeploy_fs_enough"), "unknown");
  // the dump here gzips to about 2 MB: three times that is about 5.9 MiB on top of 1 GiB
  assert.equal(pfVal(pfRun({ freeKiB: 1048576 + 5000 }).out, "predeploy_fs_enough"), "no");
  assert.equal(pfVal(pfRun({ freeKiB: 1048576 + 7000 }).out, "predeploy_fs_enough"), "yes");
  assert.equal(pfVal(pfRun({ freeKiB: 500000 }).out, "predeploy_fs_enough"), "no");
  // low space is a finding: the measurement is still complete, but not ready and red
  const low = pfFull({ freeKiB: 500000 });
  assert.notEqual(low.status, 0, low.out);
  assert.match(low.out, /^predeploy_fs_enough=no$/m);
  assert.match(low.out, /^predeploy_preflight_complete=yes$/m);
  assert.match(low.out, /^predeploy_ready=no$/m);
});

test("BRA-349 A9: seconds are bucketed against the 600 s limit", () => {
  const sec = (e) => pfVal(pfRun({ elapsed: e }).out, "predeploy_probe_seconds");
  assert.equal(sec(0), "0-30");
  assert.equal(sec(29), "0-30");
  assert.equal(sec(30), "30-120");
  assert.equal(sec(119), "30-120");
  assert.equal(sec(120), "120-300");
  assert.equal(sec(299), "120-300");
  assert.equal(sec(300), "300-540");
  assert.equal(sec(539), "300-540");
  assert.equal(sec(540), "540+");
  assert.equal(sec(1200), "540+");
});

test("BRA-349 A10: the postgres kernel OOM counter: unchanged 0, raised 1+, unreadable unknown (not complete, red)", () => {
  assert.equal(pfVal(pfRun({}).out, "predeploy_probe_pg_oom_delta"), "0");
  assert.equal(pfVal(pfRun({ oomBefore: 3 }).out, "predeploy_probe_pg_oom_delta"), "0");
  const up = pfFull({ oomBefore: 3, oomBump: 2 });
  assert.equal(pfVal(up.remote.out, "predeploy_probe_pg_oom_delta"), "1+");
  assert.notEqual(up.status, 0, up.out); // a raised counter is a finding: the readout is complete, but ready=no and red
  assert.match(up.out, /^predeploy_probe_pg_oom_delta=1\+$/m);
  assert.match(up.out, /^predeploy_preflight_complete=yes$/m);
  assert.match(up.out, /^predeploy_ready=no$/m);
  // the counter cannot be read before/after although the cgroup is there: unknown, not complete, red (the dump ran)
  const none = pfFull({ events: false });
  assert.equal(pfVal(none.remote.out, "predeploy_probe_pg_oom_delta"), "unknown");
  assert.equal(pfVal(none.remote.out, "predeploy_probe_dump_rc"), "0");
  assert.notEqual(none.status, 0);
  assert.match(none.out, /^predeploy_preflight_complete=no$/m);
  // no cgroup at all: the memory room is unknown, so no dump (T3)
  const nocg = pfFull({ cgroup: false });
  assert.equal(pfVal(nocg.remote.out, "predeploy_pg_mem_room"), "unknown");
  assert.equal(pfVal(nocg.remote.out, "predeploy_probe_pg_oom_delta"), "skipped");
  assert.ok(!nocg.remote.calls.includes("compose"));
  assert.notEqual(nocg.status, 0);
  assert.match(nocg.out, /^predeploy_preflight_complete=no$/m);
});

test("BRA-349 A11: hostile data never reaches the output: e-mails, paths and long numbers in the dump, in docker top and in the filter's raw input", () => {
  const secrets = ["victim@example.com", "123456789012345678", "/opt/braavolabs/app/.env", "Jane Doe"];
  const dump = Buffer.from(secrets.join(" ").concat("\n").repeat(5000));
  const r = pfFull({ dump, top: `PID COMMAND\n1 sh\n${secrets.join(" ")}\n` });
  for (const s of secrets) assert.ok(!r.out.includes(s) && !r.remote.out.includes(s) && !r.remote.stderr.includes(s), `leaked: ${s}`);
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, /^predeploy_[a-z_0-9]+=[0-9a-z+_-]+$/, l);
  const good = pfRun({}).out;
  const f = pfFilter(`${good}victim@example.com\nuser_email=victim@example.com\n123456789012345678\n/opt/braavolabs/app/.env\n`);
  assert.equal(f.status, 0, f.out);
  for (const s of secrets) assert.ok(!f.out.includes(s));
  assert.doesNotMatch(f.out, /user_email/);
  const setv = (label, v) => good.split("\n").map((l) => (l.startsWith(`${label}=`) ? `${label}=${v}` : l)).join("\n");
  for (const [label, bad] of [["predeploy_probe_gz_size", "123456789"], ["predeploy_probe_dump_rc", "victim@example.com"], ["predeploy_dir_state", "/opt/braavolabs"], ["predeploy_fs_free", "20g+;rm"], ["predeploy_tools", "flock"], ["predeploy_backup_loop_busy", "maybe"]]) {
    const x = pfFilter(setv(label, bad));
    redOut2(x);
    assert.match(x.out, new RegExp(`^${label}=REJECTED$`, "m"), label);
    assert.ok(!x.out.includes(bad), `${label}: value not printed`);
  }
});

function redOut2(f) {
  assert.notEqual(f.status, 0, f.out);
  assert.match(f.out, /^predeploy_preflight_complete=no$/m);
  assert.doesNotMatch(f.out, /complete=yes/);
}

test("BRA-349 A12: filter rules: a missing label, a duplicated label, a foreign predeploy_* name, a faked complete line and an empty readout are all red", () => {
  const good = pfRun({}).out;
  for (const k of PF_LABELS) {
    const f = pfFilter(good.split("\n").filter((l) => !l.startsWith(`${k}=`)).join("\n"));
    redOut2(f);
    assert.match(f.out, new RegExp(`^${k}=REJECTED$`, "m"), k);
  }
  const dup = pfFilter(`${good}predeploy_tools=missing\n`);
  redOut2(dup);
  assert.match(dup.out, /^predeploy_tools=REJECTED$/m);
  assert.doesNotMatch(dup.out, /^predeploy_tools=(ok|missing)$/m);
  for (const bad of ["predeploy_evil=1", "predeploy_probe_gz_sizex=1k-1m", "predeploy_preflight_complete=yes", "predeploy_ready=yes"]) {
    const f = pfFilter(`${good}${bad}\n`);
    redOut2(f);
    assert.match(f.out, /^predeploy_unexpected_label=REJECTED$/m, bad);
    assert.doesNotMatch(f.out, /evil|sizex/);
  }
  redOut2(pfFilter(""));
  const ok = pfFilter(`${good}reverify_x=1\nusers_total=5\n`);
  assert.equal(ok.status, 0, ok.out);
});

test("BRA-349 A12b: the runner filter alone decides red vs green per value: failures and unknowns are red, findings are green", () => {
  const good = pfRun({}).out;
  const set = (label, v) => good.split("\n").map((l) => (l.startsWith(`${label}=`) ? `${label}=${v}` : l)).join("\n");
  const red = [["predeploy_probe_dump_rc", "other"], ["predeploy_probe_dump_rc", "124"], ["predeploy_probe_dump_rc", "137"], ["predeploy_probe_dump_rc", "skipped"], ["predeploy_probe_gzip_rc", "other"], ["predeploy_probe_gz_size", "lt1k"], ["predeploy_probe_gz_size", "unknown"], ["predeploy_probe_seconds", "unknown"], ["predeploy_probe_pg_oom_delta", "unknown"], ["predeploy_dir_state", "skipped"], ["predeploy_fs_free", "unknown"], ["predeploy_fs_enough", "unknown"], ["predeploy_tools", "skipped"], ["predeploy_docker_dashdash", "unknown"], ["predeploy_backup_loop_busy", "yes"], ["predeploy_backup_loop_busy", "unknown"], ["predeploy_pg_mem_room", "low"], ["predeploy_pg_mem_room", "unknown"], ["predeploy_pg_mem_room", "skipped"], ["predeploy_deploy_busy", "yes"], ["predeploy_deploy_busy", "unknown"]];
  for (const [l, v] of red) {
    const f = pfFilter(set(l, v));
    redOut2(f);
    assert.match(f.out, new RegExp(`^${l}=${v.replace("+", "\\+")}$`, "m"), `${l}=${v}`); // a valid word is printed as it is
  }
  const green = [["predeploy_probe_pg_oom_delta", "1+"], ["predeploy_dir_state", "symlink"], ["predeploy_dir_state", "other"], ["predeploy_dir_state", "absent"], ["predeploy_fs_enough", "no"], ["predeploy_tools", "missing"], ["predeploy_docker_dashdash", "fail"], ["predeploy_probe_seconds", "540+"], ["predeploy_probe_gz_size", "500m+"]];
  for (const [l, v] of green) {
    const f = pfFilter(set(l, v));
    assert.match(f.out, /^predeploy_preflight_complete=yes$/m, `${l}=${v}`);
    if (["predeploy_dir_state=absent", "predeploy_probe_gz_size=500m+"].includes(`${l}=${v}`)) {
      assert.equal(f.status, 0, `${l}=${v}: ${f.out}`);
      assert.match(f.out, /^predeploy_ready=yes$/m);
    } else {
      assert.notEqual(f.status, 0, `${l}=${v} is a finding: not ready, red`);
      assert.match(f.out, /^predeploy_ready=no$/m, `${l}=${v}`);
    }
  }
});

test("BRA-349 A13: predeploy_docker_dashdash: ok when `docker image inspect -- <running api image id>` succeeds, fail when it does not, unknown without a container or id; the id is never printed", () => {
  const id = `sha256:${"c".repeat(64)}`;
  const ok = pfFull({});
  assert.equal(pfVal(ok.remote.out, "predeploy_docker_dashdash"), "ok");
  assert.match(ok.remote.calls, new RegExp(`^image inspect -- ${id}$`, "m"));
  assert.equal(ok.remote.bad, false);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /^predeploy_docker_dashdash=ok$/m);
  // docker refusing the `--` form (or the image) is a finding: printed, the readout itself stays complete
  const fail = pfFull({ imageRc: 1 });
  assert.equal(pfVal(fail.remote.out, "predeploy_docker_dashdash"), "fail");
  assert.notEqual(fail.status, 0, fail.out); // a finding: complete, but ready=no and red (T2)
  assert.match(fail.out, /^predeploy_ready=no$/m);
  assert.match(fail.out, /^predeploy_docker_dashdash=fail$/m);
  assert.match(fail.out, /^predeploy_preflight_complete=yes$/m);
  // no (single) api container, or no usable image id: unknown, not complete, red; docker image inspect is not even called without an id
  for (const opts of [{ names: ["aicos-postgres", "aicos-backup"] }, { names: ["aicos-postgres", "aicos-backup", "aicos-api", "aicos-api-2"] }, { imageId: "" }, { imageId: "not an id; rm" }, { imageId: "sha256:zz" }]) {
    const r = pfFull(opts);
    assert.equal(pfVal(r.remote.out, "predeploy_docker_dashdash"), "unknown", JSON.stringify(opts));
    assert.ok(!r.remote.calls.includes("image inspect"), JSON.stringify(opts));
    assert.notEqual(r.status, 0, r.out);
    assert.match(r.out, /^predeploy_preflight_complete=no$/m);
  }
  // neither the id nor the image name reaches any output
  for (const r of [ok, fail]) assert.ok(!r.out.includes("cccc") && !r.remote.out.includes("cccc") && !r.remote.stderr.includes("cccc"));
  // the filter accepts only its three words (and skipped, when the nightly backup runs)
  const good = pfRun({}).out;
  for (const bad of ["yes", "OK", "ok; echo hi", "sha256:cccc"]) {
    const f = pfFilter(good.split("\n").map((l) => (l.startsWith("predeploy_docker_dashdash=") ? `predeploy_docker_dashdash=${bad}` : l)).join("\n"));
    redOut2(f);
    assert.match(f.out, /^predeploy_docker_dashdash=REJECTED$/m, bad);
    assert.doesNotMatch(f.out, /echo hi|cccc/);
  }
  assert.equal(pfVal(pfRun({ top: topReal([1, "sh"], [5, "pg_dump"]) }).out, "predeploy_docker_dashdash"), "skipped");
});

// ======================= PR #430 r2: T1-T6 =======================
const PF_SKIP_ALL = ["predeploy_probe_dump_rc", "predeploy_probe_gzip_rc", "predeploy_probe_gz_size", "predeploy_probe_seconds", "predeploy_probe_pg_oom_delta", "predeploy_dir_state", "predeploy_fs_free", "predeploy_fs_enough", "predeploy_tools", "predeploy_docker_dashdash"];
const noDump = (r, why) => {
  assert.ok(!r.remote.calls.includes("compose"), `${why}: no dump was started`);
  assert.equal(pfVal(r.remote.out, "predeploy_probe_dump_rc"), "skipped", why);
  assert.notEqual(r.status, 0, why);
  assert.match(r.out, /^predeploy_preflight_complete=no$/m, why);
  assert.match(r.out, /^predeploy_ready=no$/m, why);
};

test("BRA-349 r2 T1: the nightly-backup check asks docker for `-eo pid,comm` (docker refuses a list without pid) and a healthy host is measured", () => {
  const r = pfFull({});
  assert.match(r.remote.calls, /^top aicos-backup -eo pid,comm$/m);
  assert.doesNotMatch(r.remote.calls, /-eo comm$/m);
  assert.equal(pfVal(r.remote.out, "predeploy_backup_loop_busy"), "no");
  assert.equal(pfVal(r.remote.out, "predeploy_probe_dump_rc"), "0");
  assert.equal(r.status, 0, r.out);
  // the fake docker is as strict as the real one: the old form is an error, never output
  assert.equal(r.remote.bad, false);
});

test("BRA-349 r2 T1b: `no` needs a real answer: header, mapped columns and at least one process row; every odd shape is unknown, never no", () => {
  const rows = (...r) => topReal(...r);
  const cases = [
    ["only shell processes", rows([1, "sh"], [7, "sleep"]), "no"],
    ["pg_dump", rows([1, "sh"], [9, "pg_dump"]), "yes"],
    ["/usr/bin/pg_dump", rows([1, "sh"], [9, "/usr/bin/pg_dump"]), "yes"],
    ["pg_dump with trailing blank and CR", "PID                 COMMAND\r\n1                   sh\r\n9                   pg_dump \r\n", "yes"],
    ["shell with trailing blank and CR, no pg_dump", "PID                 COMMAND\r\n1                   sh \r\n7                   sleep\r\n", "no"],
    ["columns mapped by the header (COMMAND first): pg_dump", "COMMAND PID\nsh 1\npg_dump 9\n", "yes"],
    ["columns mapped by the header (COMMAND first): shell only", "COMMAND PID\nsh 1\nsleep 7\n", "no"],
    ["look-alikes are not pg_dump", rows([1, "pg_dumpall"], [2, "xpg_dump"], [3, "pg_dump_x"], [4, "pg_restore"], [5, "/usr/bin/xpg_dump"]), "no"],
    ["empty output", "", "unknown"],
    ["blank lines only", "\n\n", "unknown"],
    ["no header (rows only)", "sh\nsleep\n", "unknown"],
    ["no header (pid and command rows only, 1 sh / 7 sleep)", "1 sh\n7 sleep\n", "unknown"],
    ["the old, refused shape (COMMAND header only)", "COMMAND\nsh\nsleep\n", "unknown"],
    ["header only, no process row", "PID                 COMMAND\n", "unknown"],
    ["unexpected extra column", "PID COMMAND ARGS\n1 sh -c x\n", "unknown"],
    ["a non-numeric pid", "PID COMMAND\nabc sh\n", "unknown"],
    ["a row with one field", "PID COMMAND\n1\n", "unknown"],
    ["a command name with a blank", "PID COMMAND\n1 sh\n2 tmux: server\n", "unknown"],
  ];
  for (const [name, top, want] of cases) {
    const r = pfFull({ top });
    assert.equal(pfVal(r.remote.out, "predeploy_backup_loop_busy"), want, name);
    if (want === "no") {
      assert.ok(r.remote.calls.includes("compose"), `${name}: dump runs`);
      assert.equal(r.status, 0, `${name}: ${r.out}`);
    } else {
      noDump(r, name);
    }
  }
  // docker failing (even with plausible output on stdout) is unknown
  const err = pfFull({ top: rows([1, "sh"]), topRc: 1 });
  assert.equal(pfVal(err.remote.out, "predeploy_backup_loop_busy"), "unknown");
  noDump(err, "docker top failed");
});

test("BRA-349 r2 T2: predeploy_ready is the runner's last line: yes only when the step would pass on everything measured; ready=no is red; complete keeps its meaning", () => {
  const good = pfRun({}).out;
  const set = (label, v) => good.split("\n").map((l) => (l.startsWith(`${label}=`) ? `${label}=${v}` : l)).join("\n");
  const base = pfFilter(good);
  assert.equal(base.status, 0, base.out);
  assert.equal(base.out.split("\n").filter(Boolean).at(-1), "predeploy_ready=yes");
  assert.equal(base.out.split("\n").filter(Boolean).at(-2), "predeploy_preflight_complete=yes");
  assert.equal((base.out.match(/^predeploy_ready=/gm) || []).length, 1);
  for (const v of ["absent", "dir_root_0700"]) {
    const f = pfFilter(set("predeploy_dir_state", v));
    assert.equal(f.status, 0, f.out);
    assert.match(f.out, /^predeploy_ready=yes$/m, v);
  }
  // each blocker alone: the measurement is complete, but not ready and red
  for (const [l, v] of [["predeploy_dir_state", "symlink"], ["predeploy_dir_state", "other"], ["predeploy_tools", "missing"], ["predeploy_fs_enough", "no"], ["predeploy_probe_pg_oom_delta", "1+"], ["predeploy_probe_seconds", "540+"], ["predeploy_docker_dashdash", "fail"]]) {
    const f = pfFilter(set(l, v));
    assert.notEqual(f.status, 0, `${l}=${v}: ${f.out}`);
    assert.match(f.out, /^predeploy_preflight_complete=yes$/m, `${l}=${v}: complete keeps its meaning`);
    assert.match(f.out, /^predeploy_ready=no$/m, `${l}=${v}`);
    assert.equal(f.out.split("\n").filter(Boolean).at(-1), "predeploy_ready=no");
  }
  // incomplete: ready is no too
  for (const [l, v] of [["predeploy_probe_gz_size", "unknown"], ["predeploy_probe_dump_rc", "other"], ["predeploy_pg_mem_room", "low"], ["predeploy_deploy_busy", "yes"]]) {
    const f = pfFilter(set(l, v));
    redOut2(f);
    assert.match(f.out, /^predeploy_ready=no$/m, `${l}=${v}`);
  }
  assert.match(pfFilter("").out, /^predeploy_ready=no$/m);
  // the remote side cannot write it
  assert.doesNotMatch(pfRemote(), /predeploy_ready/);
});

test("BRA-349 r2 T3: the memory room of the postgres container is read BEFORE the dump: anon (not page cache) >= 70% of memory.max is low; no limit or unreadable is unknown; low/unknown: no dump, red", () => {
  const room = (o) => pfFull(o);
  const ok = room({ memMax: "1000000", memAnon: 699999 });
  assert.equal(pfVal(ok.remote.out, "predeploy_pg_mem_room"), "ok");
  assert.equal(ok.status, 0, ok.out);
  assert.ok(ok.remote.calls.includes("compose"));
  assert.match(ok.out, /^predeploy_pg_mem_room=ok$/m);
  // page cache (the fixture's `file` is 5 GB) and anon_thp do not count
  assert.equal(pfVal(room({}).remote.out, "predeploy_pg_mem_room"), "ok");
  for (const [name, o] of [
    ["exactly 70%", { memMax: "1000000", memAnon: 700000 }],
    ["above 70%", { memMax: "1073741824", memAnon: 900_000_000 }],
  ]) {
    const r = room(o);
    assert.equal(pfVal(r.remote.out, "predeploy_pg_mem_room"), "low", name);
    noDump(r, name);
    for (const k of PF_SKIP_ALL) assert.equal(pfVal(r.remote.out, k), "skipped", `${name}: ${k}`);
    assert.equal(pfVal(r.remote.out, "predeploy_backup_loop_busy"), "no");
    assert.equal(pfVal(r.remote.out, "predeploy_deploy_busy"), "no");
    assert.match(r.out, /^predeploy_pg_mem_room=low$/m);
  }
  for (const [name, o] of [
    ["no limit (max)", { memMax: "max" }],
    ["empty memory.max", { memMax: "" }],
    ["garbage memory.max", { memMax: "lots" }],
    ["zero limit", { memMax: "0" }],
    ["an enormous number", { memMax: "9".repeat(20) }],
    ["no anon line", { memStat: "file 5000000000\nkernel 12\n" }],
    ["garbage anon", { memStat: "anon many\n" }],
    ["no cgroup", { cgroup: false }],
    ["no postgres container", { names: ["aicos-backup", "aicos-api"] }],
    ["two postgres containers", { names: ["aicos-postgres", "aicos-postgres-2", "aicos-backup", "aicos-api"] }],
  ]) {
    const r = room(o);
    assert.equal(pfVal(r.remote.out, "predeploy_pg_mem_room"), "unknown", name);
    noDump(r, name);
    assert.match(r.out, /^predeploy_pg_mem_room=unknown$/m, name);
    assert.ok(!/\d{6,}/.test(r.out), `${name}: no number is printed`);
  }
  // the room is only read when the other two gates pass; the gate order does not hide what was measured
  const busy = room({ top: topReal([1, "sh"], [9, "pg_dump"]) });
  assert.equal(pfVal(busy.remote.out, "predeploy_pg_mem_room"), "skipped");
  assert.match(busy.out, /^predeploy_pg_mem_room=skipped$/m);
  // the header no longer says the dump has the same load as the nightly backup
  const header = workflow.split("\non:")[0];
  assert.doesNotMatch(header, /the same load as the nightly backup/);
  assert.match(header, /postgres container/);
});

test("BRA-349 r2 T4: a running deploy script (sudo bash -s -- --remote ...) blocks the dump; the check only reads the process list and never touches the lock file", () => {
  const deploy = "sudo bash -s -- --remote 0123456789abcdef sha256:aaaa sha256:bbbb /opt/braavolabs /tmp/incoming\n";
  const cases = [
    ["sudo-wrapped deploy", `${PS_NORMAL}${deploy}`, "yes"],
    ["deploy bash itself", `${PS_NORMAL}bash -s -- --remote 0123456789abcdef x y z w\n`, "yes"],
    ["no deploy (the probe's own `bash -s` is not one)", PS_NORMAL, "no"],
    ["look-alike: a lone --remote elsewhere", `${PS_NORMAL}rsync --remote-option x\nssh -s -- --remote host\n`, "no"],
  ];
  for (const [name, ps, want] of cases) {
    const r = pfFull({ ps });
    assert.equal(pfVal(r.remote.out, "predeploy_deploy_busy"), want, name);
    assert.match(r.out, new RegExp(`^predeploy_deploy_busy=${want}$`, "m"), name);
    if (want === "yes") {
      noDump(r, name);
      assert.equal(pfVal(r.remote.out, "predeploy_backup_loop_busy"), "no", name);
      for (const k of PF_SKIP_ALL) assert.equal(pfVal(r.remote.out, k), "skipped", `${name}: ${k}`);
    } else {
      assert.equal(r.status, 0, `${name}: ${r.out}`);
      assert.ok(r.remote.calls.includes("compose"), name);
    }
  }
  // not readable or not a real list: unknown, no dump
  for (const [name, o] of [["ps fails", { ps: PS_NORMAL, psRc: 1 }], ["ps prints nothing", { ps: "" }], ["ps prints blank lines", { ps: "\n\n" }]]) {
    const r = pfFull(o);
    assert.equal(pfVal(r.remote.out, "predeploy_deploy_busy"), "unknown", name);
    noDump(r, name);
  }
  // no flock (the lock is never taken, not even for a moment) and nothing is read from the lock file
  const ok = pfRun({});
  assert.ok(!ok.all.some((l) => /^(flock|sudo -n flock)( |$)/.test(l)), "flock is never run");
  assert.doesNotMatch(pfRemote().split("\n").filter((l) => !l.trim().startsWith("#")).join("\n"), /deploy\.lock|flock -|exec 9>/);
  // hostile process arguments never reach the output
  const hostile = pfFull({ ps: `${PS_NORMAL}${deploy}victim@example.com 123456789012345678\n` });
  assert.ok(!hostile.out.includes("victim") && !hostile.remote.out.includes("victim") && !hostile.remote.combined.includes("0123456789abcdef"));
  for (const l of hostile.out.split("\n").filter(Boolean)) assert.match(l, /^predeploy_[a-z_0-9]+=[0-9a-z+_-]+$/, l);
  // the header keeps the race and the rule
  const header = workflow.split("\non:")[0];
  assert.match(header, /race/);
  assert.match(header, /never started during a run|no deploy is started during a run/);
});

test("BRA-349 r2 T5: 1024 bytes is lt1k like the deploy step; tools and the directory are looked at as root; header states the differences", () => {
  for (const [target, want] of [[1023, "lt1k"], [1024, "lt1k"], [1025, "1k-1m"]]) {
    // random bytes do not compress: find a payload whose gzip is exactly `target` bytes
    let buf = null;
    for (let n = target - 30; n < target; n++) { const b = randomBytes(n); const g = spawnSync("gzip", ["-c"], { input: b }).stdout.length; if (g === target) { buf = b; break; } }
    assert.ok(buf, `a payload that gzips to ${target} bytes`);
    const r = pfFull({ dump: buf });
    assert.equal(pfVal(r.remote.out, "predeploy_probe_gz_size"), want, String(target));
  }
  // tools: looked up as root (sudo -n sh -c 'command -v ...'), so root's PATH decides
  const r = pfRun({});
  assert.ok(r.all.some((l) => /^sudo -n sh -c /.test(l)), r.all.join("\n"));
  assert.equal(pfVal(r.out, "predeploy_tools"), "ok");
  assert.equal(pfVal(pfRun({ stubs: ["sha256sum", "install"] }).out, "predeploy_tools"), "missing");
  // the directory is examined with sudo -n (test and stat), so a parent closed to the SSH user does not read as absent
  assert.ok(r.all.some((l) => /^sudo -n test /.test(l)));
  assert.ok(r.all.some((l) => /^sudo -n stat /.test(l)));
  const absent = pfRun({ dir: "absent" });
  assert.equal(pfVal(absent.out, "predeploy_dir_state"), "absent");
  const closed = pfRun({ dir: "absent", sudoFailTest: true });
  assert.equal(pfVal(closed.out, "predeploy_dir_state"), "other", "when even root's test fails, the state is not claimed absent");
  const header = workflow.split("\non:")[0];
  assert.match(header, /tools .*root|root.*tools/i);
  assert.match(header, /other .*(not a directory|file).*(not .*ready|NOT ready)|other[\s\S]{0,200}NOT ready/i);
  assert.match(header, /not the deploy step's rule|NOT the deploy step's rule|stricter estimate/);
  assert.match(header, /image pull/i);
  assert.match(header, /merged with #307|#307/);
  assert.match(header, /unknown totals do not make the readout incomplete|unknown total/i);
});

test("BRA-349 r2 T6a/b: an unreadable start time is unknown (not 540+); an OOM counter that went down is unknown (not 0)", () => {
  for (const bad of ["", "garbage", "-5", "18000000000000000000000", "12 34"]) {
    const r = pfFull({ dateFirst: bad });
    assert.equal(pfVal(r.remote.out, "predeploy_probe_seconds"), "unknown", JSON.stringify(bad));
    assert.notEqual(r.status, 0, JSON.stringify(bad));
    assert.match(r.out, /^predeploy_preflight_complete=no$/m, JSON.stringify(bad));
    assert.match(r.out, /^predeploy_ready=no$/m);
  }
  const down = pfFull({ oomBefore: 5, oomBump: -2 });
  assert.equal(pfVal(down.remote.out, "predeploy_probe_pg_oom_delta"), "unknown");
  assert.notEqual(down.status, 0);
  assert.match(down.out, /^predeploy_preflight_complete=no$/m);
  assert.equal(pfVal(pfRun({ oomBefore: 5 }).out, "predeploy_probe_pg_oom_delta"), "0");
});

// Every call a fake binary saw must be in the read-only set.
const pfViolations = (r) => r.all.filter((l) => {
  if (/^sudo -n (docker|test|stat|sh|ps|df)( |$)/.test(l)) return false;
  if (/^docker (ps|top|inspect|image inspect)( |$)/.test(l)) return false;
  if (/^docker compose .* exec /.test(l)) return false;
  if (/^(date|df|stat|ps) /.test(l) || /^(date|df|stat|ps)$/.test(l)) return false;
  return true;
});

test("BRA-349 r2 T6c: the remote script only ever calls the read-only set; any write-capable call is caught (and the check itself is proven on mutated scripts)", () => {
  for (const o of [{}, { dir: "absent" }, { dir: "symlink" }, { top: topReal([1, "sh"], [9, "pg_dump"]) }, { ps: `${PS_NORMAL}sudo bash -s -- --remote a b c d e\n` }, { memMax: "max" }]) {
    const r = pfRun(o);
    assert.deepEqual(pfViolations(r), [], JSON.stringify(o));
    assert.equal(r.treeChanged, false, `${JSON.stringify(o)}: nothing was created anywhere in the sandbox`);
    assert.equal(r.after, r.before);
  }
  const base = pfRemote();
  const mutate = (extra) => base.replace('dir="$app_root/predeploy-backups"\n', `${extra}\ndir="$app_root/predeploy-backups"\n`);
  const bad = [
    'install -d -m 0700 "$app_root/predeploy-backups"',
    'sudo -n install -d -m 0700 "$app_root/predeploy-backups"',
    'ln -s /dev/null "$app_root/x"',
    'mkdir "$app_root/x"',
    'touch "$app_root/x"',
    'rm -f "$app_root/x"',
    'mv "$app_root/a" "$app_root/b"',
    'cp "$app_root/a" "$app_root/b"',
    'echo hi | tee "$app_root/x"',
    'sudo -n docker rm x',
    'sudo -n docker exec x true',
    'sudo -n docker restart x',
    'sudo -n docker compose -p env restart postgres >/dev/null',
  ];
  for (const extra of bad) {
    const m = mutate(extra);
    assert.ok(m !== base, extra);
    const r = pfRun({ script: m });
    assert.ok(pfViolations(r).length > 0 || r.bad || r.treeChanged, `not caught: ${extra}`);
  }
  // writing through a redirection inside the sandbox is caught by the tree comparison
  const redir = pfRun({ script: mutate('echo x > "$PWD/leak.txt"') });
  assert.equal(redir.treeChanged, true);
});

test("BRA-349 r2 T6d: no command of the remote script leaves stderr unsilenced: every fake binary writes a marker to stderr and the combined output never has it (proven on mutated scripts)", () => {
  for (const o of [{}, { dir: "absent" }, { dir: "symlink" }, { dir: "file" }, { top: topReal([1, "sh"], [9, "pg_dump"]) }, { top: "", topRc: 1 }, { ps: "" }, { memMax: "max" }, { cgroup: false }, { imageRc: 1 }, { dumpRc: 1 }, { names: ["aicos-postgres"] }, { dateFirst: "" }]) {
    const r = pfRun(o);
    assert.ok(!r.combined.includes(PF_MARK), `stderr leaked for ${JSON.stringify(o)}: ${r.stderr}`);
    assert.equal(r.stderr, "", JSON.stringify(o));
  }
  const base = pfRemote();
  const ins = "sudo -n docker inspect -f '{{.Image}}' \"$api\" 2>/dev/null";
  const insId = "sudo -n docker inspect -f '{{.Id}}' \"$pg\" 2>/dev/null";
  const dashLine = "sudo -n docker image inspect -- \"$1\" >/dev/null 2>&1";
  for (const [name, from, to] of [
    ["image inspect (.Image)", ins, ins.replace(" 2>/dev/null", "")],
    ["inspect (.Id)", insId, insId.replace(" 2>/dev/null", "")],
    ["image inspect --", dashLine, dashLine.replace(" 2>&1", "")],
  ]) {
    assert.ok(base.includes(from), `script has the line: ${name}`);
    const m = base.replace(from, to);
    assert.ok(m !== base);
    const r = pfRun({ script: m });
    assert.ok(r.combined.includes(PF_MARK), `un-silenced ${name} must show the marker`);
  }
});

test("BRA-349 r2 table: unsafe-side rules, each held by a test: unreadable/uncertain new check means NO dump; new lines print only fixed word=bucket; no new unsilenced stderr", () => {
  const cases = [
    ["T1 docker top unreadable", { topRc: 1 }],
    ["T3 memory room unreadable", { memMax: "" }],
    ["T4 process list unreadable", { psRc: 1 }],
  ];
  for (const [name, o] of cases) noDump(pfFull(o), name);
  const r = pfFull({});
  for (const l of r.out.split("\n").filter(Boolean)) assert.match(l, /^predeploy_[a-z_0-9]+=[0-9a-z+_-]+$/, l);
  for (const k of ["predeploy_pg_mem_room", "predeploy_deploy_busy", "predeploy_ready"]) assert.match(r.out, new RegExp(`^${k}=(ok|low|unknown|skipped|yes|no)$`, "m"), k);
  assert.equal(pfRun({}).stderr, "");
});

test("BRA-349 r2 header: states the two verdict lines, the ready rule, the not-measured list and the gates", () => {
  const header = workflow.split("\non:")[0];
  for (const t of ["predeploy_ready", "predeploy_pg_mem_room", "predeploy_deploy_busy", "green job", "NOT measured", "complete", "anon", "memory.max"]) assert.ok(header.includes(t), `header mentions ${t}`);
  assert.match(header, /ready=no.*red|red.*ready=no/s);
  assert.match(header, /container health .*(#324|df1e6392)|#324/);
});

// ======================= BRA-349/355 (C): backup_container_health in backup-health =======================
function bhRun({ names = ["aicos-backup", "aicos-postgres", "aicos-api"], running = "true", health = "healthy", healthRc = 0 } = {}) {
  const d = mkdtempSync(join(tmpdir(), "bh-remote-"));
  try {
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(join(d, "names"), names.join("\n") + "\n");
    writeFileSync(join(d, "health"), health);
    const sh = (n, body) => writeFileSync(join(bin, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    sh("sudo", 'if [ "$1" = -n ]; then shift; fi\nexec "$@"');
    sh("timeout", 'if [ "$1" = -k ]; then shift 2; fi\nshift\nexec "$@"');
    sh("docker", `echo "$*" >> "${d}/docker.log"
case "$1" in
  ps) cat "${d}/names" ;;
  inspect) case "$*" in *State.Running*) echo ${running} ;; *State.Health*) printf '%s\\n' "$(cat "${d}/health")"; exit ${healthRc} ;; *HostConfig.Memory*) echo 0 ;; *) echo "unexpected inspect" >> "${d}/bad.log"; exit 1 ;; esac ;;
  exec|logs|events) exit 0 ;;
  *) echo "unexpected docker call" >> "${d}/bad.log"; exit 1 ;;
esac`);
    const script = backupBlock().split("\n").map((l) => l.replace(/^ {10}/, "")).join("\n");
    const r = spawnSync(realTool("bash"), ["-c", script], { cwd: d, env: { PATH: `${bin}:/usr/bin:/bin` }, encoding: "utf8" });
    return { out: r.stdout, status: r.status, stderr: r.stderr, bad: existsSync(join(d, "bad.log")), calls: existsSync(join(d, "docker.log")) ? readFileSync(join(d, "docker.log"), "utf8") : "" };
  } finally {
    rmSync(d, { recursive: true, force: true });
  }
}

test("BRA-349/355 C1: backup_container_health is one of healthy|unhealthy|starting|none|unknown, from docker inspect's health state only", () => {
  for (const h of ["healthy", "unhealthy", "starting", "none"]) {
    const r = bhRun({ health: h });
    assert.equal(r.bad, false);
    assert.equal(pfVal(r.out, "backup_container_health"), h);
    assert.equal((r.out.match(/^backup_container_health=/gm) || []).length, 1);
    assert.match(r.out, /^backup_container_state=running$/m);
    assert.match(r.out, /^host_disk_free_mb=/m);
  }
  // not a known word: never repeated, never healthy
  for (const bad of ["weird; rm -rf /", "HEALTHY", "healthy extra", "", "victim@example.com", "Healthy"]) {
    const r = bhRun({ health: bad });
    assert.equal(pfVal(r.out, "backup_container_health"), "unknown", JSON.stringify(bad));
    assert.ok(!r.out.includes("victim") && !r.out.includes("rm -rf"));
  }
  // docker inspect failing, no backup container, or two of them: unknown, not none and not healthy
  assert.equal(pfVal(bhRun({ health: "healthy", healthRc: 1 }).out, "backup_container_health"), "unknown");
  assert.equal(pfVal(bhRun({ names: ["aicos-postgres"] }).out, "backup_container_health"), "unknown");
  assert.equal(pfVal(bhRun({ names: ["aicos-backup", "aicos-backup-2"] }).out, "backup_container_health"), "unknown");
  // a stopped container still has a health state to report
  assert.equal(pfVal(bhRun({ running: "false", health: "unhealthy" }).out, "backup_container_health"), "unhealthy");
});

test("BRA-349/355 C2: the runner filter passes only the five words for backup_container_health, a missing line is unknown, and the label is last", () => {
  for (const v of ["healthy", "unhealthy", "starting", "none", "unknown"]) assert.match(runBackupFilter(`backup_container_health=${v}\n`), new RegExp(`^backup_container_health=${v}$`, "m"));
  for (const bad of ["healthy2", "HEALTHY", "unavailable", "ok", "healthy; echo hi", ""]) {
    const o = runBackupFilter(`backup_container_health=${bad}\n`);
    assert.match(o, /^backup_container_health=unknown$/m, bad);
    assert.doesNotMatch(o, /echo hi|healthy2|HEALTHY|ok$/m);
  }
  assert.match(runBackupFilter("local_dumps=3\n"), /^backup_container_health=unknown$/m);
  const lines = runBackupFilter("local_dumps=3\n").split("\n").filter(Boolean);
  assert.equal(lines.at(-1).split("=")[0], "backup_container_health");
  assert.equal(lines.length, BH_LABELS.length);
});



// ---- BRA-547 ----
test("BRA-547: env-inventory allowlist carries HEALTH_PROBE_KEY and prints it only as set|empty|unset", () => {
  assert.ok(allowlist().includes("HEALTH_PROBE_KEY"));
  const out = run(["HEALTH_PROBE_KEY=placeholder-health-value", "OFFLINE_MODE=true"].join("\n") + "\n");
  assertShape(out);
  assert.match(out, /^HEALTH_PROBE_KEY=set$/m);
  assert.ok(!out.includes("placeholder-health-value"));
  assert.match(run("HEALTH_PROBE_KEY=\nOFFLINE_MODE=true\n"), /^HEALTH_PROBE_KEY=empty$/m);
  assert.match(run("OFFLINE_MODE=true\n"), /^HEALTH_PROBE_KEY=unset$/m);
});

test("BRA-547: rls-readout null-tenant counts leave the server as a bucket in SQL, never a raw number", () => {
  const sql = rlsSql();
  for (const label of ["runs_null_tenant", "approvals_null_tenant"]) {
    const l = sql.find((x) => x.startsWith(`select '${label}=`));
    assert.ok(l, label);
    assert.match(l, /case when count\(\*\) = 0 then '0' when count\(\*\) < 5 then '1-4' when count\(\*\) < 20 then '5-19' when count\(\*\) < 100 then '20-99' else '100\+' end/);
    assert.doesNotMatch(l, /\|\| count\(\*\) from/);
  }
});

test("BRA-547: runner filter accepts only the five buckets for the null-tenant labels; a raw number prints unavailable", () => {
  for (const label of ["runs_null_tenant", "approvals_null_tenant"]) {
    for (const ok of ["0", "1-4", "5-19", "20-99", "100+"]) assert.equal(lineOf(runRlsFilter(`${label}=${ok}\n`, {}), label)[0], `${label}=${ok}`);
    for (const bad of ["7", "3", "100", "1000", "true", "false", "21-30", "1-5", "0 ", "00", "100++", "-1"]) {
      assert.equal(lineOf(runRlsFilter(`${label}=${bad}\n`, {}), label)[0], `${label}=unavailable`, `${label}=${JSON.stringify(bad)}`);
    }
    assert.equal(lineOf(runRlsFilter("", {}), label)[0], `${label}=unavailable`);
  }
  // other numeric labels are unchanged
  assert.match(runRlsFilter("tables_total=67\n", {}), /^tables_total=67$/m);
});

test("BRA-547: migrations_vs_expected compares the repo directory count with the server finished rows", () => {
  const mig = { a_one: "A", b_two: "B", c_three: "C" };
  const rows = (n) => `migration_rows_finished=${n}\nMIG|a_one|${sha("A")}\n`;
  assert.deepEqual(lineOf(runRlsFilter(rows(3), mig), "migrations_vs_expected"), ["migrations_vs_expected=esit"]);
  assert.deepEqual(lineOf(runRlsFilter(rows(2), mig), "migrations_vs_expected"), ["migrations_vs_expected=eksik"]);
  assert.deepEqual(lineOf(runRlsFilter(rows(4), mig), "migrations_vs_expected"), ["migrations_vs_expected=fazla"]);
  assert.deepEqual(lineOf(runRlsFilter(`MIG|a_one|${sha("A")}\n`, mig), "migrations_vs_expected"), ["migrations_vs_expected=bilinmiyor"]);
  assert.deepEqual(lineOf(runRlsFilter("migration_rows_finished=abc\n", mig), "migrations_vs_expected"), ["migrations_vs_expected=bilinmiyor"]);
  assert.deepEqual(lineOf(runRlsFilter("migration_rows_finished=3\n", {}), "migrations_vs_expected"), ["migrations_vs_expected=bilinmiyor"]);
  // the raw counts stay where they were
  assert.match(runRlsFilter(rows(3), mig), /^migration_rows_finished=3$/m);
});

// The proxy probe runs on the server; the test runs the shipped snippet with stubbed sudo/systemctl.
function runProxy({ images = "", dockerRc = 0, active = [], systemctlRc = null }) {
  const m = workflow.match(/( {10}# BRA-547 proxy begin[\s\S]*?)\n {10}# BRA-547 proxy end/);
  assert.ok(m, "proxy snippet present");
  const dir = mkdtempSync(join(tmpdir(), "proxy-probe-"));
  try {
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin/sudo"), '#!/bin/bash\nif [ "$STUB_DOCKER_RC" != 0 ]; then exit "$STUB_DOCKER_RC"; fi\nprintf "%s" "$STUB_IMAGES"\n');
    writeFileSync(join(dir, "bin/systemctl"), '#!/bin/bash\nif [ -n "$STUB_SYSTEMCTL_RC" ]; then exit "$STUB_SYSTEMCTL_RC"; fi\n[ "$1" = is-active ] || exit 99\nfor a in $STUB_ACTIVE; do [ "$a" = "${@: -1}" ] && exit 0; done\nexit 3\n');
    chmodSync(join(dir, "bin/sudo"), 0o755);
    chmodSync(join(dir, "bin/systemctl"), 0o755);
    const r = spawnSync("bash", ["-c", `set +x; set -u\n${m[1]}`], {
      encoding: "utf8",
      env: { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, STUB_IMAGES: images, STUB_DOCKER_RC: String(dockerRc), STUB_ACTIVE: active.join(" "), STUB_SYSTEMCTL_RC: systemctlRc === null ? "" : String(systemctlRc) },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("BRA-547: proxy line is one fixed word for every branch", () => {
  assert.equal(runProxy({ images: "postgres:16\napi:1\n" }), "proxy=yok\n");
  assert.equal(runProxy({ images: "nginx:1.25\napi:1\n" }), "proxy=nginx\n");
  assert.equal(runProxy({ images: "docker.io/library/caddy:2\n" }), "proxy=caddy\n");
  assert.equal(runProxy({ images: "traefik:v3.1\n" }), "proxy=traefik\n");
  assert.equal(runProxy({ active: ["nginx"] }), "proxy=nginx\n");
  assert.equal(runProxy({ active: ["caddy"] }), "proxy=caddy\n");
  assert.equal(runProxy({ active: ["traefik"] }), "proxy=traefik\n");
  assert.equal(runProxy({ images: "nginx:1\n", active: ["nginx"] }), "proxy=nginx\n");
  assert.equal(runProxy({ images: "nginx:1\n", active: ["caddy"] }), "proxy=birden-fazla\n");
  assert.equal(runProxy({ images: "caddy:2\ntraefik:3\n" }), "proxy=birden-fazla\n");
  assert.equal(runProxy({ dockerRc: 1 }), "proxy=bilinmiyor\n");
  assert.equal(runProxy({ systemctlRc: 127 }), "proxy=bilinmiyor\n");
  assert.equal(runProxy({ systemctlRc: 1 }), "proxy=bilinmiyor\n");
});

test("BRA-547: proxy line never carries an image name or other text; the snippet reads no config file", () => {
  const out = runProxy({ images: "registry.example/secret-team/nginx-private:9.9\nsecret-token\n" });
  assert.equal(out, "proxy=nginx\n");
  const snippet = workflow.match(/ {10}# BRA-547 proxy begin[\s\S]*?# BRA-547 proxy end/)[0];
  assert.doesNotMatch(snippet, /\/etc\/|\bcat\b|\.conf|docker (inspect|exec|logs)/);
  assert.match(snippet, /docker ps --format '\{\{\.Image\}\}' 2>\/dev\/null/);
});
