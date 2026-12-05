/**
 * BRA-275 — Material Symbols is a ligature font: a name the font does not know renders as PLAIN TEXT ("apple" overflowed the
 * App Store row on /billing). Brand logos are not in the set, so a brand name must never be used as an icon ligature.
 * (The font ships no name list to check against, so this guards the known offenders; add a name when one is found.)
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

const NOT_IN_MATERIAL_SYMBOLS = ["apple", "google", "android", "stripe", "github", "facebook", "twitter", "linkedin", "slack", "windows", "linux"];
const ICON_LITERAL = /material-symbols-outlined[^>]*>\s*([a-z0-9_]+)\s*</g;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === "node_modules" || name === ".next") continue;
    if (statSync(path).isDirectory()) sources(path, out);
    else if (/\.(tsx|ts)$/.test(name) && !/\.test\./.test(name)) out.push(path);
  }
  return out;
}

describe("icon ligatures (BRA-275)", () => {
  it("no icon literal in app/ or components/ is a brand name the icon font does not contain", () => {
    const offenders: string[] = [];
    for (const root of ["app", "components"]) {
      for (const file of sources(join(process.cwd(), root))) {
        const text = readFileSync(file, "utf8");
        for (const match of text.matchAll(ICON_LITERAL)) {
          if (NOT_IN_MATERIAL_SYMBOLS.includes(match[1])) offenders.push(`${file.replace(process.cwd() + "/", "")}: ${match[1]}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
