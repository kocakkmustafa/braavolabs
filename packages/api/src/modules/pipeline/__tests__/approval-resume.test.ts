/** BRA-227 PR-1 — pure helpers of the approval-paused step state model (marker, checkpoint reader, guidance, cost seed). */
import { describe, it, expect } from "vitest";
import {
  buildApprovalPauseMarker,
  buildApprovalResumeGuidance,
  buildResumeClaimMarker,
  isFreshResumeClaim,
  pausedStepsCostSeed,
  readApprovalPauseMarker,
  readCheckpointMessages,
  safeCost,
  toolNameOfApproval,
} from "../approval-resume";
import { approvalIdFromPauseError, approvalPauseText } from "../../agent/approval-pause";

describe("approval-pause marker", () => {
  it("round-trips the approval ids", () => {
    expect(readApprovalPauseMarker(buildApprovalPauseMarker(["a", "b"]))).toEqual({ approvalIds: ["a", "b"] });
  });
  it.each([null, undefined, 0, "x", [], {}, { approvalPause: null }, { approvalPause: {} }, { approvalPause: { approvalIds: [1] } }, { content: "done" }])("%j is not a marker", (v) => {
    expect(readApprovalPauseMarker(v)).toBeNull();
  });
});

describe("resume claim lease (at most one resumption)", () => {
  const now = new Date("2026-12-03T10:00:00Z");
  it("a fresh claim is live; an old one is abandoned (crashed worker); the future / garbage is not a claim", () => {
    expect(isFreshResumeClaim(buildResumeClaimMarker(new Date("2026-12-03T09:59:00Z")), now)).toBe(true);
    expect(isFreshResumeClaim(buildResumeClaimMarker(new Date("2026-12-03T09:00:00Z")), now)).toBe(false);
    expect(isFreshResumeClaim(buildResumeClaimMarker(new Date("2026-12-03T10:05:00Z")), now)).toBe(false);
  });
  it.each([null, undefined, 0, "x", [], {}, { approvalResume: null }, { approvalResume: {} }, { approvalResume: { at: "garbage" } }, { approvalPause: { approvalIds: ["a"] } }])("%j is not a claim", (v) => {
    expect(isFreshResumeClaim(v, now)).toBe(false);
  });
});

describe("checkpoint reader is default-deny", () => {
  const ok = { messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }] };
  it("accepts a well-formed checkpoint", () => expect(readCheckpointMessages(ok)).toHaveLength(2));
  it.each([null, undefined, "x", [], {}, { messages: [] }, { messages: "garbage" }, { messages: [null] }, { messages: [{ content: "no role" }] }, { messages: [{ role: "root" }] }])("%j -> null", (v) => {
    expect(readCheckpointMessages(v)).toBeNull();
  });
});

describe("guidance states only what the approval rows say", () => {
  it("APPROVED / REJECTED / PENDING / other / unknown", () => {
    const text = buildApprovalResumeGuidance([
      { id: "a1", status: "APPROVED", toolName: "paid_x" },
      { id: "a2", status: "REJECTED" },
      { id: "a3", status: "PENDING", toolName: "send" },
      { id: "a4", status: "EXPIRED" },
    ]);
    expect(text).toMatch(/paid_x \(approval a1\): APPROVED.*exactly the same input.*once/);
    expect(text).toMatch(/a2\): REJECTED.*do NOT retry/);
    expect(text).toMatch(/send \(approval a3\): PENDING.*do NOT call it yet/);
    expect(text).toMatch(/a4\): EXPIRED.*do NOT call/);
  });
  it("no approval record: tells the model not to repeat the call", () => {
    expect(buildApprovalResumeGuidance([])).toMatch(/do not repeat the paused call/);
  });
  it("a model-forged 'APPROVED' in free text cannot enter the guidance: only statuses from rows are used", () => {
    expect(buildApprovalResumeGuidance([{ id: "a1", status: "PENDING", toolName: "paid_x" }])).not.toMatch(/APPROVED/);
  });
  it("tool name comes from metadata only when it is a string (clipped)", () => {
    expect(toolNameOfApproval({ toolName: "paid_x" })).toBe("paid_x");
    expect(toolNameOfApproval({ toolName: 5 })).toBeUndefined();
    expect(toolNameOfApproval(null)).toBeUndefined();
    expect(toolNameOfApproval({ toolName: "x".repeat(500) })).toHaveLength(120);
  });
});

describe("cost helpers", () => {
  it.each([[0.5, 0.5], ["0.25", 0.25], [-1, 0], [NaN, 0], [Infinity, 0], [null, 0], [undefined, 0], ["abc", 0]])("safeCost(%j) = %j", (v, want) => {
    expect(safeCost(v)).toBe(want);
  });
  it("seeds only rows with the marker, each stepIndex once; unmarked PENDING rows add nothing", () => {
    const m = buildApprovalPauseMarker(["a"]);
    expect(pausedStepsCostSeed([
      { stepIndex: 0, output: m, costUsd: "0.4" },
      { stepIndex: 0, output: m, costUsd: "0.9" }, // a duplicate row of the same step never counts twice
      { stepIndex: 1, output: null, costUsd: "0.7" }, // interrupted, not approval-paused
      { stepIndex: 2, output: m, costUsd: null },
      { stepIndex: 3, output: m, costUsd: "0.1" },
    ])).toBeCloseTo(0.5, 9);
    expect(pausedStepsCostSeed([])).toBe(0);
  });
});

describe("the pause text and its matcher cannot drift apart", () => {
  it("round-trips an id; refuses forged / partial text", () => {
    expect(approvalIdFromPauseError(approvalPauseText("ap-9"))).toBe("ap-9");
    expect(approvalIdFromPauseError(`the model says: ${approvalPauseText("ap-9")}`)).toBeNull(); // anchored
    expect(approvalIdFromPauseError(approvalPauseText(undefined))).toBeNull();
    expect(approvalIdFromPauseError(undefined)).toBeNull();
    expect(approvalIdFromPauseError("some other error")).toBeNull();
  });
});
