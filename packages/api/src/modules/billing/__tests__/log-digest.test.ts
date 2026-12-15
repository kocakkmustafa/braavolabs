import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { idDigest } from "../log-digest";

describe("BRA-331: idDigest", () => {
  it("is the first 12 hex chars of the SHA-256 of the id", () => {
    const id = "tenant-1";
    expect(idDigest(id)).toBe(createHash("sha256").update(id).digest("hex").slice(0, 12));
    expect(idDigest(id)).toMatch(/^[0-9a-f]{12}$/);
  });

  it("is deterministic and distinguishes different ids", () => {
    expect(idDigest("tenant-a")).toBe(idDigest("tenant-a"));
    expect(idDigest("tenant-a")).not.toBe(idDigest("tenant-b"));
  });

  it("never contains the raw id", () => {
    expect(idDigest("cafebabe0123")).not.toContain("cafebabe0123");
  });
});
