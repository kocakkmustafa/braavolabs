// BRA-069. Check the denominator independently of what Vitest happened to load.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

export function sourceFiles(workspace, paths) {
  const root = workspace === "ui" ? /^(?:(?:app|components|lib|i18n)\/|[^/]+\.ts$)/ : /^src\//;
  return paths.filter(file => root.test(file) && /\.tsx?$/.test(file)
    && !/(?:^|\/)__tests__\/|\.(?:test|spec|d)\.tsx?$/.test(file));
}

export function coverageRow(workspace, files, report) {
  const { total, ...byFile } = report;
  if (!files.length || files.length !== Object.keys(byFile).length || files.some(file => !Object.hasOwn(byFile, file))) {
    throw new Error(`${workspace}: coverage files differ from the tracked source set`);
  }
  // Vitest 3 can report synthetic branch/function hits for untouched files.
  // Verify all totals, but publish only lines and the zero-hit file count.
  for (const metric of ["lines", "statements", "functions", "branches"]) {
    let hits = 0;
    let size = 0;
    for (const file of files) {
      const data = byFile[file][metric];
      if (!Number.isSafeInteger(data?.total) || !Number.isSafeInteger(data?.covered)
        || data.covered < 0 || data.covered > data.total) {
        throw new Error(`${file}: invalid ${metric} coverage`);
      }
      hits += data.covered;
      size += data.total;
    }
    if (!size || total[metric]?.covered !== hits || total[metric]?.total !== size) {
      throw new Error(`${workspace}: missing or inconsistent ${metric} totals`);
    }
  }
  const untouched = files.filter(file => byFile[file].lines.total > 0 && byFile[file].lines.covered === 0).length;
  const { covered, total: lines } = total.lines;
  const pct = (Math.trunc(10000 * covered / lines) / 100).toFixed(2);
  return `| ${workspace} | ${files.length} | ${untouched} | ${covered} / ${lines} | ${pct}% |`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const workspaces = execFileSync("git", ["ls-files", "-z", "--", "packages/*/package.json"], { encoding: "utf8" })
    .split("\0").filter(path => /^packages\/[^/]+\/package\.json$/.test(path))
    .filter(path => JSON.parse(readFileSync(path, "utf8")).scripts?.test)
    .map(path => path.split("/")[1]);
  if (!workspaces.length) throw new Error("No test workspaces found");
  const rows = workspaces.map(workspace => {
    const cwd = resolve("packages", workspace);
    const paths = execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8" }).split("\0");
    const files = sourceFiles(workspace, paths).map(file => resolve(cwd, file));
    const report = JSON.parse(readFileSync(resolve(cwd, "coverage/coverage-summary.json"), "utf8"));
    return coverageRow(workspace, files, report);
  });
  console.log("### Vitest coverage\n\n| Package | Files | Zero-hit files | Covered / total lines | Lines |");
  console.log("|---|---:|---:|---:|---:|");
  console.log(rows.join("\n"));
}
