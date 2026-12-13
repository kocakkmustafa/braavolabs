#!/usr/bin/env node
// BRA-141: Biome lint + format check in WARNING MODE. Prints the diagnostic counts (they go to the job summary) and exits 0
// whatever the finding counts are, so existing findings do not turn CI red. It still fails (exit 1) when Biome cannot be
// measured: no parsable JSON with a `summary`, or zero files scanned (a broken `files.includes` would otherwise look clean).
// Tighten later by setting LINT_MAX_ERRORS / FORMAT_MAX_FILES (unset = report only).
// Usage: node scripts/lint-warn.mjs
import { spawnSync } from "node:child_process";
import { appendFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

/** Parse biome's `--reporter=json` stdout: whole text first, then the first / last non-empty line. Returns the summary or null. */
export function parseSummary(stdout) {
  const text = String(stdout ?? "");
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  for (const candidate of [text, lines[0], lines[lines.length - 1]]) {
    if (!candidate) continue;
    try {
      const s = JSON.parse(candidate)?.summary;
      if (s && typeof s === "object") return s;
    } catch {
      /* try the next candidate */
    }
  }
  return null;
}

/** Turns two summaries into report lines and the list of problems that must turn CI red. */
export function evaluate(lint, fmt, env = {}) {
  const problems = [];
  const scanned = (s) => (Number(s?.unchanged) || 0) + (Number(s?.changed) || 0);
  for (const [name, s] of [["lint", lint], ["format", fmt]]) {
    if (!s) problems.push(`biome ${name}: no JSON summary`);
    else if (scanned(s) === 0) problems.push(`biome ${name}: 0 files scanned (check biome.json files.includes)`);
  }
  const lines = [
    `Biome lint (warning mode): errors=${lint?.errors} warnings=${lint?.warnings} infos=${lint?.infos} files=${scanned(lint)}`,
    `Biome format (warning mode): files needing format (errors)=${fmt?.errors} files=${scanned(fmt)}`,
  ];
  const num = (v) => (v === undefined || v === "" ? null : Number(v));
  if (num(env.LINT_MAX_ERRORS) !== null && lint?.errors > num(env.LINT_MAX_ERRORS)) problems.push(`lint errors ${lint.errors} > ${env.LINT_MAX_ERRORS}`);
  if (num(env.FORMAT_MAX_FILES) !== null && fmt?.errors > num(env.FORMAT_MAX_FILES)) problems.push(`format files ${fmt.errors} > ${env.FORMAT_MAX_FILES}`);
  return { lines, problems };
}

function biome(args) {
  const r = spawnSync("pnpm", ["exec", "biome", ...args, "--reporter=json"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const summary = parseSummary(r.stdout);
  if (!summary) console.error(`biome ${args[0]} gave no usable JSON summary (exit ${r.status}): ${(r.stderr ?? "").slice(0, 500)}`);
  return summary;
}

function isMain() {
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMain()) {
  const { lines, problems } = evaluate(biome(["lint"]), biome(["format"]), process.env);
  for (const l of lines) console.log(l);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Lint (warning mode)\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);
  }
  for (const p of problems) console.error(`::error::${p}`);
  process.exit(problems.length ? 1 : 0);
}
