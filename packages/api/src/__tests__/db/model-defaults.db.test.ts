/** The model the database gives a row that names none: offered today, not retired, with a known price. */
import { afterAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("default model of the database", () => {
  const db = makeClient();
  const tenants: string[] = [];
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  it("is the provider's current default for a new agent and a new provider setting; a stored name stays", async () => {
    const { PROVIDER_DEFAULT_MODELS, PROVIDER_MODELS } = await import("../../services/ai-client");
    const { isRetiredModel } = await import("../../lib/retired-models");
    const { priceForModel } = await import("../../lib/modelPricing");
    const { tenantId, companyId } = await seedTenant(db, "model-default");
    tenants.push(tenantId);
    // Raw, so that the database fills the column and not the client's own copy of the schema.
    const [agent] = await db.$queryRaw<Array<{ model: string }>>`INSERT INTO agents (id, company_id, name, role, system_prompt, updated_at)
      VALUES (gen_random_uuid(), ${companyId}, 'a', 'a', '', now()) RETURNING model`;
    const [setting] = await db.$queryRaw<Array<{ model: string }>>`INSERT INTO user_ai_configs (id, tenant_id, updated_at)
      VALUES (gen_random_uuid(), ${tenantId}, now()) RETURNING model`;
    const byClient = await db.agent.create({ data: { companyId, name: "b", role: "b", systemPrompt: "" } });
    for (const model of [agent!.model, setting!.model, byClient.model]) {
      expect(model).toBe(PROVIDER_DEFAULT_MODELS.ANTHROPIC);
      expect(PROVIDER_MODELS.ANTHROPIC).toContain(model);
      expect(isRetiredModel("ANTHROPIC", model)).toBe(false);
      expect(priceForModel(model)).toEqual({ inputPerM: 2, outputPerM: 10 });
    }
    const kept = await db.agent.create({ data: { companyId, name: "c", role: "c", systemPrompt: "", model: "claude-opus-5-5" } });
    expect(kept.model).toBe("claude-opus-5-5");
  });
});
