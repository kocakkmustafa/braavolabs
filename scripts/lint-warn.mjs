#!/usr/bin/env node
// BRA-141: Biome lint + format check in WARNING MODE. Prints the diagnostic counts (they go to the job summary) and exits 0
// whatever the counts are, so existing findings do not turn CI red. It still fails when Biome itself cannot run (no JSON
// summary: crash, bad biome.json), so the step cannot silently stop measuring. Tighten later by lowering LINT_MAX_ERRORS /
// FORMAT_MAX_FILES (unset = report only). Usage: node scripts/lint-warn.mjs
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

function biome(args) {
  const r = spawnSync("pnpm", ["exec", "biome", ...args, "--reporter=json"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  const out = r.stdout ?? "";
  try {
    return JSON.parse(out.slice(out.indexOf("{"))).summary;
  } catch {
    console.error(`::error::biome ${args[0]} produced no JSON summary (exit ${r.status}): ${(r.stderr ?? "").slice(0, 500)}`);
    process.exit(1);
  }
}

const lint = biome(["lint"]);
const fmt = biome(["format"]);
const lines = [
  `Biome lint (warning mode): errors=${lint.errors} warnings=${lint.warnings} infos=${lint.infos} files=${lint.unchanged + lint.changed}`,
  `Biome format (warning mode): files needing format (errors)=${fmt.errors} files=${fmt.unchanged + fmt.changed}`,
];
for (const l of lines) console.log(l);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Lint (warning mode)\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);

const maxLint = process.env.LINT_MAX_ERRORS;
const maxFmt = process.env.FORMAT_MAX_FILES;
let failed = false;
if (maxLint !== undefined && maxLint !== "" && lint.errors > Number(maxLint)) { console.error(`::error::lint errors ${lint.errors} > ${maxLint}`); failed = true; }
if (maxFmt !== undefined && maxFmt !== "" && fmt.errors > Number(maxFmt)) { console.error(`::error::format files ${fmt.errors} > ${maxFmt}`); failed = true; }
process.exit(failed ? 1 : 0);
