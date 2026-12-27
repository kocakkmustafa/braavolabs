/**
 * BRA-227 PR-4b r2 (R1, unit): a paid call whose outcome is UNKNOWN is recorded on the approval as UNKNOWN (approval.run_outcome_unknown),
 * never as NOT_RUN / approval.run_skipped; the race rules; the resume note never tells the model to call again.
 */
import { ResumeClaimError } from "../../agent/resume-claim";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  mcp: false,
  type: "SPEND",
  existingExecution: undefined as unknown,
  updateMany: vi.fn(),
  checkpoint: vi.fn().mockResolvedValue({ count: 1 }),
  activityCreate: vi.fn(),
  dispatch: vi.fn(),
  rateLimit: vi.fn().mockResolvedValue(null),
  execResult: {} as Record<string, unknown>,
}));
const APPROVAL_ID = "apr-1";

vi.mock("../../../lib/db", () => ({
  prisma: {
    approval: {
      findMany: async () => [{ id: APPROVAL_ID, status: "APPROVED", type: h.type, consumedAt: h.mcp && h.existingExecution ? new Date(0) : null, metadata: { execution: h.existingExecution, toolName: h.mcp ? "mcp_demo_send" : "generate_image", input: { companyId: "c", prompt: "p" } } }],
      findFirst: async () => ({ metadata: { toolName: "generate_image", ...(h.existingExecution ? { execution: h.existingExecution } : {}) } }),
      updateMany: (...a: unknown[]) => h.updateMany(...a),
    },
    run: { findFirst: async () => ({ status: "RUNNING" }) },
    runStep: { findFirst: async () => ({ transcript: {} }), updateMany: h.checkpoint },
    activityLog: { create: (...a: unknown[]) => h.activityCreate(...a) },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../agent/tool-executor", () => ({
  executeTool: async () => { h.dispatch(); return h.execResult; },
  toolRateLimitError: h.rateLimit,
}));

import { runApprovedPausedCalls } from "../approved-calls";
import { buildApprovalResumeGuidance } from "../approval-resume";
import { approvalPauseText } from "../../agent/approval-pause";

const claimedAt = new Date();
const run = (assertResumeClaim?: () => Promise<void>, allowedToolNames: unknown = ["generate_image"]) =>
  runApprovedPausedCalls({
    assertResumeClaim,
    claimStartedAt: claimedAt, runId: "run-1", runStepId: "step-1", tenantId: "tenant-a", companyId: "company-a", allowedToolNames, approvalIds: [APPROVAL_ID],
    ...(h.mcp ? { extraTools: new Map([["mcp_demo_send", { name: "mcp_demo_send" } as never]]) } : {}),
    messages: [{ role: "user", content: "go" }, { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(APPROVAL_ID) }) }] as never,
  });
const UNKNOWN_RES = { output: {}, status: "FAILED", durationMs: 1, error: "the provider did not answer in time", outcomeUnknown: true, toolCallId: "tc-1" };
const recordedState = () => (h.updateMany.mock.calls[0]?.[0] as { data: { metadata: { execution: { state: string } } } } | undefined)?.data.metadata.execution.state;

beforeEach(() => {
  vi.clearAllMocks();
  h.mcp = false;
  h.type = "SPEND";
  h.existingExecution = undefined;
  h.execResult = { ...UNKNOWN_RES };
});

describe("approved replay checks the current agent tool list", () => {
  it.each([
    { stored: "generate_image" },
    { stored: "generate_image_preview" },
    { stored: null },
    { stored: { name: "generate_image" } },
    { stored: ["generate_image_preview"] },
  ])("requires exact array membership for a static tool (#%#)", async ({ stored }) => {
    const out = await run(undefined, stored);
    expect(h.rateLimit).not.toHaveBeenCalled();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(out.outcomes[0]).toMatchObject({ state: "NOT_RUN", error: "the tool is no longer available to this agent" });
    expect(recordedState()).toBe("NOT_RUN");
    expect(h.activityCreate.mock.calls[0][0].data.action).toBe("approval.run_skipped");
    expect(out.messages.find(m => m.role === "tool")!.content).not.toContain("replayableApprovalId");
  });
});

describe("a question a person answered", () => {
  it("runs nothing, and its result does not say that something may have happened or that it must not be asked again", async () => {
    h.type = "INPUT";
    const out = await run();
    expect(h.dispatch).not.toHaveBeenCalled();
    expect(out.outcomes[0].state).toBe("NOT_RUN");
    const { content } = out.messages.find(m => m.role === "tool")!;
    expect(content).toContain("answered");
    expect(content).not.toMatch(/may be unknown|Do not repeat/);
  });
});

describe("a control of an outside automation that a person allowed", () => {
  it("is not told as not run: the decision sent it, and its result stands in a message of its own", async () => {
    h.type = "EXTERNAL_CONTROL";
    const out = await run();
    expect(h.dispatch).not.toHaveBeenCalled();
    const { content } = out.messages.find(m => m.role === "tool")!;
    expect(content).not.toMatch(/was not run|not a replayable/);
    expect(content).toContain("messages below");
    expect(content).toContain("Do not repeat");
  });
});

