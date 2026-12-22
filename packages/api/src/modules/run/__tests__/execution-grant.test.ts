import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { canonicalAction, computeActionHash } from "../../approval/exact-action";

// Pure unit scope: no database or Redis. The DB test covers the real path.
const readSettlement = vi.hoisted(() => vi.fn());
vi.mock("../executor-dispatch", () => ({
  readSettlement,
  executorContractEnabled: () => process.env.RUN_EXECUTION_HOST === "true" &&
    process.env.COMPUTER_ASSIGNMENTS === "true" && process.env.EXECUTOR_CONTRACT === "true",
}));
const db = vi.hoisted(() => ({ run: { findFirst: vi.fn() }, activityLog: { create: vi.fn() } }));
const logError = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/paired-outbox", () => ({ issuePairedGrant: vi.fn(), pairedOutbox: vi.fn() }));
vi.mock("../../approval/grant-clock", () => ({ grantClockIn: vi.fn() }));
vi.mock("../../../lib/db", () => ({ prisma: db }));
vi.mock("../../../lib/logger", () => ({ logger: { error: logError } }));
import { consumeExecutionGrant, executionAction, executionGrantAuthorizes, executionGrantEnabled, executionTool,
  requestExecutionGrant } from "../execution-grant";
import { runWithTenant } from "../../../lib/tenant-context";

const tenantId = "t1";
const approvalRunId = "approval-run";
const effect = {
  effectId: randomUUID(), effectHash: "a".repeat(64), assignmentId: randomUUID(), computerId: randomUUID(),
  runId: "exec-run", stepId: "step-1", attemptMs: 1_766_000_000_000, sessionId: randomUUID(),
};
const readback = (over: Record<string, unknown> = {}) => ({
  status: "unknown" as const, effectId: effect.effectId, effectHash: effect.effectHash, assignmentId: effect.assignmentId,
  computerId: effect.computerId, runId: effect.runId, stepId: effect.stepId, attempt: new Date(effect.attemptMs).toISOString(),
  sessionId: effect.sessionId, dispatchedAt: new Date().toISOString(), ...over,
}) as Parameters<typeof executionGrantAuthorizes>[1]["readback"];
const input = { op: "execute", relaySessionId: "relay-1", localTaskId: effect.assignmentId, localActionId: "act-1", effect };
const action = executionAction(tenantId, approvalRunId, input);
const review = canonicalAction(action);
const expected = (over: Partial<Parameters<typeof executionGrantAuthorizes>[1]> = {}) =>
  ({ tenantId, approvalRunId, actionHash: computeActionHash(action), readback: readback(), ...over });

afterEach(() => vi.unstubAllEnvs());

