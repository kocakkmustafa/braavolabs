import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentTenantId, runAsTenantFor, runWithTenant, TenantContextError } from "../tenant-context";

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return name === "node_modules" || name === "__tests__" ? [] : sources(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

describe("runAsTenantFor", () => {
  it("binds the other tenant inside the callback and restores the request's tenant after it", async () => {
    await runWithTenant("tenant-request", async () => {
      expect(await runAsTenantFor("tenant-row", "test:reason", async () => currentTenantId())).toBe("tenant-row");
      expect(currentTenantId()).toBe("tenant-request");
    });
  });

  it("requires a tenant id and a reason", () => {
    expect(() => runAsTenantFor("", "r", () => 1)).toThrow(TenantContextError);
    expect(() => runAsTenantFor("t", "  ", () => 1)).toThrow(TenantContextError);
  });

  it("is used only where a request must act for a second tenant (BRA-179 call site); adding a call site needs a reviewed edit of this list", () => {
    const allowed = new Set(["lib/tenant-context.ts", "modules/growth/router.ts"]);
    const users = sources(SRC)
      .filter((f) => /\brunAsTenantFor\(/.test(readFileSync(f, "utf8")))
      .map((f) => relative(SRC, f));
    expect(users.filter((f) => !allowed.has(f))).toEqual([]);
  });

  it("the growth call site takes the tenant id from the referral row, not from the request", () => {
    const src = readFileSync(join(SRC, "modules/growth/router.ts"), "utf8");
    expect(src).toMatch(/runAsTenantFor\(referral\.referrerTenantId,/);
    expect(src).not.toMatch(/runAsTenantFor\(req\./);
  });
});
