/**
 * MOB-04: where a run is worked on, for GET /runs and GET /runs/:id, with the server loop in ANOTHER process.
 * The router below is the API process. `worker()` loads a second copy of the module: it shares only the fake Redis.
 * The assignment rows themselves are proven against PostgreSQL in run-host.db.test.ts.
 */
import type { Router } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const m = vi.hoisted(() => ({
  store: new Map<string, string>(),
  calls: [] as unknown[][],
  loads: 0,
  redis: { status: "ready", set: vi.fn(), del: vi.fn(), mget: vi.fn() },
  runs: vi.fn(),
  run: vi.fn(),
  steps: vi.fn(),
  assigned: vi.fn(),
  computer: vi.fn(),
  usage: vi.fn(),
  session: vi.fn(),
}));
vi.mock("../../../lib/redis", () => {
  m.loads += 1;
  return { redis: m.redis };
});
vi.mock("../../../lib/db", () => ({
  prisma: { run: { findMany: m.runs, findUnique: m.run }, runStep: { findMany: m.steps } },
}));
vi.mock("../execution-assignment", async (o) => ({
  ...(await o<typeof import("../execution-assignment")>()),
  assignedRuns: m.assigned,
  attemptSession: m.session,
  computerLocation: m.computer,
}));
vi.mock("../work-session-usage", () => ({ readWorkSessionUsage: m.usage }));
vi.mock("../receipt-usage", () => ({ readReceiptUsage: vi.fn().mockResolvedValue({}) }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../../config/env", () => ({ env: { NODE_ENV: "development", OFFLINE_MODE: false, CLAUDE_MODEL: "claude-sonnet-4-5" } }));

import { runRouter } from "../router";

type Row = Record<string, unknown>;
type Body = { runs: Row[] } & Row;
const at = new Date("2026-12-24T10:00:00.123Z");
const actor = { tenantId: "tenant-1", userId: "user-1" };

async function get(path: "/" | "/:id") {
  type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: { handle: (...a: unknown[]) => unknown }[] } };
  const layer = (runRouter as unknown as Router & { stack: Layer[] }).stack.find((l) => l.route?.path === path && l.route.methods.get);
  const res = { set: vi.fn(), json: vi.fn() };
  const next = vi.fn();
  await layer!.route!.stack.at(-1)!.handle({ auth: { ...actor, role: "MEMBER" }, params: { id: "run-1" }, query: {}, body: {} }, res, next);
  expect(next).not.toHaveBeenCalled();
  return { body: res.json.mock.calls[0]![0] as Body, set: res.set };
}
const list = async () => (await get("/")).body.runs.map((r) => r.executionHost);
const detail = async () => (await get("/:id")).body;

const listRow = (id: string, status = "RUNNING") => ({
  id,
  status,
  state: null,
  resultStatus: null,
  heartbeatAt: new Date(),
  createdAt: at,
  steps: [],
  approvals: [],
  pipeline: { id: "p", name: "P", company: { id: "c", name: "C" } },
});
const step = (id = "step-1", runId = "run-1", startedAt: Date | null = at, ownerUserId: string | null = "user-1") => ({
  id,
  runId,
  status: "RUNNING",
  startedAt,
  run: { ownerUserId },
});
const detailRow = (steps: Row[]) => ({
  id: "run-1",
  status: "RUNNING",
  steps: steps.map((s) => ({ ...s, stepIndex: 0, toolCalls: [] })),
  approvals: [],
  pipeline: { id: "p", companyId: "c", company: { tenantId: "tenant-1", config: {} } },
});
const show = (...steps: ReturnType<typeof step>[]) => {
  m.steps.mockResolvedValue(steps);
  m.run.mockResolvedValue(detailRow(steps));
};

/** A second server process: its own memory, the same Redis. */
async function worker(claim: { tenantId?: string; runId?: string; runStepId?: string; claimStartedAt?: Date } = {}) {
  vi.resetModules();
  const { observeServerLoop } = await import("../execution-host");
  return observeServerLoop({ tenantId: "tenant-1", runId: "run-1", runStepId: "step-1", claimStartedAt: at, ...claim })!;
}
const written = (n = 1) => vi.waitFor(() => expect(m.store.size).toBe(n));

