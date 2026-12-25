/** The worker is broken at every write of a run whose manager gives work to two agents at once. See break-world.ts. */
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { breakEverywhere, inOrder, openKit, setMode, type Mode, type Scenario } from "./break-world";
import { hasTestDb } from "./db-harness";

const manager: Scenario = {
  name: "a manager with two delegates", lanes: 3, manager: "m",
  brain: (t) => t.lane !== "m" ? inOrder(["probe_act", { what: `${t.lane}_one` }])(t)
    : ["b", "c"].filter((lane) => !t.text.includes(`${lane} finished`)).map((lane) => ["delegate", { agentId: t.world.kit.agents[lane], task: `work of ${lane}` }]),
};

describe.skipIf(!hasTestDb)("a worker that is gone at any write: a manager (real PostgreSQL)", () => {
  let kit: Awaited<ReturnType<typeof openKit>>;
  beforeAll(async () => { kit = await openKit("breakmanager"); }, 120_000);
  afterAll(async () => { await kit?.close(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it.each<Mode>(["plain", "exact", "owner"])("switches: %s", async (mode) => {
    setMode(mode);
    await breakEverywhere(kit, manager);
  }, 600_000);
});
