/** MAL-12 — the rules of the signed run provenance, and its signature, on synthetic facts with a key made here. */
import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
import type { EvidencePack } from "../../run/evidence-pack";
import { publicKeyB64, signCanonical, verifyCanonical } from "../../skills-registry/signing";
import { RUN_PROVENANCE_CONTRACT, runProvenance, type ProvenanceFacts } from "../playbook-provenance";
import vector from "./run-provenance.vector.json";

const OWNER = "user-owner-1", REVIEWER = "user-review-1", OTHER = "user-other-1";
const at = (hour: number) => new Date(Date.UTC(2026, 11, 20, hour));
const digests = { definitionDigest: "d".repeat(64), agentsDigest: "c".repeat(64) };
type Mutable<T> = T extends Date ? T : T extends ReadonlyArray<infer U> ? Array<Mutable<U>> : T extends object ? { -readonly [K in keyof T]: Mutable<T[K]> } : T;
type Facts = Mutable<ProvenanceFacts>;

const facts = (): Facts => ({
  run: {
    id: "run-0001", pipelineId: "pipe-0001", status: "COMPLETED", state: null, resultStatus: "VERIFIED", nothingToCheck: false, trigger: "manual",
    completedAt: at(10), ownerUserId: OWNER, deliveryApprovedById: REVIEWER, deliveryApprovedAt: at(11),
    steps: [{ status: "COMPLETED" }],
    approvals: [{ status: "APPROVED", type: "SPEND", decidedBy: REVIEWER }],
  },
  playbook: {
    id: "book-0001", digest: digests.definitionDigest,
    marker: {
      v: 1, sourceRunId: "run-0001", sourcePipelineId: "pipe-0001", capturedBy: OWNER, permissionsOf: OWNER, capturedAt: at(12).toISOString(), ...digests,
      settingsDigest: "5".repeat(64), authorityDigest: "6".repeat(64),
      cap: { maxSteps: 1, warnRatio: 0.8 }, capSource: { maxSteps: "observed" },
    },
  },
  captures: [{ actor: OWNER, details: { sourceRunId: "run-0001", sourcePipelineId: "pipe-0001", ...digests } }],
  events: [
    { id: "act-1", action: "run.start", actor: OWNER, createdAt: at(9) },
    { id: "act-2", action: "approval.approved", actor: REVIEWER, createdAt: at(9) },
    { id: "act-3", action: "run.delivery.approve", actor: REVIEWER, createdAt: at(11) },
  ],
  jobEvents: [{ action: "pipeline.create", actor: OWNER }],
  reviewerSetUpAgents: false, reviewerHandoff: false,
  pack: {
    truncated: false, packHash: "e".repeat(64), receipt: { outcome: "COMPLETED", contentHash: "a".repeat(64) },
    code: {
      commits: { status: "available", value: [{ sha: "b".repeat(40), ref: "x" }], source: "x" },
      tests: { status: "unavailable", value: null, source: null, reason: "none" },
    },
  } as unknown as Mutable<EvidencePack>,
  tools: ["web_search", "git_commit", "Web_Search"],
});

type Change = (f: Facts) => void;
const event = (action: string, actor: string, hour: number): Change => (f) => {
  f.events.push({ id: "act-9", action, actor, createdAt: at(hour) });
};
const recorded = (key: string, value: string): Change => (f) => {
  (f.captures[0]!.details as Record<string, unknown>)[key] = value;
};

