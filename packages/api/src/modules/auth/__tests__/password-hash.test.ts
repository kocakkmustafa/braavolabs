import { afterAll, describe, expect, it } from "vitest";
import bcrypt from "bcryptjs";
import path from "node:path";
import { spawn } from "node:child_process";
import { __testing, comparePassword, hashPassword, shutdownPasswordPool } from "../password-hash";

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
    // Trailing sample: a synchronous main-thread block never lets the interval
    // fire, so the stall only shows as the time since the last tick.
    max = Math.max(max, performance.now() - last);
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

  it("rejects an in-flight compare when its worker dies, then recovers", async () => {
    const hash = bcrypt.hashSync("s3cret", 12);
    const pending = comparePassword("s3cret", hash);
    // Concurrent in-flight jobs on every slot so the killed one is surely busy.
    const others = Array.from({ length: 3 }, () => comparePassword("s3cret", hash).catch((e) => e));
    await new Promise((r) => setTimeout(r, 50));
    await __testing.killWorker(0);
    const settled = await pending.then(
      (v) => ({ ok: true as const, v }),
      (e: Error) => ({ ok: false as const, e }),
    );
    expect(settled.ok).toBe(false);
    await Promise.all(others);
    // Pool reopened a worker: later compares give correct answers.
    expect(await comparePassword("s3cret", bcrypt.hashSync("s3cret", 4))).toBe(true);
    expect(await comparePassword("wrong", bcrypt.hashSync("s3cret", 4))).toBe(false);
  }, 60_000);

  it("lets the process exit on its own after use without shutdown", async () => {
    const dir = path.resolve(__dirname, "..");
    const script =
      'const m=require(process.argv[1]);' +
      '(async()=>{const h=await m.hashPassword("pw",4);' +
      'if(!(await m.comparePassword("pw",h)))process.exit(2);})()';
    const child = spawn(process.execPath, ["--import", "tsx", "-e", script, path.join(dir, "password-hash.ts")], {
      cwd: path.resolve(dir, "../../.."),
      stdio: "ignore",
    });
    const code = await new Promise<number | string | null>((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve("timeout");
      }, 5_000);
      child.on("exit", (c) => {
        clearTimeout(timer);
        resolve(c);
      });
    });
    expect(code).toBe(0);
  }, 15_000);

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
