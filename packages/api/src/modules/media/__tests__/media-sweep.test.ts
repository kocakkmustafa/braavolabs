/** Pictures past their day are deleted by the server itself: at its start, then every hour, until it stops. */
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const deleteMany = vi.hoisted(() => vi.fn());
const logError = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ prisma: { mediaAsset: { deleteMany } }, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError } }));

import { initMediaSweep, stopMediaSweep } from "../media-assets";

const HOUR = 60 * 60 * 1000;
beforeEach(() => { vi.useFakeTimers({ now: new Date("2027-01-01T00:00:00Z") }); deleteMany.mockReset().mockResolvedValue({ count: 0 }); });
afterEach(() => { stopMediaSweep(); vi.useRealTimers(); });

it("deletes at once and every hour, also after a failed pass; a second start adds nothing, and a stop ends it", async () => {
  deleteMany.mockRejectedValueOnce(new Error("database away"));
  initMediaSweep();
  initMediaSweep();
  await vi.advanceTimersByTimeAsync(0);
  expect(deleteMany).toHaveBeenCalledExactlyOnceWith({ where: { expiresAt: { lte: new Date("2027-01-01T00:00:00Z") } } });
  expect(logError).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(2 * HOUR);
  expect(deleteMany).toHaveBeenCalledTimes(3);
  expect(deleteMany).toHaveBeenLastCalledWith({ where: { expiresAt: { lte: new Date("2027-01-01T02:00:00Z") } } });
  stopMediaSweep();
  await vi.advanceTimersByTimeAsync(3 * HOUR);
  expect(deleteMany).toHaveBeenCalledTimes(3);
});

it("the server starts it once it listens and ends it when it is told to stop", () => {
  const index = readFileSync(new URL("../../../index.ts", import.meta.url), "utf8");
  const listens = index.indexOf("app.listen(");
  const stops = index.indexOf('process.on("SIGTERM"');
  expect(listens).toBeGreaterThan(0);
  expect(stops).toBeGreaterThan(listens);
  expect(index.slice(listens, stops)).toMatch(/^ {2}initMediaSweep\(\);/m);
  expect(index.slice(stops)).toMatch(/^ {2}stopMediaSweep\(\);/m);
});