beforeEach(() => {
  vi.clearAllMocks();
  m.store.clear();
  m.calls.length = 0;
  m.redis.status = "ready";
  m.redis.set.mockImplementation(async (k: string, v: string, ...rest: unknown[]) => {
    m.calls.push(["set", k, ...rest]);
    m.store.set(k, v);
  });
  m.redis.del.mockImplementation(async (k: string) => {
    m.calls.push(["del", k]);
    m.store.delete(k);
  });
  m.redis.mget.mockImplementation(async (ks: string[]) => ks.map((k) => m.store.get(k) ?? null));
  m.session.mockResolvedValue({ sessionId: "s", revision: 1, closed: false });
  m.assigned.mockResolvedValue(new Map());
  m.computer.mockResolvedValue(null);
  m.usage.mockResolvedValue({ sessionId: "s", revision: 1, closed: false });
  m.runs.mockResolvedValue([listRow("run-1")]);
  show(step());
  vi.stubEnv("RUN_EXECUTION_HOST", "true");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("a server loop in another process", () => {
  it("reads server from its marker until the loop closes", async () => {
    expect(await list()).toEqual(["unknown"]);
    const loop = await worker();
    expect(await list()).toEqual(["unknown"]); // registered, no turn yet
    loop.turn();
    await written();
    expect(m.calls[0]).toEqual(["set", expect.stringMatching(/^run:server-loop:v1:[0-9a-f]{64}$/), "PX", 60_000]);
    expect(await list()).toEqual(["server"]);
    expect((await detail()).executionHost).toBe("server");
    loop.close();
    await written(0);
    expect(await list()).toEqual(["unknown"]);
    expect((await detail()).executionHost).toBe("unknown");
  });

  it("never proves another tenant, run, step or attempt", async () => {
    for (const other of [
      { tenantId: "tenant-2" },
      { runId: "run-2" },
      { runStepId: "step-2" },
      { claimStartedAt: new Date(at.getTime() + 1) }, // a retry has a new startedAt
    ]) {
      const loop = await worker(other);
      loop.turn();
      await written();
      expect(await list()).toEqual(["unknown"]);
      expect((await detail()).executionHost).toBe("unknown");
      loop.close();
      await written(0);
    }
  });

  it("needs every running step", async () => {
    const one = await worker();
    one.turn();
    show(step(), step("step-2"));
    await written();
    expect(await list()).toEqual(["unknown"]);
    const two = await worker({ runStepId: "step-2" });
    two.turn();
    await written(2);
    expect(await list()).toEqual(["server"]);
    show(step(), step("step-2", "run-1", null));
    expect(await list()).toEqual(["unknown"]);
    show();
    expect(await list()).toEqual(["unknown"]);
  });

  it("sends the delete after a write that is still in flight, and only when something was written", async () => {
    const silent = await worker();
    silent.close();
    const loop = await worker();
    loop.turn();
    loop.close();
    loop.close();
    loop.turn();
    await vi.waitFor(() => expect(m.calls).toHaveLength(2));
    expect(m.calls.map((c) => c[0])).toEqual(["set", "del"]);
    expect(m.store.size).toBe(0);
  });

  it("does not trust a marker that reached Redis late", async () => {
    const loop = await worker();
    loop.turn();
    await written();
    for (const [k] of m.store) m.store.set(k, String(Date.now() - 60_001));
    expect(await list()).toEqual(["unknown"]);
    for (const [k] of m.store) m.store.set(k, "yes");
    expect(await list()).toEqual(["unknown"]);
  });
});

describe("Redis fails", () => {
  it("does not disturb the loop and reads unknown", async () => {
    m.redis.set.mockRejectedValue(new Error("down"));
    m.redis.del.mockImplementation(() => {
      throw new Error("down");
    });
    m.redis.mget.mockRejectedValue(new Error("down"));
    const loop = await worker();
    expect(() => {
      loop.turn();
      loop.close();
    }).not.toThrow();
    await vi.waitFor(() => expect(m.redis.del).toHaveBeenCalled());
    expect(await list()).toEqual(["unknown"]);
  });

  it("answers unknown within the bound when the read hangs", async () => {
    m.redis.mget.mockReturnValue(new Promise(() => {}));
    const start = performance.now();
    expect(await list()).toEqual(["unknown"]);
    const took = performance.now() - start;
    expect(took).toBeGreaterThan(400);
    expect(took).toBeLessThan(5_000);
  });

  it("does not queue reads on a client that is not connected", async () => {
    m.redis.status = "reconnecting";
    expect(await list()).toEqual(["unknown"]);
    expect(m.redis.mget).not.toHaveBeenCalled();
  });
});

describe("GET /runs", () => {
  it("marks RUNNING rows only, with one step query and one Redis read for the page", async () => {
    m.runs.mockResolvedValue([listRow("run-1"), listRow("run-2"), listRow("run-3", "COMPLETED")]);
    show(step(), step("step-2", "run-2"));
    const loop = await worker();
    loop.turn();
    await written();
    const { body, set } = await get("/");
    expect(body.runs.map((r) => r.executionHost)).toEqual(["server", "unknown", undefined]);
    expect(body.runs[2]).not.toHaveProperty("executionHost");
    expect(JSON.stringify(body)).not.toContain("ownerUserId");
    expect(set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    expect(m.steps).toHaveBeenCalledTimes(1);
    expect(m.steps.mock.calls[0]![0].where).toEqual({
      run: { pipeline: { company: { tenantId: "tenant-1" } } },
      runId: { in: ["run-1", "run-2"] },
      status: "RUNNING",
    });
    expect(m.redis.mget).toHaveBeenCalledTimes(1);
    expect(m.assigned).not.toHaveBeenCalled();
  });

  it("asks nothing for a page without a running row, but is still not stored", async () => {
    m.runs.mockResolvedValue([listRow("run-1", "COMPLETED")]);
    const { set } = await get("/");
    expect(set).toHaveBeenCalledWith("Cache-Control", "private, no-store");
    expect(m.steps).not.toHaveBeenCalled();
    expect(m.redis.mget).not.toHaveBeenCalled();
  });

  it("still answers when the steps or the assignments cannot be read", async () => {
    const loop = await worker();
    loop.turn();
    await written();
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    m.assigned.mockRejectedValueOnce(new Error("synthetic"));
    expect(await list()).toEqual(["unknown"]);
    m.steps.mockRejectedValueOnce(new Error("synthetic"));
    expect(await list()).toEqual(["unknown"]);
    expect(await list()).toEqual(["server"]);
  });

  it("adds no field, no query, no Redis traffic and no header while the switch is off", async () => {
    vi.stubEnv("RUN_EXECUTION_HOST", "false");
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    const loads = m.loads;
    expect(await worker()).toBeUndefined();
    expect(m.loads).toBe(loads);
    const { body, set } = await get("/");
    expect(body.runs[0]).not.toHaveProperty("executionHost");
    expect(set).not.toHaveBeenCalled();
    expect(await detail()).not.toHaveProperty("executionHost");
    for (const f of [m.steps, m.assigned, m.computer, m.redis.mget, m.redis.set, m.redis.del]) expect(f).not.toHaveBeenCalled();
  });
});

describe("with computer assignment on", () => {
  beforeEach(() => {
    vi.stubEnv("COMPUTER_ASSIGNMENTS", "true");
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    vi.stubEnv("WORK_SESSIONS", "true");
  });

  it("a proven server loop without an assignment reads server; a waiting computer step reads unknown", async () => {
    expect(await list()).toEqual(["unknown"]);
    expect((await detail()).executionHost).toBe("unknown");
    const loop = await worker();
    loop.turn();
    await written();
    expect(await list()).toEqual(["server"]);
    const body = await detail();
    expect(body.executionHost).toBe("server");
    expect(body).not.toHaveProperty("executorState");
    expect(m.assigned).toHaveBeenLastCalledWith("tenant-1", [{ runId: "run-1", stepId: "step-1", attempt: at }]);
  });

  it("an assigned attempt never reads server", async () => {
    const loop = await worker();
    loop.turn();
    await written();
    m.assigned.mockResolvedValue(new Map([["run-1", true]]));
    expect(await list()).toEqual(["unknown"]);
    expect((await detail()).executionHost).toBe("unknown");
    m.assigned.mockRejectedValue(new Error("synthetic"));
    expect((await detail()).executionHost).toBe("unknown");
  });

  it("shows the owner the word computer and nothing else; others and an unread session get unknown", async () => {
    m.assigned.mockResolvedValue(new Map([["run-1", true]]));
    m.computer.mockResolvedValue({ executionHost: "computer", executionAssignment: { computer: "0123456789ab" } });
    const { body } = await get("/");
    expect(body.runs[0]!.executionHost).toBe("computer");
    expect(JSON.stringify(body)).not.toMatch(/0123456789ab|executionAssignment|ownerUserId/);
    expect(m.computer.mock.calls[0]!.slice(0, 1)).toEqual([expect.objectContaining(actor)]);

    m.computer.mockClear();
    expect(m.usage).not.toHaveBeenCalled(); // never the costs of a whole session for one word
    m.session.mockClear();
    show(step("step-1", "run-1", at, "user-2"));
    expect(await list()).toEqual(["unknown"]);
    show(step());
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    expect(await list()).toEqual(["unknown"]);
    expect(m.usage).not.toHaveBeenCalled();
    expect(m.session).not.toHaveBeenCalled();
    expect(m.computer).not.toHaveBeenCalled();
  });

  it("looks closer only at live leases, so ended ones on a full page cost nothing", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => `run-${i}`);
    m.runs.mockResolvedValue(ids.map((id) => listRow(id)));
    show(...ids.map((id) => step(`step-${id}`, id)));
    m.assigned.mockResolvedValue(new Map(ids.map((id) => [id, id === "run-7"])));
    m.computer.mockResolvedValue({ executionHost: "computer" });
    expect(await list()).toEqual(ids.map((id) => (id === "run-7" ? "computer" : "unknown")));
    expect(m.session.mock.calls).toEqual([[expect.objectContaining(actor), "run-7"]]);
    expect(m.computer).toHaveBeenCalledTimes(1);
    expect(m.assigned).toHaveBeenCalledTimes(1);
  });
});
