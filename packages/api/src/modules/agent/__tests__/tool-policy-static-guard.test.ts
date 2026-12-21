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
// guardRestoredAgentTools (BRA-271): the rollback variant of guardAgentTools — same role / plan rules, only unknown names are dropped
const POLICY = /\b(guardAgentTools|guardRestoredAgentTools|filterAgentTools|assertSystemToolsRegistered)\s*\(/g;
const count = (s: string, re: RegExp) => (s.match(re) ?? []).length;

/** Files that write agent rows WITHOUT a tools field. Each entry states why it needs no policy call. */
const NO_TOOLS_FIELD: Record<string, string> = {
  "modules/ab-test/router.ts": "applies a winning variant: writes systemPrompt / model only",
  "modules/automation-importer/router.ts": "creates agents from an import spec: name, role, systemPrompt only (tools default to [])",
  "modules/spend-cap/agent-budget-router.ts": "AJS-03 b: writes monthlyBudgetUsd only",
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

  it("every router call into the policy takes the role from the JWT-derived req.auth, never a literal", () => {
    // A rota-level mutation ("OWNER" instead of req.auth!.role) would pass every other test.
    const CALLS = /\b(guardAgentTools|filterAgentTools|installTemplate|rollbackToVersion|confirmBuild|updateAgentWithHistory|persistComposedAgent)\s*\(/g;
    const seen: string[] = [];
    for (const f of walk(SRC)) {
      if (!/(router|routes)\.ts$/.test(f)) continue;
      const src = code(f);
      for (const m of src.matchAll(CALLS)) {
        const before = src.slice(Math.max(0, m.index! - 20), m.index!);
        if (/function\s+$|import\s+|\{\s*$/.test(before) && /function\s+$/.test(before)) continue; // a declaration
        if (/^\s*(import|export)/.test(src.slice(src.lastIndexOf("\n", m.index!) + 1, m.index!))) continue;
        const win = src.slice(m.index!, m.index! + 600);
        seen.push(`${relative(SRC, f)}:${m[1]}`);
        expect(win, `${relative(SRC, f)} ${m[1]}( without req.auth role in its arguments`).toMatch(/req\.auth!?\.role|\breq\b[,)]/);
        expect(win, `${relative(SRC, f)} ${m[1]}( passes a literal role`).not.toMatch(/role:\s*["'`]/);
      }
    }
    // The scanner must have found the real call sites (goes blind -> fails).
    for (const must of ["company/router.ts:guardAgentTools", "company/router.ts:updateAgentWithHistory", "company/router.ts:confirmBuild",
      "agent/version-router.ts:rollbackToVersion", "templates/templates.router.ts:installTemplate", "templates/templates.router.ts:guardAgentTools"]) {
      expect(seen.some((s) => s.endsWith(must)), must).toBe(true);
    }
  });

  it("no raw SQL or nested write creates agent rows behind the policy's back", () => {
    for (const f of walk(SRC)) {
      const src = code(f);
      expect(/(INSERT\s+INTO|UPDATE)\s+"?agents"?\b/i.test(src), `${relative(SRC, f)}: raw SQL on agents`).toBe(false);
      expect(/\bagents\s*:\s*\{\s*(create|createMany|connectOrCreate)\b/.test(src), `${relative(SRC, f)}: nested agents write`).toBe(false);
    }
  });

  it("the template publish route validates snapshot tools (the install guard is not the only layer)", () => {
    const src = code(join(SRC, "modules/templates/templates.router.ts"));
    expect(src).toMatch(/where:\s*"template\.publish"/);
    expect(src).toMatch(/where:\s*"template\.install"|installTemplate\(/);
  });
});
