import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { roleCan, type AppRole } from "../../lib/rbac";
import { canonicalize } from "../approval/exact-action";
import { publicStepInput } from "../run/effect-input";
import { companyModels, connectorTitle, digest, inputSteps, loadConnectors, loadModels, receivedFrom, stepsBefore, type Received,
  type SignedConnector, type SignedModels } from "./ordered-review-content";
import { verifyOrderedSigner } from "./ordered-review-signer";

// Private evidence only. Caller owns a tenant transaction and must authenticate
// the actor. Every decision must carry the named reviewer's own ES256 signature
// (EKP-08); the step cursor is rederived from recorded execution. The runner
// issues and consumes reviews in ordered-review-gate.ts, reviewers sign over
// ordered-review-router.ts; both are behind ORDERED_REVIEW_GATE (OFF).
type Tx = Prisma.TransactionClient;
type Actor = { tenantId: string; userId: string };
const id = z.string().min(1).max(128);
const scope = z.strictObject({
  runId: id, stepIndex: z.number().int().nonnegative(), planVersion: z.number().int().positive(),
  companyId: id, agentId: id, attempt: z.number().int().positive(), actionHash: z.string().regex(/^[a-f0-9]{64}$/),
});
const command = z.discriminatedUnion("kind", [
  scope.extend({ kind: z.literal("select"), reviewers: z.array(id).min(1).max(32) }),
  scope.extend({ kind: z.literal("decide"), position: z.number().int().nonnegative(),
    challenge: z.string().uuid(), decision: z.enum(["APPROVED", "REJECTED"]),
    envelope: z.record(z.string(), z.unknown()) }),
]);
// As wide as what the pipeline routes save: a plan that can be saved can be reviewed.
const steps = z.array(z.object({ name: z.string(), agentRole: z.string(), config: z.unknown().optional(), order: z.number().optional() }).passthrough());
export class OrderedReviewUnavailable extends Error {
  constructor() { super("Ordered review unavailable"); }
}
export function deny(): never { throw new OrderedReviewUnavailable(); }

/** Only the literal "true" opens the gate. Off: ordered steps are refused, as before. */
export function isOrderedReviewGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ORDERED_REVIEW_GATE === "true";
}

/** Everything an agent's own definition gives the model loop. */
const agentFields = { id: true, name: true, role: true, systemPrompt: true, tools: true, model: true, maxTokens: true,
  autonomy: true, modelMode: true, modelModeConfig: true, reasoningEffort: true } as const;
export type ReviewedAgent = Record<keyof typeof agentFields, unknown>;

/**
 * The signed fields of an agent row, without the rest of it. An effort is signed only when one is set: without it the
 * hash is the one of before the field, so no review that is already waiting has to be asked again.
 */
export function reviewedAgent(agent: ReviewedAgent): ReviewedAgent {
  return Object.fromEntries(Object.keys(agentFields).filter(k => k !== "reasoningEffort" || agent.reasoningEffort != null).map(k => [k, agent[k as keyof ReviewedAgent] ?? null])) as ReviewedAgent;
}

/** The same definition as one value, for an approval that waits (step-approval.ts, approval/step-card.ts). null: no agent does the step. */
export function agentDigest(agent: ReviewedAgent | null | undefined): string {
  // Through JSON once: a key without a value is no key.
  const value: unknown = JSON.parse(JSON.stringify(agent ? reviewedAgent(agent) : null));
  return createHash("sha256").update("approval-agent.v1\n").update(canonicalize(value)).digest("hex");
}

/** The plan alone: what stays frozen once a run holds a review. */
export function planHash(plan: unknown) {
  return createHash("sha256").update("ordered-review.plan.v1\n").update(canonicalize(plan)).digest("hex");
}

/** What the reviewers sign: the plan, the agent that will execute the step and everything the step will work with. */
export type ReviewContent = {
  runId: string; stepIndex: number; plan: unknown; agent: ReviewedAgent;
  /** 1 for the first review of the step in this run, one more each time a cut attempt is reviewed again. */
  attempt: number;
  received: Received; models: SignedModels; connectors: SignedConnector[];
};

/**
 * A value inside the signed hash. Keyed with the server's own key: the card hides a private value (the text of a supervised
 * computer effect), and with a plain digest a reviewer could find a short one by trying.
 */
