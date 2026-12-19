import { describe, expect, it } from "vitest";
import { mandatoryFloor, permissionAction, scopedPolicy } from "../scoped-policy";

const scope = {
  tenantId: "tenant", userId: "user", agentId: "agent", companyId: "company", runId: "run", planVersion: 1,
  authorizationRevision: "r", policyRevision: "p", role: "MEMBER", toolName: "browser.read",
  origin: "https://example.org", mode: "auto", baseline: "inherit", restriction: "inherit",
  costMicros: 0, thresholdMicros: 1,
};

describe("server approval floors", () => {
  it.each(["inherit", "require-approval", "deny", undefined, "allow"])("never lowers deny for %s", value => {
    expect(mandatoryFloor("deny", value)).toBe("deny");
    expect(mandatoryFloor(value, "deny")).toBe("deny");
    expect(mandatoryFloor("require-approval", value)).not.toBe("inherit");
  });
  it("requires explicit eligibility and preserves cost and ask gates", () => {
    expect(scopedPolicy(scope)).toBe("eligible");
    for (const patch of [{ mode: "ask" }, { baseline: "require-approval" }, { restriction: "require-approval" },
      { thresholdMicros: 0 }, { costMicros: 1 }, { costMicros: 2 }, { costMicros: 1, thresholdMicros: 2 }]) {
      expect(scopedPolicy({ ...scope, ...patch })).toBe("require-approval");
    }
  });
  it("rejects unknown tools, ambiguous origins, missing or forged authority", () => {
    for (const patch of [{ mode: "deny" }, { mode: "allow" }, { baseline: "deny" }, { role: "root" },
      { restriction: "deny" }, { costMicros: -1 }, { policyRevision: "" }, { authorizationRevision: undefined },
      { toolName: "browser.click" }, { toolName: "mcp.github" }, { trusted: true },
      ...["http://a", "https://*.org", "https://u@a", "https://a/path", "null"].map(origin => ({ origin }))]) {
      expect(scopedPolicy({ ...scope, ...patch })).toBe("deny");
    }
  });
  it("refuses standing phone grants", () => {
    expect(() => permissionAction(scope, { surface: "phone", duration: "always",
      actionHash: "v1:" + "0".repeat(64), expiresAt: Date.now() + 1000 })).toThrow();
  });
});
