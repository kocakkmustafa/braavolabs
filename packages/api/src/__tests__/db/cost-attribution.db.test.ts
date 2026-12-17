import { describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const transport = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: transport,
}));

describe.skipIf(!hasTestDb)("MAL-09 provider observations", () => {
  it("attributes only successful claimed turns, scopes by tenant and never stores arbitrary wire values", async () => {
    const { runProviderAgentLoop } = await import("../../modules/agent/claude");
    const { costLabels } = await import("../../modules/run/cost-attribution");
    const db = makeClient();
    const seed = await seedTenant(db, "label");
    const other = await seedTenant(db, "other");
    const { tenantId, companyId } = seed;
    try {
      const runId = await seedRun(db, seed, "RUNNING");
      const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
      const claimStartedAt = new Date();
      const step = await db.runStep.create({ data: {
        runId, agentId: agent.id, name: "test", reasoning: "", stepIndex: 0, status: "RUNNING", startedAt: claimStartedAt,
      } });
      const getApiKey = vi.fn(() => "synthetic-secret");
      const attempt = (model?: string, date = claimStartedAt, baseUrl?: string) => {
        transport.mockResolvedValueOnce(Response.json({ model, choices: [{ message: { content: "done" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 3, completion_tokens: 1 } }));
        return runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
          systemPrompt: "test", userMessage: "test", toolNames: [], tenantId, maxTurns: 1, budgetUsd: 1,
          govContext: { tenantId, companyId, runId, runStepId: step.id, claimStartedAt: date },
        }, { provider: "DEEPSEEK", model: "deepseek-reasoner", apiKey: "marker", getApiKey, baseUrl }, { source: "byok-fallback" }));
      };
      const read = (id = tenantId) => runWithTenant(id, async () => (await costLabels(id, [runId]))?.(runId).costAttribution);
      const rows = () => db.activityLog.findMany({ where: { tenantId, action: "run.model.observed" } });
      vi.stubEnv("RUN_COST_ATTRIBUTION", "false");
      await attempt("deepseek-chat");
      expect(await read()).toBeUndefined();
      vi.stubEnv("RUN_COST_ATTRIBUTION", "true");
      await attempt("deepseek-chat", new Date(0));
      expect(await rows()).toHaveLength(0);
      await attempt("deepseek-chat");
      await attempt("deepseek-chat");
      expect(await read()).toEqual({ version: "run-cost-source.v1", status: "observed", sources: [
        { model: "deepseek-chat", keySource: "byok-fallback", payer: "tenant" },
      ] });
      expect(await read(other.tenantId)).toMatchObject({ status: "unknown", sources: [] });
      await attempt("deepseek-chat-synthetic-secret", claimStartedAt, "https://synthetic.invalid");
      await attempt();
      expect((await read())?.sources).toEqual(expect.arrayContaining([
        { model: "unknown", keySource: "byok-fallback", payer: "unknown" },
        { model: "unknown", keySource: "byok-fallback", payer: "tenant" },
      ]));
      expect(getApiKey).not.toHaveBeenCalled(); // mocked transport never prepares credentials
      expect(JSON.stringify(await rows())).not.toMatch(/synthetic|marker|deepseek-reasoner/);
    } finally {
      vi.unstubAllEnvs();
      await dropTenants(db, [tenantId, other.tenantId]);
      await db.$disconnect();
    }
  });
});