function sealed(domain: string, value: unknown): string {
  const key = process.env.JWT_SECRET;
  if (!key) deny();
  return createHmac("sha256", key).update(`ordered-review.value.${domain}\n`).update(canonicalize(value)).digest("hex");
}

/**
 * Exactly what the reviewers' hash is made of (docs/ordered-review.md, "The signed text"). The card to sign carries it, so a
 * phone can compute the hash itself and compare every part with what it shows. It says no more than the card does: a value
 * that is shown stands here by the digest the card names, one that is hidden (also the rest of an address, and what else
 * tells one connector from another) only by a keyed one. That one is made for this place in this attempt alone: the same
 * value anywhere else gives another, so nobody can try a guess by having it reviewed.
 */
export function signedText({ runId, stepIndex, plan, agent, attempt, received, models, connectors }: ReviewContent): string {
  const hidden = (place: string, value: unknown) => sealed("v2", [runId, stepIndex, attempt, place, value ?? null]);
  const named = (place: string, value: unknown) => {
    const open = publicStepInput(value);
    return open === value ? { sha256: digest(value) } : { hmac: hidden(place, value), shown: { sha256: digest(open) } };
  };
  const sorted = planSteps(plan);
  const step = sorted[stepIndex];
  return canonicalize({
    runId, stepIndex, attempt, planHash: planHash(plan),
    step: step ? { name: step.name, agentRole: step.agentRole, config: step.config ?? null } : null,
    agent: reviewedAgent(agent), companyName: received.companyName, memberInput: received.memberInput,
    inputFrom: inputSteps(sorted, stepIndex), input: named("input", received.input),
    memory: Object.entries(received.memory).map(([key, value]) => ({ key, ...named(`memory:${key}`, value) })),
    models: { mode: models.mode, autoSelection: models.autoSelection, localEngine: models.localEngine, ownerProviders: models.ownerKeys,
      providers: models.providers.map(({ provider, model, endpoint, endpointDigest }, i) => ({ provider, model, endpoint,
        address: endpointDigest === null ? null : { hmac: hidden(`provider:${i}`, endpointDigest) } })) },
    connectors: connectors.map(({ name, title, profile, description, server, parameters, digest: whole }, i) => ({ name,
      title: connectorTitle({ title, profile }), description, server, parameters: named(`parameters:${i}`, parameters),
      source: { hmac: hidden(`connector:${i}`, whole) } })),
  });
}

const hashOfText = (text: string) => createHash("sha256").update("ordered-review.v4\n").update(text).digest("hex");

/** What the reviewers of a review that is issued now sign. */
export const reviewHash = (content: ReviewContent) => hashOfText(signedText(content));

/** The hash of a review that was issued before version 4: it covers the same things and stays valid, but no card can bring its text. */
export function reviewHashV3({ plan, agent, attempt, received, models, connectors }: ReviewContent) {
  const value = (v: unknown) => sealed("v1", v ?? null);
  return createHash("sha256").update("ordered-review.v3\n").update(canonicalize({ plan, agent: reviewedAgent(agent), attempt,
    received: { input: value(received.input), memory: Object.fromEntries(Object.entries(received.memory).map(([k, v]) => [k, value(v)])),
      companyName: received.companyName, memberInput: received.memberInput },
    models, connectors })).digest("hex");
}

/** The text behind a hash, for the card to sign. null: a review from before version 4. */
export function signedTextOf(content: ReviewContent, actionHash: string): { version: 4; text: string } | null {
  const text = signedText(content);
  return hashOfText(text) === actionHash ? { version: 4, text } : null;
}

export type ReviewScope = z.infer<typeof scope>;

/** The plan in execution order, as the runner numbers it. */
export function planSteps(plan: unknown) {
  return steps.parse(plan).map((step, i) => ({ ...step, order: step.order ?? i })).sort((a, b) => a.order - b.order);
}

export function sameStep(a: { name: string; agentRole: string; config?: unknown }, b: typeof a) {
  const fields = (s: typeof a) => canonicalize({ name: s.name, agentRole: s.agentRole, config: s.config ?? null });
  return fields(a) === fields(b);
}

