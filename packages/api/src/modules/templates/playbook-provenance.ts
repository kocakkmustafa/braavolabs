/**
 * MAL-12 (BRA-502) — the platform's signed statement about the run behind a playbook.
 *
 * `braavo skills from-run` turns a reviewed run into a skill draft. What it reads over the API shows who reviewed the
 * run, but nobody else can check that later. This module says it once, from the platform's own rows, and signs it with
 * the skill registry's key (skills-registry/signing.ts). See playbook-provenance.md for the contract.
 *
 * The statement is made only when ALL hold, read in one repeatable-read transaction:
 *   - the playbook was really captured from the run (marker, `playbook.capture` record and unchanged steps agree);
 *   - the run was started by hand and completed, with every step completed and every approval approved (a site permission
 *     question is no gate of the run, see approval/open-gate.ts);
 *   - the review was independent: the person who approved the delivery did not start the run, did nothing else on it,
 *     and neither created nor edited the job;
 *   - nothing changed after the approval, and the playbook was captured after it;
 *   - the receipt says COMPLETED, the evidence pack is whole, and tests, when there were any, passed.
 *
 * Refusals come before the key is looked at, so the same answer is given with and without a signing key.
 */
import { createHash, type KeyObject } from "node:crypto";
import { memberCompany } from "../../lib/company-scope";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { isPermissionQuestion, permissionAsker } from "../approval/open-gate";
import type { EvidencePack } from "../run/evidence-pack";
import { loadEvidencePack } from "../run/load-evidence-pack";
import { runHasNothingToCheck } from "../run/machine-check";
import { registryKey, signCanonical, signingConfigured } from "../skills-registry/signing";
import { definitionDigest, readPlaybookMarker, type PlaybookMarker } from "./playbook";

/** First field of the signed text. A registry manifest or revocation list has no `contract`, so none can stand in for another. */
export const RUN_PROVENANCE_CONTRACT = "braavo.run-provenance.v1";

const MAX_EVENTS = 2000;
const MAX_LINKED = 500;
const MAX_TOOLS = 200;

/** Stable codes: a client may translate them. */
const REFUSALS = {
  playbook_not_captured: "This playbook was not captured from a run on this platform",
  playbook_changed: "The playbook's steps changed after it was captured",
  run_not_successful: "Only a successfully completed run can be confirmed",
  no_machine_check: "No machine check confirmed the run's result, and its steps or its agents' tools can touch code",
  run_not_manual: "Only a run started by a person can be confirmed",
  approvals_open: "Every approval in the run must have been approved",
  not_reviewed: "The run's delivery was not approved",
  self_review: "The run was approved by the person who owns it",
  start_unproven: "The activity log does not prove who started the run",
  review_unproven: "The activity log does not confirm the delivery approval",
  reviewer_took_part: "The reviewer also worked on this run",
  reviewer_edited_job: "The reviewer also created or edited this job",
  changed_after_review: "The run changed after it was approved",
  captured_before_review: "The playbook was captured before the run was approved",
  no_receipt: "The run has no receipt",
  evidence_incomplete: "The run's evidence is incomplete",
  tests_failed: "The run's tests did not pass",
  no_tools: "The run used no tool",
  too_large: "The run is too large to check",
} as const;
export type ProvenanceRefusal = keyof typeof REFUSALS;
const refuse = (code: ProvenanceRefusal): never => { throw new AppError(409, REFUSALS[code], undefined, code); };

export interface ProvenanceEvent {
  id: string; action: string; actor: string; createdAt: Date;
  /** Only for `run.chat.send`: false when the message was written to a run that no longer listens. */
  queued?: boolean;
}

/** Everything the rules look at, already read. */
export interface ProvenanceFacts {
  run: {
    id: string; pipelineId: string; status: string; state: string | null; resultStatus: string | null; trigger: string;
    completedAt: Date | null; ownerUserId: string | null; deliveryApprovedById: string | null; deliveryApprovedAt: Date | null;
    /** The run could not touch code, so no machine check is missing (run/machine-check.ts). */
    nothingToCheck: boolean;
    steps: ReadonlyArray<{ status: string }>;
    approvals: ReadonlyArray<{ status: string; type: string; decidedBy: string | null; metadata?: unknown }>;
  };
  playbook: { id: string; marker: PlaybookMarker; digest: string };
  /** The `playbook.capture` records of this playbook. */
  captures: ReadonlyArray<{ actor: string; details: unknown }>;
  /** Activity of the run, its steps and its approvals; raw action names. */
  events: readonly ProvenanceEvent[];
  /** Activity of the job (the pipeline that ran) that may create or edit it, oldest first: all but JOB_HARMLESS. */
  jobEvents: ReadonlyArray<{ action: string; actor: string }>;
  /** The reviewer changed an agent that worked in the run, at any time; null when no record says who made one of them. Said, not refused. */
  reviewerSetUpAgents: boolean | null;
  /** The reviewer handed the run to another model or took it over, from the handoff rows: their activity row can be missing. */
  reviewerHandoff: boolean;
  pack: EvidencePack | null;
  /** Names of the tools with a completed call, in the order of the run. */
  tools: readonly string[];
}

