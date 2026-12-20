import { describe, expect, it } from "vitest";
import { orderedVerdict } from "../ordered-verdict";

const scope = { tenantId: "tenant", accountId: "actor", agentId: "agent", installationId: "install", toolName: "mcp_files_Read" };
const auth = "a".repeat(64);
const snap = (effective: "deny" | "require-approval") => ({ authorizationRevision: auth, effective });
const detail = (mode?: string, baseline: "deny" | "require-approval" = "require-approval", restriction: "inherit" | "deny" | "require-approval" = "require-approval") =>
  ({ baseline, restriction, preference: mode === undefined ? null : { revision: "rev-1", mode } });

describe("EK2-03 ordered verdict", () => {
  it("applies the stored rule on the server epoch without relaxing any floor", () => {
    for (const effective of ["deny", "require-approval"] as const) {
      for (const baseline of ["deny", "require-approval"] as const) {
        for (const restriction of ["inherit", "deny", "require-approval"] as const) {
          for (const mode of [undefined, "allow", "ask", "deny"]) {
            const result = orderedVerdict(scope, snap(effective), detail(mode, baseline, restriction), "7");
            const denied = effective === "deny" || baseline === "deny" || restriction === "deny" || mode === "deny";
            expect(result).toBe(denied ? "deny" : "require-approval");
          }
        }
      }
    }
  });

  it("denies without a valid server policy revision", () => {
    for (const revision of [null, "", "0", "01", "x", "-1", "1".repeat(20)]) {
      expect(orderedVerdict(scope, snap("require-approval"), detail("allow"), revision)).toBe("deny");
    }
  });

  it("denies an unknown stored mode and a malformed scope or rule id", () => {
    expect(orderedVerdict(scope, snap("require-approval"), detail("bogus"), "3")).toBe("deny");
    expect(orderedVerdict(scope, snap("require-approval"), { ...detail("ask"), preference: { revision: "bad id!", mode: "ask" } }, "3")).toBe("deny");
    expect(orderedVerdict({ ...scope, toolName: "not a tool" }, snap("require-approval"), detail(), "3")).toBe("deny");
    expect(orderedVerdict(scope, { ...snap("require-approval"), authorizationRevision: "" }, detail(), "3")).toBe("deny");
  });

  it("never returns inherit or allow", () => {
    expect(orderedVerdict(scope, snap("require-approval"), detail("allow", "require-approval", "inherit"), "1")).toBe("require-approval");
  });
});