export type Issued = { stepIndex?: unknown; inputs?: unknown; agentId?: unknown; planHash?: unknown; attempt?: unknown };

/** What the server recorded when it issued the run's reviews. */
export async function issuedReviews(tx: Tx, tenantId: string, runId: string): Promise<Issued[]> {
  const rows = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: runId, action: "orderedReview.selected" }, select: { details: true } });
  return rows.flatMap(({ details }) => details && typeof details === "object" ? [details as Issued] : []);
}

const attemptOf = (d: Issued) => typeof d.attempt === "number" ? d.attempt : 1;

/** The newest record of a step's review, or none. */
export function latestIssue(issued: readonly Issued[], stepIndex: number) {
  const own = issued.filter(d => d.stepIndex === stepIndex).sort((a, b) => attemptOf(b) - attemptOf(a));
  if (!own[0]) return undefined;
  const attempt = attemptOf(own[0]);
  return { ...own[0], attempt, unique: own.filter(d => attemptOf(d) === attempt).length === 1 };
}

/** Refuses when an earlier step was rolled back, rerun or edited after the review was issued: the signed step would get other input. */
export async function requireIssuedInputs(tx: Tx, tenantId: string, { runId, stepIndex, attempt }: ReviewScope, inputs: string) {
  const issue = latestIssue(await issuedReviews(tx, tenantId, runId), stepIndex);
  if (!issue?.unique || issue.attempt !== attempt || issue.inputs !== inputs) deny();
}

const authorActions = ["pipeline.create", "pipeline.created_from_nl", "pipeline.update", "pipeline.revision",
  "pipeline.revision.restore", "pipeline.schedule.resume",
  // What makes a pipeline start by itself, and what may start it.
  "webhook.template.install", "webhook.trigger.set", "webhook.sender.grant"];

/**
 * The person who answers for the run and therefore cannot also be one of its reviewers. A run started by hand: who
 * started it, as long as it was never handed to somebody else (the owner is transferable, away and back too). A
 * scheduled or webhook run has no such person: there it is who last created, changed or switched on its pipeline
 * before the run began. A scheduled run that works on a person's computer (schedule-session.ts) names that person as its
 * owner, but nobody started it: the same rule, and lockReviewScope keeps its owner out of the reviewers too.
 * Nobody on record, nobody to answer for it: refused.
 */