export interface RunProvenance {
  contract: typeof RUN_PROVENANCE_CONTRACT;
  issuedAt: string;
  /** `resultStatus` UNVERIFIED: no machine check confirmed the result, it rests on the review alone. Never so for a code job. */
  run: { id: string; completedAt: string | null; resultStatus: string | null; commits: string[] };
  review: { reviewer: string; reviewedAt: string; startedBy: string; activityId: string; reviewerSetUpAgents: boolean | null };
  /** `createdBy` is null when no record says who created the job (for example a template install). */
  job: { id: string; createdBy: string | null };
  playbook: { id: string; capturedBy: string; capturedAt: string; definitionDigest: string; agentsDigest: string };
  evidence: { packHash: string; receiptHash: string };
  permissionsUsed: string[];
}

const STARTS = new Set(["run.start", "job.started"]);
/** Only looks at the run, or is the approval's own bookkeeping. */
const HARMLESS = new Set(["run.explain", "approvals.viewed", "job.goal_verification_read"]);
/** All a reviewer may have done on the run and still be independent of it. */
const REVIEWER_MAY = new Set([
  ...HARMLESS, "run.delivery.approve", "approval.requested", "approval.approved", "approval.rejected", "approval.expired",
  "approval.consumed", "approval.closed_by_continue",
  // A signed verdict on a step before it runs: a yes or no, like a spend approval. Choosing the reviewers is not here.
  "orderedReview.APPROVED", "orderedReview.REJECTED",
]);
/** Events that change the run even when the platform itself writes them. */
const CHANGES = new Set([
  ...STARTS, "run.execute", "run.pause", "run.steer", "run.chat.send", "run.resume", "run.retry", "run.stop", "run.owner.assign",
  "run.handoff_claimed", "run.pending_requeued", "run_step.rerun", "run_step.rollback", "run_step.complete",
]);
/** Words beside the run: an edit changes the transcript only (run/chat.ts), and no agent gets a message that was not queued. */
const onlyTalk = (e: ProvenanceEvent) => e.action === "run.chat.edit" || (e.action === "run.chat.send" && e.queued === false);
const JOB_CREATED = ["pipeline.create", "pipeline.created_from_nl", "automation.imported", "webhook.template.install", "playbook.capture"];
/** Rows of a job that change neither its steps nor its input. Every other action counts as an edit, also one added later. */
const JOB_HARMLESS = [
  "pipeline.schedule.pause", "pipeline.schedule.resume", "pipeline.schedule.skip", "pipeline.schedule.policy",
  "pipeline.digest.update", "pipeline.budget.update", "license.download", "playbook.provenance_signed",
];
const AGENT_CREATED = ["agent.create", "agent.compose"];
/** The same for an agent: reading its versions, its budget and the emergency stop are not setting it up. */
const AGENT_HARMLESS = ["agent_version.list", "agent_version.diff", "agent.budget.update", "governance.agent_lock", "governance.agent_unlock"];

