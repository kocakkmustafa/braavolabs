import { expect, it, vi } from "vitest";
import { pilotScenarioSnapshot } from "../../template-pilot/pilot-scenario";
import { portableSnapshot } from "../portable-snapshot";
import { materialiseTemplate } from "../templates.service";
import { tenantTx } from "../../../lib/db";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));

it("upgrades on read and rolls back to the same portable legacy fields without rewriting source data", () => {
  const legacy = pilotScenarioSnapshot();
  const before = structuredClone(legacy);
  const current = portableSnapshot(legacy);
  expect(current.schemaVersion).toBe(1);
  expect(legacy).toStrictEqual(before);
  const wire = JSON.parse(JSON.stringify(current));
  expect(portableSnapshot(wire)).toEqual(current);
  const { schemaVersion, ...rollback } = wire;
  expect(schemaVersion).toBe(1);
  expect(portableSnapshot(rollback)).toEqual(current);
  expect(rollback.memorySeeds).toEqual([]);
  expect(rollback.agents[0].systemPrompt).toBe("[redacted]");
});

it.each([null, "1", 0, -1, 1.5, 2, true, {}])("rejects version %j before install writes", async schemaVersion => {
  const raw = { ...pilotScenarioSnapshot(), schemaVersion };
  await expect(materialiseTemplate("tpl", "tenant", raw, {}, undefined, { role: "OWNER" }))
    .rejects.toMatchObject({ message: "Invalid template definition" });
  expect(tenantTx).not.toHaveBeenCalled();
});

it("checks role references even on explicitly versioned input", () => {
  const raw = structuredClone(portableSnapshot(pilotScenarioSnapshot()));
  (raw.pipelines[0].steps as { agentRole: string }[])[0].agentRole = "unresolved";
  expect(() => portableSnapshot(raw)).toThrow("Invalid template agent reference");
});
