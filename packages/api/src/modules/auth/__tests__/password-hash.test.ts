import { afterAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import { comparePassword, hashPassword, shutdownPasswordPool } from "../password-hash";

const COST12 = bcrypt.hashSync("correct horse", 12);

afterAll(async () => {
  await shutdownPasswordPool();
});

/** Max gap between 10 ms ticks on the main thread while `work` runs. */
async function maxTickGap(work: () => Promise<unknown>): Promise<number> {
  let last = performance.now();
  let max = 0;
  const t = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last);
    last = now;
  }, 10);
  try {
    await work();
  } finally {
    clearInterval(t);
  }
  return max;
}

describe("password-hash", () => {
  it("does not block the event loop during 5 concurrent cost-12 compares", async () => {
    const gap = await maxTickGap(() =>
      Promise.all(Array.from({ length: 5 }, () => comparePassword("correct horse", COST12))),
    );
    // Main-thread bcryptjs cost 12 stalls the loop for hundreds of ms per compare.
    expect(gap).toBeLessThan(200);
  }, 60_000);

  it("verifies right and wrong passwords against an existing bcryptjs hash", async () => {
    const existing = bcrypt.hashSync("s3cret", 6);
    expect(await comparePassword("s3cret", existing)).toBe(true);
    expect(await comparePassword("nope", existing)).toBe(false);
  });

  it("produces bcryptjs-compatible $2 hashes at the requested cost", async () => {
    const h = await hashPassword("pw-123", 6);
    expect(h).toMatch(/^\$2[aby]\$06\$/);
    expect(bcrypt.compareSync("pw-123", h)).toBe(true);
  });

  it("rejects (never resolves true) on a worker-side error", async () => {
    // Invalid cost makes bcryptjs throw inside the worker.
    await expect(hashPassword("x", "abc" as unknown as number)).rejects.toThrow(/worker error/);
    // Pool stays usable afterwards.
    expect(await comparePassword("s3cret", bcrypt.hashSync("s3cret", 4))).toBe(true);
  });

  it("rejects compare on a malformed hash instead of returning true", async () => {
    await expect(comparePassword("x", 12345 as unknown as string)).rejects.toThrow();
  });
});
