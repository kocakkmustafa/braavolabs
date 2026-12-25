import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const UI = join(__dirname, "..");
const files = ["app", "components"].flatMap((dir) => readdirSync(join(UI, dir), { recursive: true, encoding: "utf8" })
  .filter((f) => f.endsWith(".tsx") && !f.includes(".test.")).map((f) => join(dir, f)));

describe("arrows in a right-to-left language", () => {
  it("every arrow for back and on carries the class that turns it", () => {
    let seen = 0;
    for (const file of files) {
      const source = readFileSync(join(UI, file), "utf8");
      for (const icon of source.matchAll(/>\s*(arrow_back|arrow_forward|chevron_left|chevron_right)\s*<\/span>/g)) {
        const tag = source.slice(source.lastIndexOf("<span", icon.index), icon.index);
        expect(tag, `${file}: ${icon[1]}`).toMatch(/className="[^"]*\bbv-dir\b/);
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(40);
  });
  it("the class turns the arrow and leaves an inline transform alone", () => {
    expect(readFileSync(join(UI, "app/globals.css"), "utf8")).toMatch(/\[dir="rtl"\] \.bv-dir \{ scale: -1 1; \}/);
  });
});
