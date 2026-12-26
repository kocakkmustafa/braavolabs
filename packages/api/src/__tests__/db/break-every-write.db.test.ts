/**
 * The worker is broken at writes to the database and a second one finishes the run (break-world.ts, break-scenarios.ts). The pipeline breaks
 * every run at the moments of `FIXED`. With BREAK_EVERY_WRITE=true every write of every run comes on top (about a quarter of an hour).
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { FIXED, SCENARIOS, type Name } from "./break-scenarios";
import { breakAtNames, breakEverywhere, openKit, setMode, type Mode } from "./break-world";
import { hasTestDb } from "./db-harness";

const runs = (Object.keys(SCENARIOS) as Name[]).flatMap((name) => SCENARIOS[name][1].map((mode) => ({ name, mode, scenario: SCENARIOS[name][0] })));

it("every run has its fixed moments in every position of the switches", () => {
  expect(runs).toHaveLength(31);
  for (const { name, mode } of runs) expect(new Set(FIXED[name][mode]).size, `${name}, ${mode}: the first and the last write at least`).toBeGreaterThanOrEqual(2);
  expect(Object.values(FIXED).flatMap((f) => Object.keys(f))).toHaveLength(runs.length);
});

describe.skipIf(!hasTestDb)("a worker that is gone at a write (real PostgreSQL)", () => {
  let kit: Awaited<ReturnType<typeof openKit>>;
  beforeAll(async () => { kit = await openKit("breakwrites"); }, 120_000);
  afterAll(async () => { await kit?.close(); });
  afterEach(() => { vi.unstubAllEnvs(); });

  const each = (what: string, work: typeof breakAtNames) => it.each<(typeof runs)[number] & { mode: Mode }>(runs)(`${what} > switches: $mode > $name`, async ({ name, mode, scenario }) => {
    setMode(mode);
    await work(kit, scenario, FIXED[name][mode] ?? []);
  }, 900_000);
  each("fixed", breakAtNames);
  if (process.env.BREAK_EVERY_WRITE === "true") each("every", breakEverywhere);
});
