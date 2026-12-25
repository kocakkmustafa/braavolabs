import { expect, it } from "vitest";
import { batchOf, RESUME_SWEEP_BATCH, RESUME_SWEEP_INTERVAL_MS } from "../sweep-batch";

it("one tick looks at the newest and goes on through the older ones: none is left out for ever", () => {
  const few = Array.from({ length: RESUME_SWEEP_BATCH }, (_, i) => i);
  expect(batchOf(few, 0)).toBe(few);
  const many = Array.from({ length: 173 }, (_, i) => i);
  const seen = new Set<number>();
  for (let tick = 1000; tick < 1006; tick++) {
    const batch = batchOf(many, tick * RESUME_SWEEP_INTERVAL_MS);
    expect(new Set(batch).size).toBe(RESUME_SWEEP_BATCH);
    expect(batch.slice(0, 25)).toEqual(many.slice(0, 25));
    batch.forEach((i) => seen.add(i));
  }
  expect(seen.size).toBe(many.length);
});
