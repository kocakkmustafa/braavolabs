/** The worker is broken at every write of runs with ordinary steps: one after the other, and side by side. See break-world.ts. */
import { afterAll, afterEach, beforeAll, describe, it, vi } from "vitest";
import { breakEverywhere, did, inOrder, openKit, setMode, type Mode, type Scenario } from "./break-world";
import { hasTestDb } from "./db-harness";

const steps: Scenario = {
  name: "a step that acts twice, then a report", lanes: 1,
  steps: [{ lane: "a", order: 0 }, { lane: "b", order: 1 }],
  brain: (t) => t.lane === "a" ? inOrder(["probe_act", { what: "a_one" }], ["probe_act", { what: "a_two" }])(t) : [],
};
const parallel: Scenario = {
  name: "two steps side by side, then a report", lanes: 2,
  steps: [{ lane: "a", order: 0 }, { lane: "b", order: 0 }, { lane: "c", order: 1 }],
  brain: (t) => t.lane === "c" ? [] : inOrder(["probe_act", { what: `${t.lane}_one` }])(t),
};
const refused: Scenario = {
  ...parallel, name: "two steps side by side, one is refused after it acted", ends: /refused|provider chain exhausted/,
  refuses: (t) => t.lane === "a" && did(t.text, "a_one"),
};

describe.skipIf(!hasTestDb)("a worker that is gone at any write: steps (real PostgreSQL)", () => {
  let kit: Awaited<ReturnType<typeof openKit>>;
  beforeAll(async () => { kit = await openKit("breaksteps"); }, 120_000);
  afterAll(async () => { await kit?.close(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  describe.each<Mode>(["plain", "exact", "owner"])("switches: %s", (mode) => {
    it.each([steps, parallel, refused])("$name", async (scenario) => {
      setMode(mode);
      await breakEverywhere(kit, scenario);
    }, 600_000);
  });
});