describe("MOB-02 execution grant", () => {
  it("is its own tool with no amount", () => {
    expect(action).toMatchObject({ type: "SPEND", toolName: executionTool, amountUsd: null, runId: approvalRunId });
    expect(executionTool).not.toBe("pipeline.step.review.v1");
    expect(executionTool).not.toBe("computer.click.v1");
  });

  it("authorizes only the exact unknown effect it binds", () => {
    expect(executionGrantAuthorizes(review, expected())).toBe(true);
  });

  it("refuses a step review or a click grant over the same bytes", () => {
    for (const toolName of ["pipeline.step.review.v1", "computer.click.v1"]) {
      const other = canonicalAction({ ...action, toolName });
      expect(executionGrantAuthorizes(other, expected({ actionHash: computeActionHash({ ...action, toolName }) }))).toBe(false);
    }
    // A paired step review never carries an effect at all.
    const stepReview = { tenantId, runId: approvalRunId, type: "SPEND", toolName: "pipeline.step.review.v1", amountUsd: null,
      input: { stepIndex: 0, stepName: "s", agentRole: "r", config: { needsApproval: true } } };
    expect(executionGrantAuthorizes(canonicalAction(stepReview), expected({ actionHash: computeActionHash(stepReview) }))).toBe(false);
  });

  it("refuses a settled, missing or different effect", () => {
    expect(executionGrantAuthorizes(review, expected({ readback: null }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ readback: readback({ status: "settled" }) }))).toBe(false);
    for (const field of ["effectId", "assignmentId", "computerId", "sessionId"])
      expect(executionGrantAuthorizes(review, expected({ readback: readback({ [field]: randomUUID() }) }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ readback: readback({ effectHash: "b".repeat(64) }) }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ readback: readback({ stepId: "step-2" }) }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ readback: readback({ runId: "other-run" }) }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ readback: readback({ attempt: new Date(effect.attemptMs + 1).toISOString() }) }))).toBe(false);
  });

  it("refuses another tenant, approval run, hash or non-canonical bytes", () => {
    expect(executionGrantAuthorizes(review, expected({ tenantId: "t2" }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ approvalRunId: "other" }))).toBe(false);
    expect(executionGrantAuthorizes(review, expected({ actionHash: "v1:" + "0".repeat(64) }))).toBe(false);
    expect(executionGrantAuthorizes(JSON.stringify(JSON.parse(review), null, 1), expected())).toBe(false);
    expect(executionGrantAuthorizes("not json", expected())).toBe(false);
  });

  it("rejects a task id that is not the effect's assignment and unknown fields", () => {
    expect(() => executionAction(tenantId, approvalRunId, { ...input, localTaskId: randomUUID() })).toThrow();
    expect(() => executionAction(tenantId, approvalRunId, { ...input, amountUsd: 1 })).toThrow();
    expect(() => executionAction(tenantId, approvalRunId, { ...input, effect: { ...effect, effectId: effect.effectId.toUpperCase() } })).toThrow();
  });

  it("stays off unless every flag is literally true", async () => {
    const flags = ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "PAIRED_APPROVAL_OUTBOX",
      "PAIRED_PHONE_DECISIONS", "EXECUTION_GRANTS"];
    expect(executionGrantEnabled()).toBe(false);
    for (const key of flags) vi.stubEnv(key, "true");
    expect(executionGrantEnabled()).toBe(true);
    for (const key of flags) {
      vi.stubEnv(key, "false");
      expect(executionGrantEnabled()).toBe(false);
      vi.stubEnv(key, "true");
    }
    vi.stubEnv("EXECUTION_GRANTS", "1");
    const transaction = vi.fn();
    expect(await requestExecutionGrant(transaction as never, {
      owner: { tenantId, userId: "u", sessionId: "s" }, effectId: effect.effectId,
      phone: { deviceId: "d", keyId: "k", challengeHash: "c".repeat(64) }, attest: vi.fn(),
    })).toBeNull();
    expect(transaction).not.toHaveBeenCalled();
    expect(readSettlement).not.toHaveBeenCalled();
  });

  it("says the grant went out when only its log entry failed, and reports that failure", async () => {
    for (const key of ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "PAIRED_APPROVAL_OUTBOX",
      "PAIRED_PHONE_DECISIONS", "EXECUTION_GRANTS"]) vi.stubEnv(key, "true");
    const sent = { approvalId: "p16_1" };
    const ask = (transaction: () => Promise<unknown>) => runWithTenant(tenantId, () => requestExecutionGrant(transaction as never, {
      owner: { tenantId, userId: "u", sessionId: "s" }, effectId: effect.effectId,
      phone: { deviceId: "d", keyId: "k", challengeHash: "c".repeat(64) }, attest: vi.fn() }));
    try {
      readSettlement.mockResolvedValue(readback());
      db.run.findFirst.mockResolvedValue({ workspaceId: "c1", pipelineId: "p1" });
      // One hiccup: written by the second try, nothing to report.
      db.activityLog.create.mockRejectedValueOnce(new Error("db down")).mockResolvedValueOnce({});
      expect(await ask(async () => sent)).toBe(sent);
      expect(db.activityLog.create).toHaveBeenCalledTimes(2);
      expect(logError).not.toHaveBeenCalled();
      db.activityLog.create.mockReset().mockRejectedValue(new Error("db down"));
      expect(await ask(async () => sent)).toBe(sent);
      expect(logError).toHaveBeenCalledTimes(1);
      expect(logError.mock.calls[0][0]).toMatchObject({ approvalId: "p16_1", effectId: effect.effectId });
      // The grant itself failed: refused, and no entry claims it was sent.
      db.activityLog.create.mockReset();
      expect(await ask(async () => { throw new Error("rolled back"); })).toBeNull();
      expect(db.activityLog.create).not.toHaveBeenCalled();
    } finally {
      readSettlement.mockReset();
    }
  });

  it("consumes nothing while off, for another tenant, a malformed id or another computer", async () => {
    const flags = ["RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS", "EXECUTOR_CONTRACT", "PAIRED_APPROVAL_OUTBOX",
      "PAIRED_PHONE_DECISIONS", "EXECUTION_GRANTS"];
    const transaction = vi.fn();
    const request = { owner: { tenantId, userId: "u" }, approvalId: "p16_" + randomUUID(), effectId: effect.effectId,
      computerId: effect.computerId, connectionId: randomUUID() };
    const consume = (over: Partial<typeof request> = {}) =>
      runWithTenant(tenantId, () => consumeExecutionGrant(transaction as never, { ...request, ...over }));
    expect(await consume()).toBeNull();
    for (const key of flags) vi.stubEnv(key, "true");
    expect(await consume({ owner: { tenantId: "t2", userId: "u" } })).toBeNull();
    expect(await consume({ approvalId: "pr16_" + randomUUID() })).toBeNull();
    expect(await consume({ approvalId: randomUUID() })).toBeNull();
    expect(await consume({ connectionId: "not-a-uuid" })).toBeNull();
    expect(readSettlement).not.toHaveBeenCalled();
    try {
      readSettlement.mockResolvedValue(readback());
      expect(await consume({ computerId: randomUUID() })).toBeNull();
      readSettlement.mockResolvedValue(readback({ status: "settled" }));
      expect(await consume()).toBeNull();
      // A failing readback is "do not run", never a throw.
      readSettlement.mockRejectedValue(new Error("db down"));
      expect(await consume()).toBeNull();
      expect(transaction).not.toHaveBeenCalled();
    } finally {
      readSettlement.mockReset();
    }
  });
});
