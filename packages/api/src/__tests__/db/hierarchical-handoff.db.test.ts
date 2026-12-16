/** BRA-111: exercise the tenant and claim predicates against PostgreSQL. No model calls. */
import { expect, describe, it, vi } from "vitest";
import { runWithTenant } from "../../lib/tenant-context";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

const model = vi.hoisted(() => vi.fn().mockRejectedValue(new Error("unexpected model dispatch")));
vi.mock("../../services/ai-client", async (load) => ({
  ...await load<typeof import("../../services/ai-client")>(), chatCompletion: model,
}));

(hasTestDb ? describe : describe.skip)("BRA-111 hierarchical handoff ownership", () => {
  it("stops all deliveries but freezes only the targeted worker's current checkpoint", async () => {
    const db = makeClient();
    const seed = await seedTenant(db, "handoff111");
    try {
      const { runProviderAgentLoop } = await import("../../modules/agent/claude");
      const runId = await seedRun(db, seed, "RUNNING");
      const startedAt = new Date();
      const createWorker = (stepIndex: number) => db.runStep.create({
        data: { runId, name: "delegate:test", stepIndex, status: "RUNNING", startedAt, reasoning: "synthetic" },
      });
      const target = await createWorker(1);
      const sibling = await createWorker(2);
      const ledger = await db.handoffLedger.create({
        data: {
          tenantId: seed.tenantId, runId, runStepId: target.id, stepIndex: 1,
          fromProvider: "GROQ", fromModel: "llama-3.3-70b-versatile", reason: "MANUAL", status: "OPEN",
        },
      });
      const read = async () => (await db.handoffLedger.findUniqueOrThrow({ where: { id: ledger.id } })).checkpoint;
      const interrupt = (runStepId: string, claimStartedAt: Date, userMessage: string) => expect(
        runWithTenant(seed.tenantId, () => runProviderAgentLoop({
          systemPrompt: "test", userMessage, toolNames: [],
          govContext: {
            tenantId: seed.tenantId, companyId: seed.companyId, hierarchical: "worker",
            runId, runStepId, claimStartedAt,
          },
        }, { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "synthetic" })),
      ).rejects.toMatchObject({ name: "HandoffInterrupt", handoffLedgerId: ledger.id });

      await interrupt(sibling.id, startedAt, "sibling");
      expect(await read()).toBeNull();
      await interrupt(target.id, new Date(startedAt.getTime() - 1), "stale");
      expect(await read()).toBeNull();
      await interrupt(target.id, startedAt, "owner");
      expect(await read()).toMatchObject({ messages: [{ role: "user", content: "owner" }] });
      await interrupt(target.id, startedAt, "duplicate");
      expect(await read()).toMatchObject({ messages: [{ role: "user", content: "owner" }] });
      expect(model).not.toHaveBeenCalled();
    } finally {
      await dropTenants(db, [seed.tenantId]);
      await db.$disconnect();
    }
  });
});
