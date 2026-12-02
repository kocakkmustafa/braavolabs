/**
 * BRA-217 static guard: a NEW code path that writes `agent` rows must go through the tool policy or be listed here
 * with a reason. Without this the validator is one more decorative layer: the next route added to the codebase
 * would silently bypass it (that is how the original hole opened).
 *
 * Mechanical rule per file (comments stripped): the number of policy calls (guardAgentTools / filterAgentTools /
 * assertSystemToolsRegistered) must be >= the number of `agent.create|createMany|update|updateMany|upsert` sites.
 * Allow-listed files must not write a `tools` field at all (checked, not trusted).
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SRC = join(__dirname, "..", "..", "..");

function code(file: string): string {
  return readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}
function walk(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e === "__tests__" || e === "node_modules") continue;
      walk(p, out);
    } else if (e.endsWith(".ts") && !e.endsWith(".test.ts")) out.push(p);
  }
  return out;
}

const WRITE = /\bagent\.(create|createMany|update|updateMany|upsert)\s*\(/g;
const POLICY = /\b(guardAgentTools|filterAgentTools|assertSystemToolsRegistered)\s*\(/g;
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

/** Files that write agent rows WITHOUT a tools field. Each entry states why it needs no policy call. */
const NO_TOOLS_FIELD: Record<string, string> = {
  "modules/ab-test/router.ts": "applies a winning variant: writes systemPrompt / model only",
  "modules/automation-importer/router.ts": "creates agents from an import spec: name, role, systemPrompt only (tools default to [])",
};

describe("tool policy static guard", () => {
  const sites = walk(SRC)
    .map((f) => ({ rel: relative(SRC, f).split("\\").join("/"), src: code(f) }))
    .filter((f) => count(f.src, WRITE) > 0 && !f.rel.startsWith("modules/agent/tool-policy"));

  it("finds the known agent write sites (a scanner that goes blind must fail)", () => {
    const names = sites.map((s) => s.rel);
    for (const must of [
      "modules/company/router.ts", "modules/company/agent-update.ts", "modules/company/builder.ts",
      "modules/agent/version-control.ts", "modules/templates/templates.service.ts",
      "modules/starter/starter.router.ts", "modules/onboarding/router.ts",
    ]) expect(names, must).toContain(must);
  });

  it("every agent write site is covered by a policy call, or is an allow-listed no-tools writer", () => {
    const uncovered: string[] = [];
    for (const s of sites) {
      if (NO_TOOLS_FIELD[s.rel]) continue;
      const writes = count(s.src, WRITE);
      const guards = count(s.src, POLICY);
      if (guards < writes) uncovered.push(`${s.rel}: ${writes} agent write(s), ${guards} policy call(s)`);
    }
    expect(uncovered).toEqual([]);
  });

  it("allow-listed writers really write no tools field, and every entry still has a write site", () => {
    for (const rel of Object.keys(NO_TOOLS_FIELD)) {
      const s = sites.find((x) => x.rel === rel);
      expect(s, `${rel} no longer writes agent rows: drop it from the allow-list`).toBeDefined();
      // Window around each write (the data object is built just above it). A snapshot read elsewhere in the file
      // (ab-test copies agent.tools into a version row) is not a write of the field.
      const lines = s!.src.split("\n");
      lines.forEach((line, i) => {
        if (!/\bagent\.(create|createMany|update|updateMany|upsert)\s*\(/.test(line)) return;
        const window = lines.slice(Math.max(0, i - 8), i + 11).join("\n");
        expect(/\btools\b/.test(window), `${rel} now writes a tools field near line ${i + 1}: route it through the policy`).toBe(false);
      });
    }
  });

  it("every updateAgentWithHistory caller names the acting role", () => {
    for (const f of walk(SRC)) {
      const src = code(f);
      for (const m of src.matchAll(/updateAgentWithHistory\(\{([\s\S]*?)\n\s*\}\);/g)) {
        expect(m[1], `${relative(SRC, f)} calls updateAgentWithHistory without toolActor`).toContain("toolActor");
      }
    }
  });

  it("the template publish route validates snapshot tools (the install guard is not the only layer)", () => {
    const src = code(join(SRC, "modules/templates/templates.router.ts"));
    expect(src).toMatch(/where:\s*"template\.publish"/);
    expect(src).toMatch(/where:\s*"template\.install"|installTemplate\(/);
  });
});