export async function requesterOf(tx: Tx, tenantId: string, runId: string): Promise<string> {
  const run = await tx.run.findFirst({ where: { id: runId, tenantId, pipeline: { company: { tenantId } } },
    select: { ownerUserId: true, trigger: true, createdAt: true, pipelineId: true, pipeline: { select: { companyId: true } } } });
  if (!run) deny();
  const origins = await tx.activityLog.findMany({
    where: { tenantId, resource: "run", resourceId: runId, action: { in: ["run.start", "run.owner.assign"] } },
    select: { actor: true, action: true }, take: 2,
  });
  if (run.ownerUserId && (run.trigger !== "scheduled" || origins.length > 0)) {
    if (origins.length !== 1 || origins[0].action !== "run.start" || origins[0].actor !== run.ownerUserId) deny();
    return run.ownerUserId;
  }
  const webhook = run.trigger.startsWith("webhook:");
  if (!webhook && run.trigger !== "scheduled") deny();
  // The webhook's own start record is best effort and may still be missing.
  if (origins.some(o => !webhook || o.action !== "run.start" || o.actor !== "webhook")) deny();
  const author = await tx.activityLog.findFirst({
    where: { tenantId, actor: { not: "system" }, createdAt: { lte: run.createdAt }, OR: [
      { resource: "pipeline", resourceId: run.pipelineId, action: { in: authorActions } },
      // Resuming a company switches its schedules and webhooks on again.
      { resource: "company", resourceId: run.pipeline.companyId, action: "company.resume" }] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { actor: true } });
  return author?.actor ?? deny();
}

/** An event may be made into a run a little later than it came: a credential replaced in this time still counts. */
const DELIVERY_MS = 10 * 60_000;

/**
 * A reviewer who took part in this run although it answers to somebody else: who changed its steps after it was made (the
 * steps are read again when it goes on), or, for a webhook run, who gave out or set a credential of the company that was
 * valid when its event came, and so could have sent it. Such a person would sign their own work.
 */
async function tookPart(tx: Tx, tenantId: string, runId: string, companyId: string, reviewers: string[]): Promise<boolean> {
  const run = await tx.run.findFirst({ where: { id: runId, tenantId, pipeline: { companyId, company: { tenantId } } },
    select: { trigger: true, createdAt: true, pipelineId: true } });
  if (!run) deny();
  if (await tx.activityLog.findFirst({ where: { tenantId, resource: "pipeline", resourceId: run.pipelineId, actor: { in: reviewers },
    action: { in: ["pipeline.revision", "pipeline.revision.restore"] }, createdAt: { gt: run.createdAt } }, select: { id: true } })) return true;
  if (!run.trigger.startsWith("webhook:")) return false;
  // Newest first, up to this run. Whatever happened later says nothing about who could send its event.
  const until = { tenantId, createdAt: { lte: run.createdAt } };
  const changes = await tx.activityLog.findMany({ where: { tenantId, OR: [
    // One secret for the whole company: each install, on whatever pipeline, replaces it.
    { ...until, resource: "pipeline", action: "webhook.template.install", details: { path: ["companyId"], equals: companyId } },
    { ...until, resource: "company", resourceId: companyId, action: { in: [
      "webhook.intake_source.grant", "webhook.intake_source.revoke", "webhook.provider_signature.set", "webhook.provider_signature.revoke"] } },
  ] }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { actor: true, action: true, details: true, createdAt: true } });
  const validFrom = run.createdAt.getTime() - DELIVERY_MS;
  const replaced = new Map<string, number>();
  return changes.some(({ actor, action, details, createdAt }) => {
    const slot = action === "webhook.template.install" ? action
      : `${action.slice(0, action.lastIndexOf("."))} ${String((details as { source?: unknown } | null)?.source)}`;
    const validUntil = replaced.get(slot) ?? Infinity;
    replaced.set(slot, createdAt.getTime());
    return validUntil >= validFrom && !action.endsWith(".revoke") && reviewers.includes(actor);
  });
}

/** The agent's current definition, only inside the run's own company. */
export async function loadReviewedAgent(tx: Tx, tenantId: string, companyId: string, agentId: string): Promise<ReviewedAgent> {
  const agent = await tx.agent.findFirst({ where: { id: agentId, companyId, company: { tenantId } }, select: agentFields });
  return agent ?? deny();
}

/** Everything the reviewers sign for one step, read in the caller's transaction. */
export async function loadReviewContent(tx: Tx, tenantId: string,
  { runId, stepIndex, companyId, agentId, attempt }: Omit<ReviewScope, "actionHash" | "planVersion">) {
  const run = await tx.run.findFirst({ where: { id: runId, tenantId, pipeline: { companyId, company: { tenantId } } },
    select: { input: true, trigger: true, ownerUserId: true, idempotencyKey: true,
      pipeline: { select: { steps: true, company: { select: { name: true, config: true } } } } } });
  if (!run) deny();
  const { steps: plan, company } = run.pipeline;
  const sorted = planSteps(plan);
  const agent = await loadReviewedAgent(tx, tenantId, companyId, agentId);
  const history = await tx.runStep.findMany({ where: { runId, run: { tenantId } },
    select: { id: true, stepIndex: true, status: true, output: true, completedAt: true }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  const content: ReviewContent = { runId, stepIndex, plan, agent, attempt,
    received: receivedFrom(run, sorted, stepIndex, history, company.name),
    models: await loadModels(tx, tenantId, companyId, company.config, run.ownerUserId),
    connectors: await loadConnectors(tx, tenantId, agent.tools) };
  return { content, sorted, history };
}

/** A spent review carries `consumedAt` after its signatures. */
export function isSpent(decisions: unknown): boolean {
  return Array.isArray(decisions) && decisions.some(d => !!d && typeof d === "object" && "consumedAt" in d);
}

/**
 * The steps whose signatures were spent and which have not ended: their agent may be
 * working on exactly what the reviewers saw. The caller holds the run row lock, which
 * spending a review also takes, so a message is either set aside at the start or refused here.
 */
export async function openSignedSteps(tx: Tx, tenantId: string, runId: string): Promise<number[]> {
  const reviews = await tx.orderedStepReview.findMany({ where: { tenantId, runId, closed: true }, select: { stepIndex: true, decisions: true } });
  const spent = reviews.filter(r => isSpent(r.decisions)).map(r => r.stepIndex);
  if (spent.length === 0) return [];
  // A running step can be marked rolled back while its agent still works: only one that has an end time has ended.
  const done = await tx.runStep.findMany({ where: { runId, run: { tenantId }, stepIndex: { in: spent }, OR: [{ status: "COMPLETED" }, { status: "ROLLED_BACK", completedAt: { not: null } }] }, select: { stepIndex: true } });
  return spent.filter(i => !done.some(s => s.stepIndex === i));
}

export async function signedStepOpen(tx: Tx, tenantId: string, runId: string): Promise<boolean> {
  return (await openSignedSteps(tx, tenantId, runId)).length > 0;
}

/**
 * Locks the run and re-proves the whole review scope: current plan, agent, input, models and
 * connectors, the requester, recorded step cursor, every named member and the deadline on the
 * database clock. Reviews are written while the run waits and consumed only
 * once it runs again. "continuing" is the same signed attempt going on after a pause of its own:
 * its signatures are spent, so their deadline no longer counts, and its own row is there. "lapsed" is "waiting" after the
 * time for a signature is over: could a new reading still be signed?
 * Any mismatch refuses.
 */
export async function lockReviewScope(tx: Tx, tenantId: string, s: ReviewScope, phase: "waiting" | "running" | "continuing" | "lapsed") {
  const { companyId, runId, stepIndex, planVersion, actionHash } = s;
  const [status, state] = phase === "waiting" || phase === "lapsed" ? ["WAITING_APPROVAL", "NEEDS_APPROVAL"] : ["RUNNING", "RUNNING"];
  // Serialize selection, decisions, edits and cancellation at the run.
  const [run] = await tx.$queryRaw<Array<{ owner: string | null; steps: unknown; deadline: Date | null }>>`
    SELECT r.owner_user_id AS owner, p.steps, r.deadline FROM runs r
    JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
    WHERE r.id = ${runId} AND r.tenant_id = ${tenantId} AND c.tenant_id = ${tenantId}
      AND c.id = ${companyId} AND r.workspace_id = c.id AND r.plan_version = ${planVersion}
      AND r.status::text = ${status} AND r.state::text = ${state}
      AND r.resume_cursor = ${stepIndex} AND p.pipeline_type = 'SEQUENTIAL'
    FOR UPDATE OF r FOR SHARE OF p, c`;
  if (!run || runId.startsWith("pr16_")) deny();
  const { content, sorted, history } = await loadReviewContent(tx, tenantId, s);
  if (reviewHash(content) !== actionHash && reviewHashV3(content) !== actionHash) deny();
  const owner = await requesterOf(tx, tenantId, runId);
  const step = sorted[stepIndex];
  if (!step) deny();
  // Trusted cursor: resume_cursor alone is not proof. Everything that runs before this step must
  // have completed and nothing after it may have a row. This step itself may only have attempts that are over:
  // an open one (parked on a tool approval, for example) would be resumed with a prompt nobody signed.
  const before = stepsBefore(sorted, stepIndex);
  const over = (h: (typeof history)[number]) => h.status === "FAILED" || (h.status === "ROLLED_BACK" && h.completedAt !== null);
  if (history.some(h => h.stepIndex === stepIndex ? phase !== "continuing" && !over(h) : !before.includes(h.stepIndex))) deny();
  // A row left RUNNING by a crashed worker does not count once a retry completed that earlier step.
  if (before.some(i => !history.some(h => h.stepIndex === i && h.status === "COMPLETED"))) deny();
  // A claimed handoff would run the step on another provider and model than the signed one.
  if (await tx.handoffLedger.count({ where: { tenantId, runId, stepIndex, status: "CLAIMED" } }) > 0) deny();
  const inputs = createHash("sha256").update(JSON.stringify(history.filter(h => h.stepIndex !== stepIndex)
    .map(h => [h.id, h.stepIndex, h.status, h.output]))).digest("hex");
  const { orderedApprovers } = z.object({ orderedApprovers: z.array(id).min(1).max(32) }).parse(step.config);
  const users = [owner, ...orderedApprovers];
  if (new Set(users).size !== users.length || (run.owner && orderedApprovers.includes(run.owner))) deny();
  if (await tookPart(tx, tenantId, runId, companyId, orderedApprovers)) deny();

  // Recheck the entire roster, including prior signers. Rejoining creates a
  // new membership and cannot revive an old challenge.
  const roster = await tx.$queryRaw<Array<{ id: string; userId: string; role: AppRole }>>`
    SELECT m.id, u.id AS "userId", u.role FROM company_members m
    JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    WHERE m.tenant_id = ${tenantId} AND m.company_id = ${companyId}
      AND u.id = ANY(${users}::text[]) AND u.email_verified_at IS NOT NULL
    ORDER BY u.id FOR SHARE OF m, u`;
  const memberships = users.map((uid, i) => {
    const member = roster.find(row => row.userId === uid);
    if (!member || (i > 0 && !roleCan(member.role, "approval:decide"))) deny();
    return member.id;
  });
  const known = { owner, step, content, plan: planHash(run.steps), orderedApprovers, memberships, inputs };
  if (phase === "continuing" || phase === "lapsed") return { ...known, deadline: run.deadline ?? new Date(0), now: new Date() };
  const [clock] = await tx.$queryRaw<Array<{ now: Date }>>`
    SELECT clock_timestamp() AS now FROM runs WHERE id = ${runId} AND tenant_id = ${tenantId}
      AND deadline > (clock_timestamp() AT TIME ZONE 'UTC')`;
  if (!clock || !run.deadline) deny();
  return { ...known, deadline: run.deadline, now: clock.now };
}

/** `audit` adds server-written facts to the activity record, never authority. */
export async function recordOrderedReview(tx: Tx, actor: Actor, raw: unknown, audit: Record<string, string | null> = {}) {
  const cmd = command.parse(raw);
  const { tenantId, userId } = actor;
  const { companyId, runId, stepIndex, planVersion, actionHash, agentId, attempt } = cmd;
  const key = { tenantId, runId, stepIndex };
  const { owner, deadline, orderedApprovers, memberships, inputs, plan, now } =
    await lockReviewScope(tx, tenantId, { companyId, runId, stepIndex, planVersion, actionHash, agentId, attempt }, "waiting");
  const challenge = randomUUID();
  let closed = false;
  let position = 0;
  if (cmd.kind === "select") {
    if (userId !== owner || canonicalize(cmd.reviewers) !== canonicalize(orderedApprovers)) deny();
    const issue = { planVersion, companyId, actionHash, ownerId: owner, memberships, challenge };
    const last = latestIssue(await issuedReviews(tx, tenantId, runId), stepIndex)?.attempt ?? 0;
    const row = await tx.orderedStepReview.findFirst({ where: key });
    if (attempt !== last + 1 || !row !== (last === 0)) deny();
    if (!row) await tx.orderedStepReview.create({ data: { ...key, ...issue } });
    else {
      // Again only after the earlier signatures were spent on an attempt that did not finish; a rejected or lapsed
      // review stays final. The answers given then stay in the activity log.
      if (!isSpent(row.decisions)) deny();
      const again = await tx.orderedStepReview.updateMany({ where: { ...key, challenge: row.challenge, closed: true },
        data: { ...issue, position: 0, closed: false, decisions: [] } });
      if (again.count !== 1) deny();
    }
  } else {
    await requireIssuedInputs(tx, tenantId, cmd, inputs);
    const row = await tx.orderedStepReview.findFirst({ where: { ...key, planVersion, companyId,
      actionHash, ownerId: owner, memberships: { equals: memberships }, closed: false,
      position: cmd.position, challenge: cmd.challenge } });
    if (!row || orderedApprovers[row.position] !== userId ||
        !Array.isArray(row.decisions) || row.decisions.length !== row.position) deny();
    const signer = await verifyOrderedSigner(tx, { tenantId, userId, runId, stepIndex, position: row.position,
      challenge: row.challenge, actionHash, expiresAt: deadline, decision: cmd.decision }, cmd.envelope, now);
    if (!signer) deny();
    position = row.position + 1;
    closed = cmd.decision === "REJECTED" || position === orderedApprovers.length;
    const receipt = { userId, position: row.position, decision: cmd.decision,
      challenge: row.challenge, at: now.toISOString(), deviceId: signer.deviceId, keyId: signer.keyId };
    const result = await tx.orderedStepReview.updateMany({
      where: { ...key, challenge: row.challenge, position: row.position, closed: false },
      data: { decisions: [...row.decisions, receipt], position, closed, challenge },
    });
    if (result.count !== 1) deny();
  }
  await tx.activityLog.create({ data: { tenantId, actor: userId, resource: "run", resourceId: runId,
    action: "orderedReview." + (cmd.kind === "select" ? "selected" : cmd.decision),
    details: { ...audit, stepIndex, planVersion, actionHash, position, inputs, agentId, planHash: plan, attempt } } });
  return closed ? { closed } : { closed, position, challenge, reviewer: orderedApprovers[position] };
}

const approvals = z.array(z.object({ userId: id, position: z.number().int(), decision: z.literal("APPROVED") }).passthrough());

/** The executor's own copies: they must be exactly what was reviewed. */
export type Executing = { name: string; agentRole: string; config: unknown; agent: ReviewedAgent; received: Received; companyConfig: unknown };
/** What the executor may use for the signed step, and nothing else. */
export type Signed = { models: SignedModels; connectors: SignedConnector[] };

function requireReviewed(executing: Executing, step: Parameters<typeof sameStep>[0], content: ReviewContent): Signed {
  const { received, models, connectors } = content;
  if (!sameStep(executing, step) || canonicalize(reviewedAgent(executing.agent)) !== canonicalize(reviewedAgent(content.agent)) ||
      digest(executing.received) !== digest(received) ||
      digest(companyModels(executing.companyConfig)) !== digest({ mode: models.mode, autoSelection: models.autoSelection })) deny();
  return { models, connectors };
}

/**
 * Spends a fully approved review, once, for the step the run is about to
 * execute (`executing`). The consumption is appended to the decision list, so a rejected,
 * unfinished or already spent review never matches again.
 */
export async function consumeOrderedReview(tx: Tx, tenantId: string, s: ReviewScope, executing: Executing): Promise<Signed> {
  const { companyId, runId, stepIndex, planVersion, actionHash, attempt } = s;
  const { owner, step, content, orderedApprovers, memberships, inputs, now } = await lockReviewScope(tx, tenantId, s, "running");
  const accepted = requireReviewed(executing, step, content);
  await requireIssuedInputs(tx, tenantId, s, inputs);
  const row = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex, planVersion, companyId,
    actionHash, ownerId: owner, memberships: { equals: memberships }, closed: true, position: orderedApprovers.length } });
  const signed = approvals.safeParse(row?.decisions);
  if (!row || !signed.success || signed.data.length !== orderedApprovers.length ||
      signed.data.some((d, i) => d.userId !== orderedApprovers[i] || d.position !== i)) deny();
  const spent = await tx.orderedStepReview.updateMany({
    where: { tenantId, runId, stepIndex, challenge: row.challenge, closed: true },
    data: { challenge: randomUUID(), decisions: [...(row.decisions as Prisma.InputJsonArray), { consumedAt: now.toISOString() }] },
  });
  if (spent.count !== 1) deny();
  await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId,
    action: "orderedReview.consumed", details: { stepIndex, planVersion, actionHash, attempt } } });
  return accepted;
}

/** The same signed attempt goes on after a pause of its own (a tool approval, the global stop): nothing it was signed with may have changed. */
export async function continueOrderedReview(tx: Tx, tenantId: string, s: ReviewScope, executing: Executing): Promise<Signed> {
  const { runId, stepIndex, planVersion, companyId, actionHash } = s;
  const { owner, step, content, inputs } = await lockReviewScope(tx, tenantId, s, "continuing");
  const accepted = requireReviewed(executing, step, content);
  await requireIssuedInputs(tx, tenantId, s, inputs);
  const row = await tx.orderedStepReview.findFirst({ where: { tenantId, runId, stepIndex, planVersion, companyId,
    actionHash, ownerId: owner, closed: true } });
  if (!row || !isSpent(row.decisions)) deny();
  return accepted;
}