/** The rules. Pure: the same facts and time give the same statement. Throws 409 with a code from REFUSALS. */
export function runProvenance(f: ProvenanceFacts, now: Date): RunProvenance {
  const { run, playbook: { marker } } = f;
  // A pipeline's `config` can be sent by a user, so the marker counts only with the record that capture itself wrote.
  const capture = f.captures.length === 1 ? f.captures[0]! : null;
  const said = (capture?.details ?? {}) as Record<string, unknown>;
  if (!capture || capture.actor !== marker.capturedBy || marker.sourceRunId !== run.id || marker.sourcePipelineId !== run.pipelineId ||
      said.sourceRunId !== marker.sourceRunId || said.sourcePipelineId !== marker.sourcePipelineId ||
      said.definitionDigest !== marker.definitionDigest || said.agentsDigest !== marker.agentsDigest) {
    return refuse("playbook_not_captured");
  }
  if (f.playbook.digest !== marker.definitionDigest) refuse("playbook_changed");

  if (run.status !== "COMPLETED" || (run.state !== null && run.state !== "COMPLETED") ||
      !run.steps.length || run.steps.some((s) => s.status !== "COMPLETED")) refuse("run_not_successful");
  if (run.resultStatus === "UNVERIFIED" && !run.nothingToCheck) refuse("no_machine_check");
  if (run.trigger !== "manual") refuse("run_not_manual");
  if (run.approvals.some((a) => a.status !== "APPROVED" && !isPermissionQuestion(a))) refuse("approvals_open");

  const { ownerUserId: owner, deliveryApprovedById: reviewer, deliveryApprovedAt: reviewedAt } = run;
  if (!owner || !reviewer || !reviewedAt) return refuse("not_reviewed");
  if (reviewer === owner) refuse("self_review");
  // The owner can be reassigned, so the owner field alone does not say who started the run.
  const events = f.events.filter((e) => !onlyTalk(e));
  const starts = events.filter((e) => STARTS.has(e.action));
  if (starts.length !== 1 || starts[0]!.actor !== owner || events.some((e) => e.action === "run.owner.assign")) refuse("start_unproven");
  const approvals = events.filter((e) => e.action === "run.delivery.approve");
  const approval = approvals[0];
  if (!approval || approvals.length !== 1 || approval.actor !== reviewer) return refuse("review_unproven");
  // A spend approval is a yes or no. The other types answer the agent, change its model or let it act: that is work on the run.
  if (f.reviewerHandoff || events.some((e) => e.actor === reviewer && !REVIEWER_MAY.has(e.action)) ||
      // Who asked for a site permission worked on the run too, also when nobody answered.
      run.approvals.some((a) => (a.decidedBy === reviewer && a.type !== "SPEND") || permissionAsker(a) === reviewer)) refuse("reviewer_took_part");
  if (f.jobEvents.some((e) => e.actor === reviewer)) refuse("reviewer_edited_job");
  if (events.some((e) => e !== approval && e.createdAt >= approval.createdAt &&
      (CHANGES.has(e.action) || (e.actor !== "system" && !HARMLESS.has(e.action))))) refuse("changed_after_review");
  if (Date.parse(marker.capturedAt) < reviewedAt.getTime()) refuse("captured_before_review");

  if (!f.pack) return refuse("no_receipt");
  if (f.pack.truncated) refuse("evidence_incomplete");
  if (f.pack.receipt.outcome !== "COMPLETED") refuse("run_not_successful");
  const { commits, tests } = f.pack.code;
  if (tests.status === "available" && !tests.value.ok) refuse("tests_failed");

  const used = new Map<string, string>();
  for (const name of f.tools) if (!used.has(name.toLowerCase())) used.set(name.toLowerCase(), name);
  if (!used.size) refuse("no_tools");
  return {
    contract: RUN_PROVENANCE_CONTRACT,
    issuedAt: now.toISOString(),
    run: {
      id: run.id, completedAt: run.completedAt?.toISOString() ?? null, resultStatus: run.resultStatus,
      commits: commits.status === "available" ? commits.value.map((c) => c.sha) : [],
    },
    review: {
      reviewer, reviewedAt: reviewedAt.toISOString(), startedBy: owner, activityId: approval.id,
      reviewerSetUpAgents: f.reviewerSetUpAgents,
    },
    job: { id: run.pipelineId, createdBy: f.jobEvents.find((e) => JOB_CREATED.includes(e.action))?.actor ?? null },
    playbook: {
      id: f.playbook.id, capturedBy: marker.capturedBy, capturedAt: new Date(marker.capturedAt).toISOString(),
      definitionDigest: marker.definitionDigest, agentsDigest: marker.agentsDigest,
    },
    evidence: { packHash: f.pack.packHash, receiptHash: f.pack.receipt.contentHash },
    permissionsUsed: [...used.values()].sort(),
  };
}

