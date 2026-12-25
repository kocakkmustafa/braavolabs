import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { qrModules, qrPath } from "./qr";

const drawing = (text: string) => {
  const modules = qrModules(text)!;
  return [modules.length, createHash("sha256").update(modules.map((row) => row.map(Number).join("")).join("\n")).digest("hex").slice(0, 16)];
};

describe("the QR code of the authenticator set-up", () => {
  // Each of these drawings was read back by an independent decoder (Core Image) when it was written.
  it.each([[1, 21, "e921340847c19a22"], [100,37, "a784812871f93576"], [150,45, "b138a635ed1d7d98"], [250,57, "c8fc0abf9097da8b"], [858,97, "e653897e08d59b3e"]] as Array<[number, number, string]>)("draws %s times the letter b as it was read back", (length, size, digest) => {
    expect(drawing("b".repeat(length))).toEqual([size, digest]);
  });

  it("says when a text is too long, and leaves the quiet border", () => {
    expect(qrModules("b".repeat(859))).toBeNull();
    expect(qrPath("b".repeat(859))).toBeNull();
    const { path, width } = qrPath("b")!;
    expect(width).toBe(29);
    expect(path.startsWith("M4 4h1v1h-1z")).toBe(true);
  });
});