describe("run provenance rules", () => {
  it("states who started, reviewed and captured the run, and what it used", () => {
    expect(runProvenance(facts(), at(13))).toEqual(JSON.parse(vector.statement));
  });

  it("says when nobody is recorded as the job's creator, and when the reviewer set up the agents", () => {
    const f = facts();
    f.jobEvents = [];
    f.reviewerSetUpAgents = true;
    const s = runProvenance(f, at(13));
    expect(s.job.createdBy).toBeNull();
    expect(s.review.reviewerSetUpAgents).toBe(true);
    f.reviewerSetUpAgents = null;
    expect(runProvenance(f, at(13)).review.reviewerSetUpAgents).toBeNull();
  });

  it("accepts a start from a plan card and the platform's own bookkeeping after the approval", () => {
    const f = facts();
    f.events[0]!.action = "job.started";
    event("run.model.observed", "system", 12)(f);
    event("run.explain", REVIEWER, 12)(f);
    expect(runProvenance(f, at(13)).review.startedBy).toBe(OWNER);
  });

  it("says when no machine check confirmed the result of a job that cannot touch code", () => {
    const f = facts();
    f.run.resultStatus = "UNVERIFIED";
    f.run.nothingToCheck = true;
    expect(runProvenance(f, at(13)).run.resultStatus).toBe("UNVERIFIED");
  });

  it("lets both talk about a finished run, but not to its agent", () => {
    const f = facts();
    f.events.push({ id: "act-8", action: "run.chat.send", actor: REVIEWER, createdAt: at(10), queued: false });
    f.events.push({ id: "act-9", action: "run.chat.send", actor: OWNER, createdAt: at(12), queued: false });
    event("run.chat.edit", OWNER, 12)(f);
    expect(runProvenance(f, at(13))).toEqual(JSON.parse(vector.statement));
    f.events[3]!.queued = true;
    expect(() => runProvenance(f, at(13))).toThrow(expect.objectContaining({ code: "reviewer_took_part" }));
  });

  it("names the person who imported the job as its creator", () => {
    const f = facts();
    f.jobEvents = [{ action: "automation.imported", actor: OTHER }];
    expect(runProvenance(f, at(13)).job.createdBy).toBe(OTHER);
  });

  it("does not count a site permission question as an open approval, but a real one beside it", () => {
    const f = facts();
    const metadata = { toolName: "browser.read", scopedPermissionQuestion: { authority: { userId: OWNER } } };
    for (const status of ["PENDING", "REJECTED"]) f.run.approvals.push({ status, type: "INPUT", decidedBy: null, metadata });
    // A yes that fell with its giver's right was asked again; the new question is the one that counts.
    f.run.approvals.push({ status: "EXPIRED", type: "SPEND", decidedBy: "gone", metadata: { closedBy: "system:right_lost" } });
    expect(runProvenance(f, at(13))).toEqual(JSON.parse(vector.statement));
    // The key counts only on an INPUT approval, and an agent's own question is a gate.
    for (const gate of [{ type: "SPEND", metadata }, { type: "INPUT", metadata: { toolName: "ask_user" } }, { type: "INPUT", metadata: null }]) {
      const g = structuredClone(f);
      g.run.approvals.push({ status: "PENDING", decidedBy: null, ...gate });
      expect(() => runProvenance(g, at(13))).toThrow(expect.objectContaining({ code: "approvals_open" }));
    }
  });

  it.each([["answered", REVIEWER, OWNER], ["asked", null, REVIEWER]])("still refuses a reviewer who %s a site permission question of the run", (_, decidedBy, userId) => {
    const f = facts();
    f.run.approvals.push({ status: "REJECTED", type: "INPUT", decidedBy, metadata: { scopedPermissionQuestion: { authority: { userId } } } });
    expect(() => runProvenance(f, at(13))).toThrow(expect.objectContaining({ code: "reviewer_took_part" }));
  });

  it("lets the reviewer give an ordered-review verdict", () => {
    const f = facts();
    event("orderedReview.selected", OWNER, 9)(f);
    event("orderedReview.APPROVED", REVIEWER, 9)(f);
    event("orderedReview.consumed", "system", 9)(f);
    expect(runProvenance(f, at(13)).review.reviewer).toBe(REVIEWER);
  });

  const cases: Array<[string, string, Change]> = [
    ["a reviewer who chose the reviewers", "reviewer_took_part", event("orderedReview.selected", REVIEWER, 9)],
    ["a marker without the capture record", "playbook_not_captured", (f) => { f.captures = []; }],
    ["two capture records", "playbook_not_captured", (f) => { f.captures.push(f.captures[0]!); }],
    ["a capture by someone else than the marker says", "playbook_not_captured", (f) => { f.captures[0]!.actor = OTHER; }],
    ["a capture record of another run", "playbook_not_captured", recorded("sourceRunId", "x")],
    ["a capture record of another job", "playbook_not_captured", recorded("sourcePipelineId", "x")],
    ["a capture record of other steps", "playbook_not_captured", recorded("definitionDigest", "x")],
    ["a capture record of other agents", "playbook_not_captured", recorded("agentsDigest", "x")],
    ["a marker for another run", "playbook_not_captured", (f) => { f.playbook.marker.sourceRunId = "run-0002"; recorded("sourceRunId", "run-0002")(f); }],
    ["a marker for another job", "playbook_not_captured", (f) => { f.run.pipelineId = "pipe-0002"; }],
    ["edited steps", "playbook_changed", (f) => { f.playbook.digest = "f".repeat(64); }],
    ["a failed run", "run_not_successful", (f) => { f.run.status = "FAILED"; }],
    ["a run in another state", "run_not_successful", (f) => { f.run.state = "RUNNING"; }],
    ["an unverified result of a code job", "no_machine_check", (f) => { f.run.resultStatus = "UNVERIFIED"; }],
    ["no step", "run_not_successful", (f) => { f.run.steps = []; }],
    ["a failed step", "run_not_successful", (f) => { f.run.steps.push({ status: "FAILED" }); }],
    ["a receipt that does not say success", "run_not_successful", (f) => { f.pack!.receipt.outcome = "FAILED"; }],
    ["a reviewer who took the run over, without an activity row", "reviewer_took_part", (f) => { f.reviewerHandoff = true; }],
    ["a scheduled run", "run_not_manual", (f) => { f.run.trigger = "schedule"; }],
    ["a pending approval", "approvals_open", (f) => { f.run.approvals[0]!.status = "PENDING"; }],
    ["no delivery approval", "not_reviewed", (f) => { f.run.deliveryApprovedAt = null; }],
    ["a self review", "self_review", (f) => { f.run.deliveryApprovedById = OWNER; }],
    ["no start event", "start_unproven", (f) => { f.events.shift(); }],
    ["two start events", "start_unproven", event("job.started", OWNER, 8)],
    ["a start by someone else", "start_unproven", (f) => { f.events[0]!.actor = REVIEWER; }],
    ["an owner change", "start_unproven", event("run.owner.assign", OWNER, 9)],
    ["no approval event", "review_unproven", (f) => { f.events.pop(); }],
    ["two approval events", "review_unproven", event("run.delivery.approve", REVIEWER, 11)],
    ["an approval event by someone else", "review_unproven", (f) => { f.events[2]!.actor = OTHER; }],
    ["a reviewer who steered the run", "reviewer_took_part", event("run.steer", REVIEWER, 9)],
    ["a reviewer who did something this code does not know", "reviewer_took_part", event("run.new-thing", REVIEWER, 9)],
    ["a reviewer who answered the agent", "reviewer_took_part", (f) => { f.run.approvals[0]!.type = "INPUT"; }],
    ["a reviewer who created the job", "reviewer_edited_job", (f) => { f.jobEvents[0]!.actor = REVIEWER; }],
    ["a reviewer who imported the job", "reviewer_edited_job", (f) => { f.jobEvents = [{ action: "automation.imported", actor: REVIEWER }]; }],
    ["a reviewer who paused the run", "reviewer_took_part", event("run.pause", REVIEWER, 9)],
    ["a reviewer who edited the job", "reviewer_edited_job", (f) => { f.jobEvents.push({ action: "pipeline.update", actor: REVIEWER }); }],
    ["a rerun after the approval, by the platform too", "changed_after_review", event("run_step.rerun", "system", 12)],
    ["an unknown event by a person after the approval", "changed_after_review", event("run.new-thing", OWNER, 12)],
    ["a change in the same moment as the approval", "changed_after_review", event("run.steer", OWNER, 11)],
    ["a capture before the approval", "captured_before_review", (f) => { f.playbook.marker.capturedAt = at(10).toISOString(); }],
    ["no receipt", "no_receipt", (f) => { f.pack = null; }],
    ["evidence with parts left out", "evidence_incomplete", (f) => { f.pack!.truncated = true; }],
    ["failed tests", "tests_failed", (f) => { f.pack!.code.tests = { status: "available", value: { ok: false }, source: "x" } as never; }],
    ["no tool used", "no_tools", (f) => { f.tools = []; }],
  ];
  it.each(cases)("refuses %s", (_name, code, change) => {
    const f = facts();
    change(f);
    expect(() => runProvenance(f, at(13))).toThrow(expect.objectContaining({ statusCode: 409, code }));
  });
});

describe("the signature", () => {
  const { privateKey } = generateKeyPairSync("ed25519"); // synthetic, made for this test

  it("verifies for its own text and key only", () => {
    const { text, signature } = signCanonical(runProvenance(facts(), at(13)), privateKey);
    expect(verifyCanonical(text, signature, publicKeyB64(privateKey))).toBe(true);
    expect(verifyCanonical(text.replace(REVIEWER, OTHER), signature, publicKeyB64(privateKey))).toBe(false);
    expect(verifyCanonical(text, signature, publicKeyB64(generateKeyPairSync("ed25519").privateKey))).toBe(false);
  });

  it("matches the vector the CLI also tests", () => {
    expect(verifyCanonical(vector.statement, vector.signature, vector.publicKey)).toBe(true);
    expect(signCanonical(runProvenance(facts(), at(13)), privateKey).text).toBe(vector.statement);
  });

  it("names its contract, and has no field a manifest or revocation list is read by", () => {
    const parsed = JSON.parse(vector.statement) as Record<string, unknown>;
    expect(parsed.contract).toBe(RUN_PROVENANCE_CONTRACT);
    for (const field of ["name", "version", "sha256", "files", "trust", "entries"]) expect(parsed).not.toHaveProperty(field);
  });
});
