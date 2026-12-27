/** BRA-227 PR-1 — pure helpers of the approval-paused step state model (marker, checkpoint reader, guidance, cost seed). */
import { describe, it, expect } from "vitest";
import {
  buildApprovalPauseMarker,
  buildApprovalResumeGuidance,
  buildResumeClaimMarker,
  isFreshResumeClaim,
  NOT_GIVEN,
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
      { id: "a1", status: "APPROVED", type: "SPEND", toolName: "paid_x" },
      { id: "a2", status: "REJECTED" },
      { id: "a3", status: "PENDING", toolName: "send" },
      { id: "a4", status: "EXPIRED" },
    ]);
    expect(text).toMatch(/paid_x \(approval a1\): APPROVED.*exactly the same input.*once/);
    expect(text).toMatch(/a2\): REJECTED.*do NOT retry/);
    expect(text).toMatch(/send \(approval a3\): PENDING.*do NOT call it yet/);
    expect(text).toMatch(/a4\): EXPIRED.*do NOT call/);
  });
  // teyit r4 r3 text consistency: one meaning per state
  it("NOT_RUN with mayHaveRun says ONE thing (may have run, outcome unknown, ask first); RAN with the result not kept does not point at a message above", () => {
    const unknown = buildApprovalResumeGuidance([{ id: "u1", status: "APPROVED", type: "SPEND", toolName: "paid_x", execution: { state: "NOT_RUN", mayHaveRun: true, error: "the approval was already used" } }]);
    expect(unknown).toMatch(/MAY HAVE RUN/);
    expect(unknown).toMatch(/unknown/i);
    expect(unknown).toMatch(/Do NOT call it again without asking/);
    expect(unknown).not.toMatch(/could NOT run/i);
    const notKept = buildApprovalResumeGuidance([{ id: "r1", status: "APPROVED", type: "SPEND", toolName: "paid_x", execution: { state: "RAN", resultKept: false } }]);
    expect(notKept).toMatch(/ALREADY RUN/);
    expect(notKept).toMatch(/NOT kept/);
    expect(notKept).not.toMatch(/tool message above/);
    const kept = buildApprovalResumeGuidance([{ id: "r2", status: "APPROVED", type: "SPEND", toolName: "paid_x", execution: { state: "RAN" } }]);
    expect(kept).toMatch(/tool message above/);
  });
  // Codex P2 on #374: only a SPEND approval is a grant the executor consumes when the model repeats the call.
  // INPUT (ask_user): the answer is delivered as a message. EXTERNAL_CONTROL: the platform handles the action on approve and reports it.
  it("INPUT: the answer comes as a message; the model must NOT ask / call again", () => {
    const text = buildApprovalResumeGuidance([{ id: "i1", status: "APPROVED", type: "INPUT", toolName: "ask_user" }]);
    expect(text).toMatch(/ask_user \(approval i1\): ANSWERED/);
    expect(text).toMatch(/separate message/);
    expect(text).toMatch(/do NOT (?:call|ask)/);
    expect(text).not.toMatch(/Call it again with exactly the same input/);
  });
  it.each(["computer_action", "computer_look", "computer_open"])("INPUT of %s: nobody was at the computer; the answer is no yes to the action", (toolName) => {
    const text = buildApprovalResumeGuidance([{ id: "c1", status: "APPROVED", type: "INPUT", toolName }]);
    expect(text).toContain("was NOT done, and this answer allows nothing by itself");
    expect(text).toContain("look at the app again");
    expect(text).not.toMatch(/do NOT call this tool|exactly the same input/);
  });
  it("EXTERNAL_CONTROL APPROVED: never claims it ran (the permit can be refused) and never says 'call it again'", () => {
    const text = buildApprovalResumeGuidance([{ id: "e1", status: "APPROVED", type: "EXTERNAL_CONTROL", toolName: "external_control" }]);
    expect(text).not.toMatch(/already (?:ran|run|executed)/i);
    expect(text).toMatch(/separate message says whether it was executed, failed or was not run/);
    expect(text).toMatch(/do NOT assume it ran/);
    expect(text).toMatch(/do NOT call it again/);
    expect(text).not.toMatch(/Call it again with exactly the same input/);
  });
  it("SPEND APPROVED keeps the same-input retry instruction; an unknown / missing type never does (default-deny)", () => {
    expect(buildApprovalResumeGuidance([{ id: "s1", status: "APPROVED", type: "SPEND", toolName: "paid_x" }])).toMatch(/Call it again with exactly the same input/);
    expect(buildApprovalResumeGuidance([{ id: "u1", status: "APPROVED", type: "SOMETHING_ELSE" }])).not.toMatch(/Call it again with exactly the same input/);
    expect(buildApprovalResumeGuidance([{ id: "u2", status: "APPROVED" }])).not.toMatch(/Call it again with exactly the same input/);
  });
  it("REJECTED / PENDING wording is the same for every type", () => {
    for (const type of ["SPEND", "INPUT", "EXTERNAL_CONTROL"]) {
      expect(buildApprovalResumeGuidance([{ id: "x", status: "REJECTED", type }])).toMatch(/REJECTED.*do NOT retry/);
      expect(buildApprovalResumeGuidance([{ id: "x", status: "PENDING", type }])).toMatch(/PENDING.*do NOT call it yet/);
    }
  });
  it("no approval record: tells the model not to repeat the call", () => {
    expect(buildApprovalResumeGuidance([])).toMatch(/do not repeat the paused call/);
    expect(buildApprovalResumeGuidance([], true)).toMatch(/No call of yours was paused/);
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

// BRA-227 PR-2b-1 (R): once the EXECUTOR ran (or tried to run) the approved call, the note says exactly what happened
describe("guidance after the executor replayed an approved SPEND call", () => {
  const g = (execution?: { state: "RAN" | "FAILED" | "DEFERRED" | "NOT_RUN"; error?: string; notSent?: boolean }) =>
    buildApprovalResumeGuidance([{ id: "a1", status: "APPROVED", type: "SPEND", toolName: "paid_x", ...(execution ? { execution } : {}) }]);
  it("RAN: already run once, result above, do NOT call again", () => {
    expect(g({ state: "RAN" })).toMatch(/ALREADY RUN by the platform.*exactly once.*Do NOT call it again/);
    expect(g({ state: "RAN" })).not.toMatch(/Call it again with exactly the same input/);
  });
  it("FAILED: says it failed and is not repeated without asking the user", () => {
    expect(g({ state: "FAILED", error: "boom" })).toMatch(/FAILED.*Do NOT repeat it without asking the user/);
  });
  it("NOT_RUN: says the platform could not run it, outcome may be unknown, with the reason", () => {
    expect(g({ state: "NOT_RUN", error: "already used" })).toMatch(/could NOT run it \(already used\).*unknown.*Do NOT call it again without asking/);
  });
  it("NOT_RUN because the run has no right to the tool any more: it was not started, so nothing is unknown", () => {
    expect(g({ state: "NOT_RUN", error: NOT_GIVEN })).toMatch(/so it was not started\)\. Do NOT call it again/);
  });
  it("NOT_RUN before anything was sent: the outcome is known, still not repeated without asking", () => {
    const text = g({ state: "NOT_RUN", error: "refused. Nothing was sent", notSent: true });
    expect(text).toContain("could NOT run it (refused. Nothing was sent). Do NOT call it again without asking the user.");
    expect(text).not.toMatch(/outcome may be unknown/);
  });
  it("DEFERRED: postponed, not run; the model may call again with the same input (milestone M stays available)", () => {
    expect(g({ state: "DEFERRED", error: "Rate limit exceeded: 5/5" })).toMatch(/POSTPONED.*not run.*same input and it will run once/);
  });
  it("no execution info: unchanged milestone-M wording", () => {
    expect(g()).toMatch(/APPROVED\. Call it again with exactly the same input; it will run once/);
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
