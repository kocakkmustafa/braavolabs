import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApprovalPauseMarker } from "../approval-resume";
import { executeStep } from "../executor";
import { HandoffInterrupt } from "../../agent/claude";

const { follow, claim, replay, model, step, verify, revoke, finish } = vi.hoisted(() => ({
  follow: vi.fn(), claim: vi.fn(),
  replay: vi.fn(), model: vi.fn(), step: vi.fn(), verify: vi.fn(), revoke: vi.fn(), finish: vi.fn(),
}));
vi.mock("../approved-calls", () => ({ runApprovedPausedCalls: replay, followAskedAgain: follow }));
vi.mock("../../agent/claude", async original => ({
  ...await original<typeof import("../../agent/claude")>(), runAgentLoop: model,
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
vi.mock("../step-cost", () => ({ createStepCostTail: () => ({ finish: vi.fn() }), writeStepCostFloor: vi.fn() }));
vi.mock("../../approval/paid-spend", async original => ({
  ...await original<typeof import("../../approval/paid-spend")>(), loadSpendBudget: async () => undefined,
}));
vi.mock("../../../lib/db", () => ({
  tenantTx: (fn: (tx: unknown) => unknown) => fn({
    runStep: { updateMany: finish }, approval: { updateMany: revoke },
  }),
  prisma: {
    run: { findUnique: async () => ({ id: "run", budgetUsd: 1, pipeline: { company: {
      id: "company", tenantId: "tenant", name: "test",
      agents: [{ id: "current", name: "Writer", role: "writer", tools: ["recall_memory"] }],
    } } }) },
    tenantConnector: { findMany: async () => [] },
    handoffLedger: { findFirst: async () => null },
    approval: { count: async () => 0, findMany: async () => [{ id: "decision", status: "APPROVED" }] },
    runStep: {
      findMany: async () => [{
        id: "paused", status: "PENDING", output: buildApprovalPauseMarker(parked),
        transcript: { kept: 1, messages: [{ role: "user", content: "prior context" }] }, costUsd: 0,
      }],
      updateMany: async ({ data }: { data: { startedAt: Date } }) => {
        claimed = data.startedAt;
        claim(data);
        return { count: 1 };
      },
      findUniqueOrThrow: step, findFirst: verify, update: finish,
    },
  },
}));
let claimed: Date;
let parked = ["decision"];
beforeEach(() => { follow.mockImplementation(async ({ approvalIds, messages }) => ({ approvalIds: [...approvalIds], messages })); });
afterEach(() => { parked = ["decision"]; vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([null, "former", "current"])("checks the paused agent (%s) before approval replay", async agentId => {
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  finish.mockResolvedValue({ count: 1 });
  step.mockImplementation(() => ({ id: "paused", agentId, status: "RUNNING", startedAt: claimed }));
  replay.mockResolvedValue({ outcomes: [] });
  model.mockRejectedValue(new Error("test model boundary"));
  const result = await executeStep("run", { name: "write", agentRole: "writer", order: 0 }, 0, {});
  if (agentId === "current") {
    expect(replay).toHaveBeenCalledOnce();
    expect(model).toHaveBeenCalledOnce();
    const guard = replay.mock.calls[0][0].assertResumeClaim;
    verify.mockResolvedValueOnce({ id: "paused" }).mockResolvedValueOnce(null);
    await guard();
    expect(verify.mock.lastCall![0].where).toMatchObject({ agentId, runId: "run", startedAt: claimed });
    await expect(guard()).rejects.toMatchObject({ lost: true });
    return;
  }
  expect(model).not.toHaveBeenCalled();
  expect(replay).not.toHaveBeenCalled();
  expect(result.status).toBe("FAILED");
  expect(result.reasoning).toContain("original agent");
  expect(revoke).toHaveBeenCalledWith({
    where: { tenantId: "tenant", runId: "run", id: { in: ["decision"] }, status: "APPROVED", consumedAt: null },
    data: { consumedAt: expect.any(Date) },
  });
  expect(finish).toHaveBeenCalledWith(expect.objectContaining({
    where: expect.objectContaining({ id: "paused", agentId, status: "RUNNING", startedAt: claimed }),
    data: expect.objectContaining({ status: "FAILED" }),
  }));
});

it("ONY-05: a run cancelled during the replay parks the step with its approval; no model is asked", async () => {
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  finish.mockResolvedValue({ count: 1 });
  step.mockImplementation(() => ({ id: "paused", agentId: "current", status: "RUNNING", startedAt: claimed }));
  replay.mockRejectedValue(new HandoffInterrupt("run", "CANCELLED", null, 0));
  const result = await executeStep("run", { name: "write", agentRole: "writer", order: 0 }, 0, {});
  expect(result.status).toBe("INTERRUPTED");
  expect(model).not.toHaveBeenCalled();
  expect(revoke).not.toHaveBeenCalled();
});

it("does not revoke the winner's grant after losing the step claim", async () => {
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  step.mockImplementation(() => ({ id: "paused", agentId: "former", status: "RUNNING", startedAt: claimed }));
  finish.mockResolvedValueOnce({ count: 0 });
  const result = await executeStep("run", { name: "write", agentRole: "writer", order: 0 }, 0, {});
  expect(result).toMatchObject({ status: "INTERRUPTED", lostOwnership: true });
  expect(revoke).not.toHaveBeenCalled();
  expect(replay).not.toHaveBeenCalled();
  expect(model).not.toHaveBeenCalled();
});

it.each(["a new card", "a card the step waits for too", ""])("SH-RIGHTS2: the claim keeps the ids and the messages that belong together (asked again: %s)", async (again) => {
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  finish.mockResolvedValue({ count: 1 });
  step.mockImplementation(() => ({ id: "paused", agentId: "current", status: "RUNNING", startedAt: claimed }));
  if (again.includes("too")) parked = ["decision", "newer"];
  const messages = [{ role: "user", content: "names the new card" }];
  if (again) follow.mockResolvedValue({ approvalIds: ["newer"], messages });
  // The worker dies right after the claim: whoever takes over has only what the claim wrote.
  replay.mockRejectedValue(new HandoffInterrupt("run", "CANCELLED", null, 0));
  await executeStep("run", { name: "write", agentRole: "writer", order: 0 }, 0, {});
  const [data] = claim.mock.calls[0]!;
  expect(JSON.stringify(data.output)).toContain(again ? "newer" : "decision");
  if (again) expect(data.transcript).toEqual({ kept: 1, messages });
  else expect(data).not.toHaveProperty("transcript");
});
