/** The server looks for finished videos every minute until it stops; a look that takes longer is not doubled. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ prisma: { mediaAsset: { findMany } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../integration/checker", () => ({ getActiveIntegration: vi.fn() }));

import { initVideoFetch, stopVideoFetch } from "../kept-video";

const MINUTE = 60_000;
beforeEach(() => { vi.useFakeTimers(); findMany.mockReset().mockResolvedValue([]); });
afterEach(() => { stopVideoFetch(); vi.useRealTimers(); });

it("looks every minute, also after a failed look, not twice at once, and no more after a stop", async () => {
  findMany.mockRejectedValueOnce(new Error("database away"));
  initVideoFetch();
  initVideoFetch();
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  expect(findMany).toHaveBeenCalledTimes(2);
  let done!: (rows: never[]) => void;
  findMany.mockImplementationOnce(() => new Promise((resolve) => { done = resolve; }));
  await vi.advanceTimersByTimeAsync(3 * MINUTE);
  expect(findMany).toHaveBeenCalledTimes(3);
  done([]);
  await vi.advanceTimersByTimeAsync(MINUTE);
  expect(findMany).toHaveBeenCalledTimes(4);
  stopVideoFetch();
  await vi.advanceTimersByTimeAsync(5 * MINUTE);
  expect(findMany).toHaveBeenCalledTimes(4);
});

it("the server starts it once it listens and ends it when it is told to stop", () => {
  const index = readFileSync(new URL("../../../index.ts", import.meta.url), "utf8");
  const listens = index.indexOf("app.listen(");
  const stops = index.indexOf('process.on("SIGTERM"');
  expect(index.slice(listens, stops)).toMatch(/^ {2}initVideoFetch\(\);/m);
  expect(index.slice(stops)).toMatch(/^ {2}stopVideoFetch\(\);/m);
});
