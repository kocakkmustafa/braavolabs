import type { Prisma } from "@prisma/client";
import { tenantTx } from "../../lib/db";
import { publicStepInput } from "../run/effect-input";
import { deny, isSpent, planSteps, reviewedAgent, type ReviewContent } from "./ordered-review";
import { digest, groupOf } from "./ordered-review-content";
import { currentReviewScope } from "./ordered-review-gate";

// EKP-08 w: what people see of an ordered review (docs/ordered-review.md). Only the named reviewers and the person who
// answers for the run get anything, and of the run's texts no more than the run view shows. Nothing here can decide.
type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
type Row = { stepIndex: number; memberships: string[]; position: number; closed: boolean; decisions: unknown };
const LIST_MAX = 100;

/** Longest text of one value on the card. The digest always covers the whole value. */
export const SHOWN_CHARS = 20_000;
export type Shown = { text: string; length: number; cut: boolean; redacted: boolean; sha256: string };

/** One value as a reviewer reads it: what the run view shows of it, with a clear mark when it is cut. */
export function shown(value: unknown): Shown {
  const open = publicStepInput(value);
  const text = typeof open === "string" ? open : JSON.stringify(open ?? null, null, 2);
  // Never half of a surrogate pair at the cut.
  const end = /[\uD800-\uDBFF]/.test(text.charAt(SHOWN_CHARS - 1)) ? SHOWN_CHARS - 1 : SHOWN_CHARS;
  return { text: text.length > SHOWN_CHARS ? text.slice(0, end) : text, length: text.length, cut: text.length > SHOWN_CHARS,
    redacted: open !== value, sha256: digest(value) };
}

const stateOf = (row: Row) => {
  const answers = Array.isArray(row.decisions) ? row.decisions as Array<{ decision?: unknown }> : [];
  return !row.closed ? "waiting" : answers.some(d => d?.decision === "REJECTED") ? "rejected" : isSpent(row.decisions) ? "used"
    : row.position === row.memberships.length - 1 ? "approved" : "expired";
};

/** Everything the signature covers, as text: the digests are of the whole values, also where the text is cut. */
export async function reviewCard(tx: Tx, tenantId: string, runId: string, row: Row, content: ReviewContent) {
  const steps = planSteps(content.plan);
  const step = steps[row.stepIndex] ?? deny();
  const start = groupOf(steps, row.stepIndex)[0];
  const { received, models, connectors } = content;
  const members = await tx.companyMember.findMany({ where: { tenantId, id: { in: row.memberships } },
    select: { id: true, userId: true, user: { select: { name: true, email: true } } } });
  const answers = (Array.isArray(row.decisions) ? row.decisions : []) as Array<{ decision?: string; at?: string }>;
  const person = (membership: string) => {
    const m = members.find(x => x.id === membership);
    return { userId: m?.userId ?? null, name: m ? m.user.name || m.user.email : null };
  };
  const cut = content.attempt > 1 ? await tx.runStep.findMany({ where: { runId, run: { tenantId }, stepIndex: row.stepIndex, status: { in: ["FAILED", "ROLLED_BACK"] } },
    select: { completedAt: true, toolCalls: { select: { toolName: true, status: true }, orderBy: { createdAt: "asc" } } }, orderBy: { createdAt: "asc" } }) : [];
  return {
    runId, stepIndex: row.stepIndex, position: row.position, reviewerCount: row.memberships.length - 1, attempt: content.attempt,
    step: { name: step.name, agentRole: step.agentRole, config: step.config ?? null },
    // Signed together with the plan: the definition the step will run with.
    agent: reviewedAgent(content.agent),
    companyName: received.companyName,
    // Where the input comes from: the run itself or the steps right before this one.
    inputFrom: start > 0 ? groupOf(steps, start - 1).map(i => steps[i].name) : [],
    input: shown(received.input),
    memory: Object.entries(received.memory).map(([key, value]) => ({ key, ...shown(value) })),
    models: { mode: models.mode, autoSelection: models.autoSelection, localEngine: models.localEngine, ownerPays: !!models.ownerKeys?.length,
      providers: models.providers.map(({ provider, model, endpoint }) => ({ provider, model, endpoint })) },
    connectors: connectors.map(({ name, description, server }) => ({ name, description, server })),
    // What cut attempts of this step may already have done.
    earlierAttempts: cut.map(({ completedAt, toolCalls }) => ({ endedAt: completedAt?.toISOString() ?? null,
      tools: toolCalls.map(({ toolName, status }) => ({ name: toolName, status })) })),
    requester: person(row.memberships[0]),
    reviewers: row.memberships.slice(1).map((membership, i) => ({ ...person(membership), decision: answers[i]?.decision ?? null, at: answers[i]?.at ?? null })),
  };
}

