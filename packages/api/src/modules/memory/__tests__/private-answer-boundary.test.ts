/**
 * BRA-533 (EK1-02). The private document answer is reachable only through the
 * trusted selector: a host-issued grant redeemed on the authenticated bridge.
 * This census fails when any other module reaches the private reader, when a
 * non-host module can mint a grant, or when memory search (vector, text,
 * hybrid) is wired to private documents. The hybrid search proof stays
 * separate in __tests__/db/memory-search.db.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "..", "..");
const PACKAGES = join(SRC, "..", "..");
const SKIP = new Set(["node_modules", "dist", "build", ".next", ".turbo", "coverage", "__tests__"]);

function sources(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/.test(entry.name) && !/\.(test|spec)\.[a-z]+$/.test(entry.name)) out.push(path);
  }
  return out;
}

// Comments may name these modules freely; only code counts.
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\/|(^|[^:"'`])\/\/.*$/gm, "$1");
const rel = (path: string) => relative(SRC, path).split(sep).join("/");
const files = sources(SRC).map(path => ({ path: rel(path), text: code(readFileSync(path, "utf8")) }));
// Static, side-effect, re-export, dynamic and require forms of a specifier
// whose last segment is exactly `name`.
const imports = (text: string, name: string) =>
  new RegExp(`(?:\\bfrom|\\bimport|\\brequire)\\s*\\(?\\s*["'\`][^"'\`]*/${name}(?:\\.[cm]?[jt]s)?["'\`]`).test(text);

describe("private document answer boundary", () => {
  it("lets only the trusted selector reach the private reader", () => {
    expect(files.length).toBeGreaterThan(100);
    const readers = files.filter(f => imports(f.text, "knowledge-source")).map(f => f.path);
    expect(readers).toEqual(["modules/memory/knowledge-selection.ts"]);
    const named = files.filter(f => /knowledge-source|\bbindKnowledgeDocument\b/.test(f.text)).map(f => f.path).sort();
    expect(named).toEqual(["modules/memory/knowledge-selection.ts", "modules/memory/knowledge-source.ts"]);
  });

  it("keeps the selection registry and the grant issuer inside the host side", () => {
    const users = files.filter(f => imports(f.text, "knowledge-selection")).map(f => f.path);
    expect(users).toContain("modules/memory/knowledge-selection-router.ts");
    for (const path of users) {
      expect(["modules/memory/knowledge-selection-router.ts", "modules/memory/knowledge-selection-host.ts"]).toContain(path);
    }
    // Only the registry and the trusted host composition may name the issuer.
    const issuers = files.filter(f => /\bissueGrant\b/.test(f.text)).map(f => f.path);
    expect(issuers).toContain("modules/memory/knowledge-selection.ts");
    for (const path of issuers) {
      expect(["modules/memory/knowledge-selection.ts", "modules/memory/knowledge-selection-host.ts"]).toContain(path);
    }
  });

  it("takes the bridge actor from the verified session only", () => {
    const bridge = files.find(f => f.path === "modules/memory/knowledge-selection-router.ts");
    expect(bridge).toBeDefined();
    expect(bridge!.text).toMatch(/authMiddleware/);
    expect(bridge!.text).not.toMatch(/\b(?:body|params|query|headers)\??\.(?:userId|tenantId)\b/);
  });

  it("keeps memory search, including hybrid, apart from private documents", () => {
    const search = files.find(f => f.path === "modules/memory/router.ts");
    expect(search).toBeDefined();
    expect(search!.text).toMatch(/"hybrid"/);
    expect(/knowledge-(?:source|selection)|\bbindKnowledgeDocument\b/.test(search!.text)).toBe(false);
  });

  it("is not reached from any other package", () => {
    const others = readdirSync(PACKAGES, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name !== "api")
      .flatMap(entry => sources(join(PACKAGES, entry.name)));
    expect(others.some(path => path.includes(`${sep}memory${sep}src${sep}`))).toBe(true);
    const leaks = others.filter(path => /knowledge-(?:source|selection)|\bbindKnowledgeDocument\b/.test(code(readFileSync(path, "utf8"))));
    expect(leaks).toEqual([]);
  });
});
