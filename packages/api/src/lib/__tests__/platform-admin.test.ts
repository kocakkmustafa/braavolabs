import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const findUnique = vi.hoisted(() => vi.fn());
vi.mock("../db", () => ({ prisma: { user: { findUnique } } }));
vi.mock("../logger", () => ({ logger: { error: vi.fn() } }));
import { isPlatformAdmin } from "../platform-admin";

const who = { userId: "u1", tenantId: "t1" };
const verified = new Date();

describe("one check for platform administrators", () => {
  beforeEach(() => { findUnique.mockReset(); vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", " Boss@Example.invalid , second@example.invalid"); });

  it("needs a listed and verified address, read for this account and tenant", async () => {
    findUnique.mockResolvedValue({ email: "boss@example.INVALID", emailVerifiedAt: verified });
    expect(await isPlatformAdmin(who)).toBe(true);
    expect(findUnique.mock.calls[0][0].where).toEqual({ id: "u1", tenantId: "t1" });
  });

  it.each([
    ["listed, not verified", { email: "boss@example.invalid", emailVerifiedAt: null }],
    ["verified, not listed", { email: "other@example.invalid", emailVerifiedAt: verified }],
    ["no account", null],
  ])("refuses: %s", async (_name, row) => {
    findUnique.mockResolvedValue(row);
    expect(await isPlatformAdmin(who)).toBe(false);
  });

  it("refuses when the account cannot be read, and everybody without a list", async () => {
    findUnique.mockRejectedValue(new Error("down"));
    expect(await isPlatformAdmin(who)).toBe(false);
    findUnique.mockResolvedValue({ email: "boss@example.invalid", emailVerifiedAt: verified });
    vi.stubEnv("MARKETPLACE_ADMIN_EMAILS", " , ");
    expect(await isPlatformAdmin(who)).toBe(false);
  });

  it("is the only place that reads the list", () => {
    const src = join(__dirname, "..", "..");
    const readers = readdirSync(src, { recursive: true, encoding: "utf8" })
      .filter((f) => f.endsWith(".ts") && !f.includes("__tests__"))
      .filter((f) => /env\s*(\.|\[["'])MARKETPLACE_ADMIN_EMAILS/.test(readFileSync(join(src, f), "utf8")));
    expect(readers.map((f) => relative(src, join(src, f)).replaceAll("\\", "/"))).toEqual(["lib/platform-admin.ts"]);
  });
});
