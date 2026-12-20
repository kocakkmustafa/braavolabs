/**
 * BRA-533 (EK1-02). The private document answer is reachable only through the
 * trusted selector: a host-issued grant redeemed on the authenticated bridge.
 * This census fails when any other module reaches the private reader, when the
 * HTTP bridge can mint a grant itself, or when memory search (vector, text,
 * hybrid) is wired to private documents. The hybrid search proof stays
 * separate in __tests__/db/memory-search.db.test.ts.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "..", "..", "..");
const PACKAGES = join(SRC, "..", "..");

function sources(root: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === "dist" || entry.name === "__tests__") continue;
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...sources(path));
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(test|spec)\.[a-z]+$/.test(entry.name)) out.push(path);
  }
  return out;
}

const rel = (path: string) => relative(SRC, path).split(sep).join("/");
const files = sources(SRC).map(path => ({ path: rel(path), text: readFileSync(path, "utf8") }));
// Static, dynamic and require forms of a module specifier ending in `name`.
const imports = (text: string, name: string) =>
  new RegExp(`(?:from|import\\s*\\(|require\\s*\\()\\s*["'][^"']*/${name}(?:\\.[jt]s)?["']`).test(text);

describe("private document answer boundary", () => {
  it("lets only the trusted selector reach the private reader", () => {
    expect(files.length).toBeGreaterThan(100);
    const readers = files.filter(f => imports(f.text, "knowledge-source")).map(f => f.path);
    expect(readers).toEqual(["modules/memory/knowledge-selection.ts"]);
    const binders = files.filter(f => f.text.includes("bindKnowledgeDocument")).map(f => f.path).sort();
    expect(binders).toEqual(["modules/memory/knowledge-selection.ts", "modules/memory/knowledge-source.ts"]);
  });

  it("keeps the selection registry inside the memory selection modules", () => {
    const users = files.filter(f => imports(f.text, "knowledge-selection")).map(f => f.path);
    expect(users.length).toBeGreaterThan(0);
    for (const path of users) expect(path).toMatch(/^modules\/memory\/knowledge-selection-[a-z-]+\.ts$/);
  });

  it("never lets the HTTP bridge mint a grant or take identity from the body", () => {
    const bridge = files.find(f => f.path === "modules/memory/knowledge-selection-router.ts");
    expect(bridge).toBeDefined();
    expect(bridge!.text).not.toMatch(/\bissueGrant\b/);
    expect(bridge!.text).toMatch(/authMiddleware/);
    // The actor passed to the registry is built from req.auth only.
    expect(bridge!.text).not.toMatch(/req\.body\??\.(?:userId|tenantId)\b/);
    // Only host modules (never a router) may call the trusted grant issuer.
    const issuers = files.filter(f => /\.issueGrant\s*\(/.test(f.text)).map(f => f.path);
    for (const path of issuers) {
      expect(path).toMatch(/^modules\/memory\/knowledge-selection(?:-host)?\.ts$/);
    }
  });

  it("keeps memory search, including hybrid, apart from private documents", () => {
    const search = files.find(f => f.path === "modules/memory/router.ts");
    expect(search).toBeDefined();
    expect(search!.text).toMatch(/"hybrid"/);
    for (const name of ["knowledge-source", "knowledge-selection", "knowledge-selection-router"]) {
      expect(imports(search!.text, name)).toBe(false);
    }
    // The shared memory package (index, embeddings) never sees a private document.
    const memoryPkg = sources(join(PACKAGES, "memory", "src"));
    expect(memoryPkg.length).toBeGreaterThan(0);
    for (const path of memoryPkg) {
      const text = readFileSync(path, "utf8");
      expect(/knowledge-(?:source|selection)|bindKnowledgeDocument/.test(text)).toBe(false);
    }
  });
});
