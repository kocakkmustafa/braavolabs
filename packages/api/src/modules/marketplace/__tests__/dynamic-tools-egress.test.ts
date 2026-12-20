/**
 * BRA-504 / ONY-09 — a pinned MCP dispatch is bound to a server-owned egress
 * rule before any credential is decrypted, verified or sent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
const decrypt = vi.fn();
const callTool = vi.fn();
const recheckRunTool = vi.fn();
const verifyDispatchSubject = vi.fn();
const takeMcpDispatch = vi.fn();
vi.mock("../../../lib/db", () => ({
  prisma: { tenantConnector: { findFirst: (...a: unknown[]) => findFirst(...a), update: vi.fn(), updateMany: async () => ({ count: 1 }) } },
}));
vi.mock("../../../lib/encryption", () => ({ decrypt: (...a: unknown[]) => decrypt(...a) }));
vi.mock("../../../lib/mcp", () => ({ callTool: (...a: unknown[]) => callTool(...a) }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../tool-authority", () => ({
  recheckRunTool: (...a: unknown[]) => recheckRunTool(...a),
  verifyDispatchSubject: (...a: unknown[]) => verifyDispatchSubject(...a),
}));
vi.mock("../../agent/tool-executor", () => ({ takeMcpDispatch: (...a: unknown[]) => takeMcpDispatch(...a) }));

import { executeMcpTool } from "../dynamic-tools";

const pin = { tenantId: "tenant-a", installationId: "inst-1", toolName: "mcp_github_read" };
const install = (mcpServerUrl: string, audience: string) => ({
  id: "inst-1", spendUsd: 0, spendCapUsd: null, encryptedCredentials: "enc", audience, scopes: ["read"],
  connector: { id: "conn-1", slug: "github", mcpServerUrl, authMethod: "API_KEY" },
});

beforeEach(() => {
  vi.stubEnv("MCP_RUN_AUTHORITY", "true");
  for (const fn of [findFirst, decrypt, callTool, recheckRunTool, verifyDispatchSubject, takeMcpDispatch]) fn.mockReset();
  takeMcpDispatch.mockReturnValue(pin);
  decrypt.mockReturnValue(JSON.stringify({ apiKey: "synthetic-only" }));
  callTool.mockResolvedValue({ content: [] });
});
afterEach(() => vi.unstubAllEnvs());

describe("executeMcpTool — guarded egress binding", () => {
  it.each([
    ["https://demo.invalid/tools", "https://demo.invalid"],
    ["https://api.githubcopilot.com/mcp/other", "https://api.githubcopilot.com"],
    ["https://api.github.com/user", "https://api.github.com"],
  ])("refuses a pinned dispatch to %s before decrypting credentials", async (url, audience) => {
    findFirst.mockResolvedValue(install(url, audience));
    await expect(executeMcpTool("tenant-a", "github", "read", {}, {})).rejects.toThrow("MCP egress unavailable");
    expect(recheckRunTool).toHaveBeenCalledTimes(1);
    expect(decrypt).not.toHaveBeenCalled();
    expect(verifyDispatchSubject).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("dispatches only to the rule destination, after recheck and subject verification", async () => {
    findFirst.mockResolvedValue(install("https://api.githubcopilot.com/mcp/", "https://api.githubcopilot.com"));
    await executeMcpTool("tenant-a", "github", "read", { q: 1 }, {});
    expect(recheckRunTool).toHaveBeenCalledWith(pin);
    expect(verifyDispatchSubject).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith("https://api.githubcopilot.com/mcp/", "API_KEY", { apiKey: "synthetic-only" }, "read", { q: 1 }, true);
    expect(recheckRunTool.mock.invocationCallOrder[0]).toBeLessThan(decrypt.mock.invocationCallOrder[0]);
  });

  it("still requires a pin under MCP authority", async () => {
    await expect(executeMcpTool("tenant-a", "github", "read", {})).rejects.toThrow("MCP authority required");
    expect(findFirst).not.toHaveBeenCalled();
  });
});
