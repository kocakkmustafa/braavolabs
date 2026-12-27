import { beforeEach, expect, it, vi } from "vitest";

// An approval anchor that cannot be closed: tried again, then said, and never thrown at whoever closes it.
const scoped = vi.hoisted(() => vi.fn());
const warn = vi.hoisted(() => vi.fn());
vi.mock("../execution-assignment", async original => ({ ...await original<object>(), scoped }));
vi.mock("../../../lib/logger", () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { closeGrantAnchor, overMeanwhile, takeBackQuestions } = await import("../execution-grant-request");
const actor = { tenantId: "t", userId: "u" };
const down = () => Promise.reject(new Error("a private word"));
beforeEach(() => { scoped.mockReset().mockResolvedValue({ count: 1 }); warn.mockReset(); });

it("closes at the second try and says nothing", async () => {
  scoped.mockImplementationOnce(down);
  expect(await closeGrantAnchor(actor, "pex_1")).toBe(true);
  expect(scoped).toHaveBeenCalledTimes(2);
  expect(warn).not.toHaveBeenCalled();
});

it("two failures are said with the run and the kind of the error only", async () => {
  scoped.mockImplementation(down);
  expect(await closeGrantAnchor(actor, "pex_1")).toBe(false);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ runId: "pex_1", err: "Error" }, expect.stringContaining("not closed"));
});

it("touches no other run", async () => {
  expect(await closeGrantAnchor(actor, "run-1")).toBe(true);
  expect(scoped).not.toHaveBeenCalled();
});

it("questions that cannot be taken back are said, and their runs are closed all the same", async () => {
  const transaction = vi.fn(down);
  await takeBackQuestions(transaction as never, actor, ["pex_1", "pex_2"]);
  expect(transaction).toHaveBeenCalledTimes(2);
  expect(warn).toHaveBeenCalledExactlyOnceWith({ runIds: ["pex_1", "pex_2"], err: "Error" }, expect.any(String));
  expect(scoped).toHaveBeenCalledTimes(2);
});

it("work is over only when two looks say so; a look that fails says nothing", async () => {
  expect(await overMeanwhile(async () => false)).toBe(true);
  const stands = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await overMeanwhile(stands)).toBe(false);
  expect(await overMeanwhile(down)).toBe(false);
});