describe("R1 an UNKNOWN paid outcome is recorded as UNKNOWN", () => {
  it("approval metadata.execution.state = UNKNOWN; log action approval.run_outcome_unknown (not approval.run_skipped)", async () => {
    const out = await run();
    expect(out.outcomes[0].state).toBe("UNKNOWN");
    expect(h.checkpoint).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: "step-1", status: "RUNNING", startedAt: claimedAt }),
    }));
    expect(out.outcomes[0].mayHaveRun).toBe(true);
    expect(recordedState()).toBe("UNKNOWN");
    const actions = h.activityCreate.mock.calls.map((c) => (c[0] as { data: { action: string } }).data.action);
    expect(actions).toEqual(["approval.run_outcome_unknown"]);
    expect((h.activityCreate.mock.calls[0][0] as { data: { details: { state: string } } }).data.details.state).toBe("UNKNOWN");
  });
  it("the text the model gets is byte for byte what it was, and carries no replayable marker", async () => {
    const out = await run();
    const tool = out.messages.find((m) => m.role === "tool")!;
    expect(tool.content).toBe(JSON.stringify({ error: "The approved action may have run (its approval was already used), but its result was not recorded; the outcome is unknown. Do not repeat it without asking the user." }));
    expect(tool.content).not.toContain("replayableApprovalId");
  });
  it("race: UNKNOWN never overwrites a recorded RAN or FAILED", async () => {
    for (const s of ["RAN", "FAILED"]) {
      h.updateMany.mockClear(); h.activityCreate.mockClear();
      h.existingExecution = { state: s, at: new Date().toISOString() };
      await run();
      expect(h.updateMany, s).not.toHaveBeenCalled();
      expect(h.activityCreate, s).not.toHaveBeenCalled();
    }
  });
  it("race: NOT_RUN never overwrites a recorded UNKNOWN", async () => {
    h.existingExecution = { state: "UNKNOWN", at: new Date().toISOString() };
    h.execResult = { output: null, status: "FAILED", durationMs: 1, error: "refused", paidRefused: true };
    await run();
    expect(h.updateMany).not.toHaveBeenCalled();
  });
  it("a clock failure before the grant claim keeps the approval available for retry", async () => {
    h.execResult = { output: null, status: "FAILED", durationMs: 1, error: "clock unavailable", grantClockUnavailable: true };
    const out = await run();
    expect(recordedState()).toBe("NOT_RUN");
    expect(JSON.parse(out.messages.find(m => m.role === "tool")!.content as string).replayableApprovalId).toBe(APPROVAL_ID);
  });
  it("a plain NOT_RUN on a clean approval is still recorded NOT_RUN / approval.run_skipped (unchanged)", async () => {
    h.execResult = { output: null, status: "FAILED", durationMs: 1, error: "refused", paidRefused: true };
    await run();
    expect(recordedState()).toBe("NOT_RUN");
    expect((h.activityCreate.mock.calls[0][0] as { data: { action: string } }).data.action).toBe("approval.run_skipped");
  });
});

describe("R1 reader: the resume note for an UNKNOWN approval never says to call again", () => {
  it("UNKNOWN -> 'MAY HAVE RUN ... outcome is unknown ... Do NOT call it again'", () => {
    const text = buildApprovalResumeGuidance([{ id: APPROVAL_ID, status: "APPROVED", type: "SPEND", toolName: "generate_image", execution: { state: "UNKNOWN" as never, mayHaveRun: true } }]);
    expect(text).toMatch(/MAY HAVE RUN/);
    expect(text).toMatch(/outcome is unknown/);
    expect(text).toMatch(/Do NOT call it again/);
    expect(text).not.toMatch(/Call it again with exactly the same input/);
  });
});

it("ONY-05: the interrupt of a cancelled run ends the replay as such: nothing runs, nothing is recorded as an internal error", async () => {
  const cancelled = Object.assign(new Error("cancelled"), { name: "HandoffInterrupt" });
  const check = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(cancelled);
  await expect(run(check)).rejects.toBe(cancelled);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.updateMany).not.toHaveBeenCalled();
  expect(h.checkpoint).not.toHaveBeenCalled();
});

it("BRA-316: losing the claim during replay preflight must not run or record a tool", async () => {
  const lost = new ResumeClaimError(true);
  const check = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(lost);
  await expect(run(check)).rejects.toBe(lost);
  expect(h.dispatch).not.toHaveBeenCalled();
  expect(h.updateMany).not.toHaveBeenCalled();
  expect(h.checkpoint).not.toHaveBeenCalled();
});

describe("MCP recovery", () => {
  it("preserves guidance on checkpoint recovery without spending a second grant", async () => {
    const { missingSession } = await import("../../../lib/mcp-recovery");
    h.mcp = true;
    h.execResult = { status: "FAILED", error: missingSession };
    const first = await run(undefined, ["mcp_demo_send"]);
    expect(recordedState()).toBe("UNKNOWN");
    h.existingExecution = h.updateMany.mock.calls[0][0].data.metadata.execution;
    const resumed = await run(undefined, ["mcp_demo_send"]);
    for (const out of [first, resumed]) {
      expect(out.outcomes[0]).toMatchObject({ state: "UNKNOWN", mayHaveRun: true });
      expect(JSON.parse(String(out.messages[1].content))).toEqual({ error: missingSession });
    }
    expect(h.dispatch).toHaveBeenCalledTimes(1);
  });
});
