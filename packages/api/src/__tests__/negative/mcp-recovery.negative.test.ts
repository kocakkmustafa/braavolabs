import { beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "sk-LIVE-connector-secret-123";
const logs = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
const toolCallCreate = vi.hoisted(() => vi.fn());
const findFirst = vi.hoisted(() => vi.fn());
const findMany = vi.hoisted(() => vi.fn());
const transport = vi.hoisted(() => vi.fn());
const decrypt = vi.hoisted(() => vi.fn());

vi.mock("../../lib/logger", () => ({ logger: logs }));
vi.mock("../../lib/db", () => ({
  prisma: {
    tenantConnector: { findFirst, findMany, update: vi.fn(), updateMany: async () => ({ count: 1 }) },
    toolCall: { create: toolCallCreate },
    run: { findFirst: async () => ({ status: "RUNNING" }) }, // read right before an action starts
  },
}));
vi.mock("../../lib/encryption", () => ({ decrypt }));
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: transport }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

import { executeTool } from "../../modules/agent/tool-executor";
import { listConnectorToolsForTenant } from "../../modules/marketplace/dynamic-tools";
const connector = { id: "conn-1", slug: "acme", name: "Acme", mcpServerUrl: "https://mcp.acme.example/rpc", authMethod: "API_KEY" };
const install = {
  id: "inst-1", spendUsd: 0, spendCapUsd: null, encryptedCredentials: "CIPHERTEXT-BLOB", revokedAt: null,
  audience: "https://mcp.acme.example", scopes: [], connector,
  cachedToolsManifest: [{ name: "lookup", description: "Look up a record", inputSchema: { type: "object", properties: {} } }],
};
const ctx = { runId: "run-1", runStepId: "step-1", companyId: "co-a", tenantId: "tenant-a", autonomy: "AUTONOMOUS" as const };

async function connectorTool() {
  findMany.mockResolvedValue([install]);
  const tools = await listConnectorToolsForTenant("tenant-a");
  return new Map(tools.map((t) => [t.name, t]));
}

/** Everything that left the process boundary for the agent / audit / logs. */
function egress(res: unknown): string {
  return JSON.stringify([res, toolCallCreate.mock.calls, Object.values(logs).map((m) => (m as any).mock.calls)]);
}
describe("MCP recovery through the tool executor", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    findFirst.mockResolvedValue(install);
    decrypt.mockReturnValue(JSON.stringify({ apiKey: SECRET }));
  });

  it.each(["{", "{}", '{"result":null}'])("treats unusable replies as uncertain: %s", async body => {
    transport.mockResolvedValue(new Response(body));
    const res = await executeTool("mcp_acme_lookup", {}, { ...ctx, extraTools: await connectorTool() });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(res.status).toBe("FAILED");
    expect(res.error).toContain("The action may have run");
  });

  it.each([0, 404, 408, 504])("does not replay or echo transport failure %i", async status => {
    if (status) transport.mockResolvedValue(new Response(SECRET, { status }));
    else transport.mockRejectedValue(new Error("socket closed " + SECRET));
    const res = await executeTool("mcp_acme_lookup", {}, { ...ctx, extraTools: await connectorTool() });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(res.status).toBe("FAILED");
    expect(res.error).toContain(status === 404 ? "connector URL and session" : "connection interrupted");
    expect(res.error).toContain("Check the external service");
    expect(res.error).toContain("fresh approval");
    expect(toolCallCreate.mock.calls[0][0].data).toMatchObject({ status: "FAILED", error: res.error });
    expect(egress(res)).not.toContain(SECRET);
  });
});