async function readFacts(actor: { tenantId: string; userId: string }, playbookId: string): Promise<ProvenanceFacts> {
  const { tenantId } = actor;
  return tenantTx(async (tx) => {
    const playbook = await tx.pipeline.findFirst({
      where: { id: playbookId, company: memberCompany(actor) },
      select: { id: true, companyId: true, config: true, steps: true, pipelineType: true, managerAgentId: true, maxDelegationDepth: true },
    });
    const marker = playbook && readPlaybookMarker(playbook.config);
    if (!playbook || !marker) throw new AppError(404, "Playbook not found");
    const run = await tx.run.findFirst({
      // Same workspace as the playbook; a run of another one is not named.
      where: { id: marker.sourceRunId, pipeline: { companyId: playbook.companyId, company: { tenantId } } },
      select: {
        id: true, pipelineId: true, status: true, state: true, resultStatus: true, trigger: true, completedAt: true,
        ownerUserId: true, deliveryApprovedById: true, deliveryApprovedAt: true,
        steps: { select: { id: true, status: true, agentId: true }, take: MAX_LINKED + 1 },
        approvals: { select: { id: true, status: true, type: true, decidedBy: true, metadata: true }, take: MAX_LINKED + 1 },
      },
    });
    if (!run) return refuse("playbook_not_captured");
    if (run.steps.length > MAX_LINKED || run.approvals.length > MAX_LINKED) refuse("too_large");
    const captures = await tx.activityLog.findMany({
      where: { tenantId, action: "playbook.capture", resource: "pipeline", resourceId: playbook.id },
      select: { actor: true, details: true }, take: 2,
    });
    const rows = await tx.activityLog.findMany({
      where: { tenantId, OR: [
        { resource: "run", resourceId: run.id },
        { resource: "run_step", resourceId: { in: run.steps.map((s) => s.id) } },
        { resource: "approval", resourceId: { in: run.approvals.map((a) => a.id) } },
      ] },
      select: { id: true, action: true, actor: true, createdAt: true, details: true }, take: MAX_EVENTS + 1,
    });
    const events = rows.map(({ details, ...e }): ProvenanceEvent =>
      (e.action === "run.chat.send" ? { ...e, queued: (details as { queued?: unknown } | null)?.queued !== false } : e));
    const jobEvents = await tx.activityLog.findMany({
      where: { tenantId, resource: "pipeline", resourceId: run.pipelineId, action: { notIn: JOB_HARMLESS } },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { action: true, actor: true }, take: MAX_EVENTS + 1,
    });
    const calls = await tx.toolCall.findMany({
      where: { status: "COMPLETED", runStep: { runId: run.id, run: { pipeline: { company: { tenantId } } } } }, distinct: ["toolName"],
      orderBy: [{ runStep: { stepIndex: "asc" } }, { createdAt: "asc" }, { id: "asc" }], select: { toolName: true }, take: MAX_TOOLS + 1,
    });
    if (events.length > MAX_EVENTS || jobEvents.length > MAX_EVENTS || calls.length > MAX_TOOLS) refuse("too_large");
    const agentIds = [...new Set([...run.steps.map((s) => s.agentId), playbook.managerAgentId].filter((x): x is string => !!x))];
    const ofAgents = { tenantId, resource: "agent", resourceId: { in: agentIds } };
    const agentEdit = run.deliveryApprovedById && await tx.activityLog.findFirst({
      where: { ...ofAgents, actor: run.deliveryApprovedById, action: { notIn: AGENT_HARMLESS } }, select: { id: true },
    });
    // Imports, templates and the company builder make agents without a row that names the person.
    const made = await tx.activityLog.findMany({
      where: { ...ofAgents, action: { in: AGENT_CREATED } }, distinct: ["resourceId"], select: { resourceId: true },
    });
    const allKnown = made.length === agentIds.length && run.steps.every((s) => s.agentId);
    const reviewer = run.deliveryApprovedById;
    const handoff = reviewer && await tx.handoffLedger.findFirst({
      where: { tenantId, runId: run.id, OR: [{ claimedBy: reviewer }, { createdBy: reviewer }] }, select: { id: true },
    });
    const evidence = await loadEvidencePack(tx, run.id, tenantId);
    const nothingToCheck = run.resultStatus === "UNVERIFIED" && await runHasNothingToCheck(tx, run.id, tenantId);
    return {
      run: { ...run, nothingToCheck }, playbook: { id: playbook.id, marker, digest: definitionDigest(playbook) }, captures, events, jobEvents,
      reviewerSetUpAgents: agentEdit ? true : allKnown ? false : null, reviewerHandoff: !!handoff, pack: evidence?.pack ?? null, tools: calls.map((c) => c.toolName),
    };
  }, { isolationLevel: "RepeatableRead" });
}

/** 404 not a playbook of a workspace the caller belongs to, 409 + code refused, 503 no signing key. */
export async function signedRunProvenance(
  actor: { tenantId: string; userId: string }, playbookId: string, key?: KeyObject,
): Promise<{ statement: string; signature: string }> {
  const statement = runProvenance(await readFacts(actor, playbookId), new Date());
  if (!key && !signingConfigured()) throw new AppError(503, "This platform has no signing key", undefined, "signing_unavailable");
  const { text, signature } = signCanonical(statement, key ?? registryKey());
  // Every use of the key for this is on record; the row belongs to the playbook, not to the run it speaks about.
  await prisma.activityLog.create({ data: {
    tenantId: actor.tenantId, actor: actor.userId, action: "playbook.provenance_signed", resource: "pipeline", resourceId: playbookId,
    details: { runId: statement.run.id, statementSha256: createHash("sha256").update(text).digest("hex") },
  } });
  return { statement: text, signature };
}
