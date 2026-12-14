import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { navItemsFor } from "../components/Sidebar";

const UI_ROOT = join(__dirname, "..");
const APP_DIR = join(UI_ROOT, "app");

// Entries whose legal texts (DNC, DPA, EULA) are not approved yet.
const GATED = ["/ab-tests", "/voice-agent", "/outreach"];
// Pages that must survive: only the menu entry is hidden.
const KEPT_PAGES = ["app/ab-tests/page.tsx", "app/ab-tests/[id]/page.tsx"];

function allMenus() {
  return [navItemsFor(true, false), navItemsFor(true, true), navItemsFor(false, false), navItemsFor(false, true)];
}

function paletteHrefs(): string[] {
  const src = readFileSync(join(UI_ROOT, "components/CommandPalette.tsx"), "utf8");
  return [...src.matchAll(/href:\s*"(\/[^"]*)"/g)].map((m) => m[1]);
}

function pageExists(href: string): boolean {
  const dir = href === "/" ? APP_DIR : join(APP_DIR, ...href.split("/").filter(Boolean));
  return existsSync(join(dir, "page.tsx")) || existsSync(join(dir, "page.ts"));
}

describe("legal-gated menu entries (BRA-025)", () => {
  it("voice agent, outreach and A/B test entries are not rendered in any menu", () => {
    for (const menu of allMenus()) {
      const hrefs = menu.map((i) => i.href);
      for (const gated of GATED) expect(hrefs).not.toContain(gated);
    }
    for (const gated of GATED) expect(paletteHrefs()).not.toContain(gated);
  });

  it("the gated pages are kept on disk", () => {
    for (const p of KEPT_PAGES) expect(existsSync(join(UI_ROOT, p)), p).toBe(true);
  });
});

describe("no broken menu routes (BRA-025)", () => {
  it("every menu href has a page under app/", () => {
    const hrefs = new Set<string>([...allMenus().flat().map((i) => i.href), ...paletteHrefs()]);
    const broken = [...hrefs].filter((h) => !pageExists(h));
    expect(broken).toEqual([]);
  });
});
