/**
 * BRA-504 / ONY-09 — one server-owned source for guarded egress rules.
 */
import { describe, expect, it } from "vitest";
import { defineEgressRule, egressRuleById, egressRuleFor, egressRules, serviceEgressRuleFor } from "../egress-rules";
import { githubIdentityEndpoint, githubMcpEndpoint } from "../sandbox-egress";

describe("egress rule source", () => {
  it("holds only canonical, credential-free HTTPS rules on port 443", () => {
    expect(egressRules().map(r => r.id)).toEqual(["github.identity", "github.mcp"]);
    for (const rule of egressRules()) {
      const url = new URL(rule.url);
      expect(url.href).toBe(rule.url);
      expect(url.protocol).toBe("https:");
      expect([url.username, url.password, url.search, url.hash, url.port]).toEqual(["", "", "", "", ""]);
      expect(rule.host).toBe(url.hostname);
      expect(rule.port).toBe(443);
    }
  });

  it("keeps real provider coverage separate: no rule claims a live proof", () => {
    expect(new Set(egressRules().map(r => r.providerProof))).toEqual(new Set(["none"]));
  });

  it("is immutable at runtime", () => {
    const rules = egressRules() as unknown as Array<Record<string, unknown>>;
    expect(Object.isFrozen(rules)).toBe(true);
    expect(() => rules.push({})).toThrow();
    for (const rule of rules) {
      expect(Object.isFrozen(rule)).toBe(true);
      expect(Object.isFrozen(rule.purposes)).toBe(true);
      expect(() => { rule.url = "https://evil.example/"; }).toThrow();
    }
    expect(egressRuleById("github.mcp").url).toBe("https://api.githubcopilot.com/mcp/");
  });

  it("exports the provider endpoints from the rules, not from a second literal", () => {
    expect(githubMcpEndpoint).toBe(egressRuleById("github.mcp").url);
    expect(githubIdentityEndpoint).toBe(egressRuleById("github.identity").url);
  });

  it("matches only the exact URL, method and purpose", () => {
    expect(egressRuleFor("mcp", "https://api.githubcopilot.com/mcp/", "POST")?.id).toBe("github.mcp");
    expect(egressRuleFor("probe", "https://api.githubcopilot.com/mcp/", "POST")?.id).toBe("github.mcp");
    expect(egressRuleFor("identity", "https://api.github.com/user", "GET")?.id).toBe("github.identity");
    for (const [purpose, target, method] of [
      ["identity", "https://api.githubcopilot.com/mcp/", "POST"],
      ["mcp", "https://api.github.com/user", "GET"],
      ["mcp", "https://api.githubcopilot.com/mcp/", "GET"],
      ["mcp", "https://api.githubcopilot.com/mcp/", "post"],
      ["mcp", "https://API.githubcopilot.com/mcp/", "POST"],
      ["mcp", "https://api.githubcopilot.com/mcp", "POST"],
      ["mcp", "https://api.githubcopilot.com:443/mcp/", "POST"],
      ["mcp", "https://api.githubcopilot.com/mcp/?x=1", "POST"],
      ["mcp", "https://api.githubcopilot.com/mcp/../mcp/", "POST"],
      ["mcp", "https://demo.invalid/tools", "POST"],
      ["mcp", undefined, "POST"],
      ["mcp", "https://api.githubcopilot.com/mcp/", undefined],
      ["other", "https://api.githubcopilot.com/mcp/", "POST"],
    ] as const) {
      expect(egressRuleFor(purpose as never, target, method)).toBeUndefined();
    }
  });

  it("lets the state of a started video be read, and nothing else of it be changed", () => {
    const task = "https://api.dev.runwayml.com/v1/tasks/task-1";
    expect(serviceEgressRuleFor(task, "GET")?.id).toBe("media.runway-tasks");
    for (const method of ["POST", "DELETE"]) expect(serviceEgressRuleFor(task, method)).toBeUndefined();
  });

  it("refuses a malformed rule at load time", () => {
    const base = { id: "x", provider: "github" as const, method: "POST" as const, purposes: ["mcp" as const], providerProof: "none" as const };
    for (const url of [
      "http://api.example/mcp/", "https://u:p@api.example/mcp/", "https://api.example/mcp/?a=1",
      "https://api.example/mcp/#", "https://api.example/mcp/?", "https://api.example:8443/mcp/", "https://api.example:443/mcp/",
      "https://API.example/mcp/", "https://api.example/a/../mcp/", "https://api.example",
    ]) expect(() => defineEgressRule({ ...base, url })).toThrow("Invalid egress rule");
    expect(() => defineEgressRule({ ...base, url: "https://api.example/mcp/", purposes: [] })).toThrow("Invalid egress rule");
    expect(defineEgressRule({ ...base, url: "https://api.example/mcp/" })).toMatchObject({ host: "api.example", port: 443 });
  });
});