const memberIds = async (tx: Tx, { tenantId, userId }: Actor) =>
  (await tx.companyMember.findMany({ where: { tenantId, userId }, select: { id: true } })).map(m => m.id);

/** The review at the run's current step without a key: to read, not to sign. For its reviewers and its requester. */
export async function viewOrderedReview(actor: Actor, runId: string) {
  const { tenantId } = actor;
  return tenantTx(async tx => {
    const mine = await memberIds(tx, actor);
    const run = await tx.run.findFirst({ where: { id: runId, tenantId }, select: { resumeCursor: true, status: true, deadline: true } });
    if (run?.resumeCursor == null) deny();
    const row = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex: run.resumeCursor, memberships: { hasSome: mine } } });
    if (!row) deny();
    const { scope, content } = await currentReviewScope(tx, tenantId, runId, row.stepIndex);
    const lapsed = !!run.deadline && run.deadline <= new Date();
    return { ...await reviewCard(tx, tenantId, runId, row, content), runStatus: run.status, state: stateOf(row),
      // Something changed since it was issued, so nobody can sign it any more.
      outdated: !row.closed && (lapsed || row.actionHash !== scope.actionHash),
      myTurn: !row.closed && run.status === "WAITING_APPROVAL" && mine.includes(row.memberships[row.position + 1]),
      expiresAt: row.closed ? null : run.deadline?.toISOString() ?? null };
  });
}

/** Open reviews the caller is named in or answers for, the ones waiting for the caller first. `more`: there are others. */
export async function listOrderedReviews(actor: Actor) {
  const { tenantId } = actor;
  return tenantTx(async tx => {
    const mine = await memberIds(tx, actor);
    if (mine.length === 0) return { items: [], more: false };
    const found = await tx.orderedStepReview.findMany({
      where: { tenantId, closed: false, memberships: { hasSome: mine }, run: { tenantId, status: { in: ["WAITING_APPROVAL", "PAUSED"] } } },
      select: { runId: true, stepIndex: true, position: true, memberships: true,
        run: { select: { status: true, deadline: true, pipeline: { select: { name: true, steps: true, company: { select: { name: true } } } } } } },
      orderBy: [{ run: { deadline: "asc" } }, { runId: "asc" }] });
    const items = found.map(({ runId, stepIndex, position, memberships, run }) => {
      const steps = Array.isArray(run.pipeline.steps) ? run.pipeline.steps : [];
      let stepName: string | null = null;
      try { stepName = planSteps(steps)[stepIndex]?.name ?? null; } catch { /* the plan was edited into something unreadable */ }
      return { runId, stepIndex, position, reviewerCount: memberships.length - 1, stepName, pipelineName: run.pipeline.name,
        companyName: run.pipeline.company.name, runStatus: run.status, expiresAt: run.deadline?.toISOString() ?? null,
        myTurn: run.status === "WAITING_APPROVAL" && mine.includes(memberships[position + 1]), requester: mine.includes(memberships[0]) };
    }).sort((a, b) => Number(b.myTurn) - Number(a.myTurn));
    return { items: items.slice(0, LIST_MAX), more: items.length > LIST_MAX };
  });
}
