/**
 * BRA-111b — createPlannedRun (plan-card start) builds sequential step names from model-written card titles.
 * A title equal to a name the hierarchical runner reserves (`manager:dispatch`, `delegate:*`) is rejected (422)
 * before anything is written; ordinary titles are written as before.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const pipelineCreate = vi.hoisted(() => vi.fn());
const runCreate = vi.hoisted(() => vi.fn());
const tenantTxMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  tenantTx: (fn: (tx: unknown) => unknown) => tenantTxMock(fn),
}));

import { createPlannedRun } from "../start";

const card = (titles: string[]) =>
  ({
    title: "Plan",
    goal: "g",
    risk: "low",
    budget: {},
    steps: titles.map((title) => ({ title, tool: null, risk: "low", needsApproval: false })),
  }) as never;

const input = (titles: string[]) => ({
  tenantId: "tenant-1",
  workspaceId: "co-1",
  agentRole: "worker",
  card: card(titles),
  planHash: "h",
  idempotencyKey: "k",
  budget: {} as never,
});

beforeEach(() => {
  vi.clearAllMocks();
  pipelineCreate.mockResolvedValue({ id: "pipe-1" });
  runCreate.mockResolvedValue({ id: "run-1", status: "PENDING" });
  tenantTxMock.mockImplementation((fn: (tx: unknown) => unknown) =>
    fn({ pipeline: { create: pipelineCreate }, run: { create: runCreate } }),
  );
});

describe("createPlannedRun — reserved step names", () => {
  it.each(["manager:dispatch", "Manager:Dispatch", "delegate:x"])("card title %j → 422, no transaction", async (title) => {
    await expect(createPlannedRun(input(["ok", title]))).rejects.toMatchObject({ statusCode: 422 });
    expect(tenantTxMock).not.toHaveBeenCalled();
    expect(pipelineCreate).not.toHaveBeenCalled();
  });

  it("ordinary titles are written as step names", async () => {
    const out = await createPlannedRun(input(["Collect data", "Summarise"]));
    expect(out).toEqual({ runId: "run-1", pipelineId: "pipe-1", state: "PENDING" });
    const data = pipelineCreate.mock.calls[0][0].data as { steps: Array<{ name: string }>; pipelineType: string };
    expect(data.pipelineType).toBe("SEQUENTIAL");
    expect(data.steps.map((s) => s.name)).toEqual(["Collect data", "Summarise"]);
  });
});
