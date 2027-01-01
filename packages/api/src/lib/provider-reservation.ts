import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import type { ChatCompletionResult } from "../services/ai-client";
import type { ProviderChainSource } from "../services/provider-chain";
import { reserve, resolveHold, type Call, type Scope } from "../modules/spend-cap/reservation";
import { currentTenantContext, runWithTenant } from "./tenant-context";
import { tenantTx } from "./db";
import { spendStore, type Admission } from "./spend-store";
import { mayWork, type RerunStand } from "../modules/run/rerun-stand";
import { loopRefusal, spendStopScope } from "../modules/spend-cap/spend-stop";
import { samePricedModel, validBound, type CallBound } from "../modules/spend-cap/route-policy";

/** Activity marker: the provider answered a call with another provider or model than approved. */
export const HOLD_IDENTITY_MISMATCH = "model.hold.identity-mismatch";
/** Activity marker: a turn whose reservation was given back went on with a model that needs none (the tenant's own endpoint). */
export const TURN_WITHOUT_HOLD = "model.turn.local";

/** A limit the customer set: one of the ledger's, or `step`, the allowance the caller gave this one loop. */
export type SpendLimit = Scope | "step";

export class SpendBlocked extends Error {
  /**
   * `limit`: set only for a call of a governed step that a limit of the customer does not cover; the step may then go on with a
   * local model (MAL-05), because there the person sees the switch. Every other refusal leaves it out.
   */
  constructor(readonly reason: string, readonly limit?: SpendLimit) { super("Provider spend blocked: " + reason); }
}

/**
 * Not sent only because the run waits: a pause, or the approval of another step. Nothing was paid and what was reserved is given back,
 * so the step can go on later. Every other reason (a stop, a cancel, a limit, a halted tenant) stays an ordinary refusal.
 */
export class SpendWaits extends SpendBlocked {
  constructor(readonly runStatus: "PAUSED" | "WAITING_APPROVAL") { super("the run waits"); }
}

type Claim = { tenantId: string; runId: string; runStepId: string; companyId?: string; claimStartedAt?: Date };

/** The refusal of a step that may not spend now: `blocked`, unless its run only waits and the step is still this worker's. */
async function refusal(claim: Claim, blocked: SpendBlocked): Promise<SpendBlocked> {
  const { tenantId, runId, runStepId: id, companyId, claimStartedAt } = claim;
  try {
    return await runWithTenant(tenantId, () => tenantTx(async tx => {
      const fence = await tx.spendFence.findUnique({ where: { tenantId } });
      const step = await tx.runStep.findFirst({
        where: { id, runId, status: "RUNNING", startedAt: claimStartedAt,
          run: { pipeline: { companyId, company: { tenantId, status: "ACTIVE" } } } },
        select: { run: { select: { status: true } } },
      });
      const status = step?.run.status;
      return !fence?.halted && (status === "PAUSED" || status === "WAITING_APPROVAL") ? new SpendWaits(status) : blocked;
    }));
  } catch { return blocked; }
}

export type Attempt = Readonly<Call & {
  runId: string; stepId: string; companyId: string; provider: string; model: string;
  source: ProviderChainSource | undefined;
  /** Size metadata for the worst-case price. Never content or credentials. */
  bound?: CallBound;
  /** A step a person asked to repeat, on a run that is over (run/rerun-stand.ts). */
  rerun?: RerunStand;
}>;
type Permit = Readonly<Attempt & { maximum: bigint; expiresAt: number }>;
type Terminal = Call & { outside: Admission["outside"] } & (
  | { kind: "final"; actual: bigint; inputTokens?: number; outputTokens?: number }
  | { kind: "proven-no-charge" }
);

// Server-only capability. Never construct from a route body, tool input or model response.
export interface ProviderAuthority {
  // Verify the acting principal, approval and complete outside ledger under the tenant lock.
  // Quote covers all input, output, tools, reasoning and fees on this credential route.
  approved(tx: Prisma.TransactionClient, attempt: Attempt, period: Date): Promise<
    (Admission & Call & { approved: true; expiresAt: number }) | null>;
  // Only a gateway enforcing the expiry, all-in maximum and single use of callId
  // at acceptance can implement this. No generic SDK or retry fallback.
  sendBounded(permit: Permit, payload: readonly unknown[]): Promise<ChatCompletionResult>;
  // Authenticated terminal readback by idempotency key, independent of transport outcome.
  // No-charge must irrevocably close that key against future acceptance.
  receipt(call: Call): Promise<Terminal | null>;
  // Optional: true only when nothing reached the provider for this call. It must
  // also close the key so a later send is refused; receipt then reports no charge.
  noCharge?(call: Call): Promise<boolean>;
}

export async function reconcileProviderCall(key: Call, authority: Pick<ProviderAuthority, "receipt">) {
  const call = Object.freeze({ tenantId: key.tenantId, callId: key.callId, binding: key.binding });
  const context = currentTenantContext();
  if (!context || (context.kind === "tenant" ? context.tenantId !== call.tenantId
    : context.reason !== "worker:pipeline-runs")) throw new SpendBlocked("invalid context");
  const proof = await authority.receipt(call);
  if (!proof || proof.tenantId !== call.tenantId || proof.callId !== call.callId ||
      proof.binding !== call.binding || (proof.kind !== "final" && proof.kind !== "proven-no-charge")) {
    throw new SpendBlocked("pending receipt");
  }
  const store = spendStore({
    target: () => null, admit: async () => null,
    async reconcile(tx, _, row) {
      if (proof.kind === "final" && Number.isSafeInteger(proof.inputTokens) && Number.isSafeInteger(proof.outputTokens)
          && proof.inputTokens! >= 0 && proof.outputTokens! >= 0) {
        await tx.activityLog.create({ data: {
          tenantId: call.tenantId, actor: "system", resource: "run", resourceId: row.runId,
          action: "model.receipt.tokens", details: { callId: call.callId, runStepId: row.stepId,
            inputTokens: proof.inputTokens!, outputTokens: proof.outputTokens! },
        } });
      }
      return { verified: true, outside: proof.outside };
    },
  });
  return { state: await runWithTenant(call.tenantId, () => resolveHold(store, call, proof)), proof };
}

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
/** `again`: how many earlier claims of the step reserved this turn and sent nothing. */
function attemptId(tenant: string, run: string, step: string, turn: number, again = 0) {
  return digest(["provider.v1", tenant, run, step, turn, ...(again ? [again] : [])]);
}

/** KOD-10: the calls that only read a finished result (pipeline/second-read.ts) have their own numbers: they are no turn of the step. */
const readingId = (tenant: string, run: string, step: string, n: number) => digest(["second-read.v1", tenant, run, step, n]);
/** How many readings of this step are on record among these rows. */
function readings(s: { tenantId: string; runId: string; stepId: string }, ids: { has(callId: string): boolean }): number {
  let n = 0;
  while (ids.has(readingId(s.tenantId, s.runId, s.stepId, n))) n++;
  return n;
}
const readingsOnRecord = async (tx: Prisma.TransactionClient, s: { tenantId: string; runId: string; stepId: string }) =>
  readings(s, new Set((await tx.spendHold.findMany({ where: { tenantId: s.tenantId, runId: s.runId, stepId: s.stepId }, select: { callId: true } }))
    .map(r => r.callId)));

/**
 * May a reading be reserved now? The step's own calls are over: none of its holds is open, a reading's neither, and all of them
 * belong to this step. Whether this very result was read before is decided by whoever asks for the reading.
 */
async function mayRead(tx: Prisma.TransactionClient,
  s: { tenantId: string; runId: string; stepId: string; agentId: string; companyId: string; projectId: string }): Promise<boolean> {
  const rows = await tx.spendHold.findMany({ where: { tenantId: s.tenantId, runId: s.runId, stepId: s.stepId },
    select: { state: true, agentId: true, companyId: true, projectId: true } });
  return rows.every(r => r.state !== "open" && r.agentId === s.agentId && r.companyId === s.companyId && r.projectId === s.projectId);
}

/** A reservation an earlier claim of the step gave back: the ledger holds the proof that nothing was sent. */
const givenBack = (row: { state: string; actual: bigint | null; claimAt: Date } | undefined, claim: Date | undefined) =>
  row?.state === "cancelled" && row.actual === null && !!claim && row.claimAt.getTime() < claim.getTime();

async function sendsAgain(tx: Prisma.TransactionClient,
  s: { tenantId: string; runId: string; stepId: string; claim: Date }, turn: number): Promise<number> {
  const rows = await tx.spendHold.findMany({ where: { tenantId: s.tenantId, runId: s.runId, stepId: s.stepId, state: "cancelled" },
    select: { callId: true, state: true, actual: true, claimAt: true } });
  const byId = new Map(rows.map(r => [r.callId, r]));
  let again = 0;
  while (givenBack(byId.get(attemptId(s.tenantId, s.runId, s.stepId, turn, again)), s.claim)) again++;
  return again;
}

// This proves continuity only within the governed step. It cannot certify
// untracked transport attempts or seal a whole session. The equality check
// bounds hashing by actual persisted rows, never by a transcript alone.
async function settledPrefix(
  tx: Prisma.TransactionClient,
  scope: { tenantId: string; runId: string; stepId: string; agentId: string; companyId: string; projectId: string },
  turns: number,
  claim: Date,
  resumeAt?: Date,
) {
  const { tenantId, runId, stepId, companyId, projectId, agentId } = scope;
  const rows = await tx.spendHold.findMany({
    where: { tenantId, runId, stepId },
    select: { callId: true, agentId: true, companyId: true, projectId: true, claimAt: true, state: true, actual: true },
  });
  const byId = new Map(rows.map(r => [r.callId, r]));
  // One settled call for each turn, and before it only what earlier claims gave back. The turn that comes next has nothing else.
  // A turn without any row was not governed: a governed send reserves first and rows are never deleted. That is how a step looks
  // that waited while the cap was switched on (or off and on), and one a local model answered. It is passed over only when the
  // saved checkpoint is beyond it; its cost is in the run and step cost, and it is not sent again.
  // A turn that has nothing but what was given back is one of these only when a local model is on record for it (noteLocalTurn).
  // A reading of an earlier result is no turn of the step, whatever became of it.
  let known = readings(scope, byId);
  let ungoverned = -1;
  const returned: number[] = [];
  for (let turn = 0; turn <= turns; turn++) {
    let again = 0;
    while (givenBack(byId.get(attemptId(tenantId, runId, stepId, turn, again)), claim)) again++;
    known += again;
    if (turn === turns) break;
    const row = byId.get(attemptId(tenantId, runId, stepId, turn, again));
    if (!row) { ungoverned = turn; if (again) returned.push(turn); continue; }
    if (row.state !== "settled") return false;
    known++;
  }
  if (known !== rows.length) return false;
  if (ungoverned >= 0) {
    const step = await tx.runStep.findFirst({ where: { id: stepId, runId, run: { pipeline: { company: { tenantId } } } }, select: { transcript: true } });
    const saved = (step?.transcript as { turn?: unknown } | null)?.turn;
    // A call of unknown price has no row either, and what it cost is on no other record.
    if (typeof saved !== "number" || ungoverned >= saved || await unpricedEnded(tx, tenantId, runId, stepId)) return false;
    if (returned.length) {
      const wentLocal = new Set((await tx.activityLog.findMany({ where: { tenantId, resource: "run", resourceId: runId, action: TURN_WITHOUT_HOLD,
        details: { path: ["runStepId"], equals: stepId } }, select: { details: true } }))
        .map(({ details }) => (details as { turn?: unknown } | null)?.turn));
      if (!returned.every(turn => wentLocal.has(turn))) return false;
    }
  }
  for (const row of rows) {
    if ((row.state === "settled") !== (row.actual !== null) || row.companyId !== companyId ||
        row.projectId !== projectId || row.agentId !== agentId ||
        (resumeAt && row.claimAt.getTime() >= resumeAt.getTime())) return false;
  }
  return true;
}

/**
 * Called before a local model is asked for a turn of a governed step. A turn that an earlier claim reserved and gave back unsent (a
 * pause in that moment) gets no hold this time, whatever brought the local model: a spend limit, a provider passed over for its
 * failures, another order of the customer's providers. The record is what lets the step be taken up again after it.
 */
export async function noteLocalTurn(claim: Claim, turn: number): Promise<void> {
  const { tenantId, runId, runStepId: stepId, claimStartedAt } = claim;
  if (!claimStartedAt) return;
  await runWithTenant(tenantId, () => tenantTx(async tx => {
    if (await sendsAgain(tx, { tenantId, runId, stepId, claim: claimStartedAt }, turn) === 0) return;
    await tx.activityLog.create({ data: { tenantId, actor: "system", resource: "run", resourceId: runId, action: TURN_WITHOUT_HOLD,
      details: { runStepId: stepId, turn } } });
  }));
}

/**
 * A request of unknown price that was answered, or that ended the step. One that failed on the company's key is on record
 * too (`stepContinues`): the loop itself goes on after it with the next send, and so may a resume.
 */
async function unpricedEnded(tx: Prisma.TransactionClient, tenantId: string, runId: string, stepId: string) {
  const step = { details: { path: ["runStepId"], equals: stepId } };
  const count = (...and: Prisma.ActivityLogWhereInput[]) => tx.activityLog.count({
    where: { tenantId, resource: "run", resourceId: runId, action: "model.cost.unknown", AND: [step, ...and] } });
  return await count() > await count({ details: { path: ["stepContinues"], equals: true } });
}

// Only a persisted, settled checkpoint of a previous claim can advance
// the attempt sequence. An old, truncated or modified prompt is not a counter.
// Turn 0 (paused before the first request) counts only while the step has no hold at all
// and no request of unknown price on record: such a request is sent without a hold.
export async function resumedTurnBase(scope: {
  tenantId: string; runId: string; runStepId: string; claimStartedAt?: Date; rerun?: RerunStand;
}) {
  const { tenantId, runId, runStepId: stepId, claimStartedAt, rerun } = scope;
  const context = currentTenantContext();
  if (!claimStartedAt || !context || (context.kind === "tenant" ? context.tenantId !== tenantId
    : context.reason !== "worker:pipeline-runs")) throw new SpendBlocked("invalid resume");
  const base = await runWithTenant(tenantId, () => tenantTx(async tx => {
    const step = await tx.runStep.findFirst({
      where: { id: stepId, runId, startedAt: claimStartedAt, status: "RUNNING",
        run: { pipeline: { company: { tenantId } } } },
      select: { transcript: true, agentId: true, run: { select: {
        status: true, completedAt: true, pipelineId: true, pipeline: { select: { companyId: true } },
      } } },
    });
    const turn = (step?.transcript as { turn?: unknown } | null)?.turn;
    if (!step?.agentId || !mayWork(rerun, step.run) || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 0 ||
        !await settledPrefix(tx, { tenantId, runId, stepId, agentId: step.agentId,
          projectId: step.run.pipelineId, companyId: step.run.pipeline.companyId }, turn, claimStartedAt, claimStartedAt) ||
        (turn === 0 && await unpricedEnded(tx, tenantId, runId, stepId))) {
      return null;
    }
    return turn;
  }));
  if (base === null) throw await refusal(scope, new SpendBlocked("unverified checkpoint"));
  return base;
}

const usd = (micros: bigint) => String(Number(micros) / 1e6);

/** The USD limit of the run behind an allowance, and how many steps share what is left of it. */
export type RunLimit = Readonly<{ micros: number; sharing: number }>;

/** Why a run's own USD limit refuses a call: the limit, the most the call can cost and an amount that is enough for it. */
function limitTooSmall({ micros, sharing }: RunLimit, maximum: bigint, left: bigint): string {
  // Each step that runs side by side gets its part of a raise only.
  const cents = (BigInt(micros) + (maximum - left) * BigInt(sharing)) / 10_000n + 1n; // the next whole cent
  return `the run's limit of ${usd(BigInt(micros))} USD is too small. This call can cost up to ${usd(maximum)} USD and ` +
    `${usd(left)} USD is left for it. Set the limit to at least ${usd(cents * 10_000n)} USD.`;
}

export async function reservedProviderCall(
  scope: { tenantId: string; runId: string; runStepId: string; companyId: string;
    claimStartedAt?: Date; providerAuthority?: ProviderAuthority; hierarchical?: "manager" | "worker"; rerun?: RerunStand;
    /** KOD-10: this call only reads the finished result of the step. */ secondRead?: boolean },
  request: { provider: string; model: string; source?: ProviderChainSource; remaining: number; turn: number; payload: unknown[];
    bound?: CallBound;
    /** Set only when `remaining` comes from the run's own limit and nothing narrower. */ runLimit?: RunLimit;
    /** `remaining` was given by the caller, not the loop's own default. */ customerAllowance?: boolean },
  beforeSend?: () => Promise<void>,
) {
  const { tenantId, runId, runStepId: stepId, companyId, claimStartedAt, providerAuthority, rerun } = scope;
  if (!providerAuthority || !claimStartedAt) throw new SpendBlocked("unbounded");
  const { provider, model, source, turn } = request;
  if (!Number.isSafeInteger(turn) || turn < 0) throw new SpendBlocked("invalid turn");
  if (source === "trial") throw new SpendBlocked("trial unsupported");
  // Spending policy: the platform key is OFF here too, not only in the production authority.
  if (source !== "byok-default" && source !== "byok-fallback" && source !== "member-key") throw new SpendBlocked("platform-off");
  const context = currentTenantContext();
  if (context?.kind !== "tenant" && !(context?.kind === "system" && context.reason === "worker:pipeline-runs")) {
    throw new SpendBlocked("invalid context");
  }
  if (context.kind === "tenant" && context.tenantId !== tenantId) throw new SpendBlocked("tenant mismatch");
  // Same logical attempt on redelivery cannot spend again. The separate
  // binding also detects changed model, credential route or request.
  // Only a turn that an earlier claim reserved and gave back unsent (a pause in that moment) gets a number of its own.
  const reading = scope.secondRead === true;
  const again = await runWithTenant(tenantId, () => tenantTx(tx => reading ? readingsOnRecord(tx, { tenantId, runId, stepId })
    : sendsAgain(tx, { tenantId, runId, stepId, claim: claimStartedAt }, turn)));
  const callId = reading ? readingId(tenantId, runId, stepId, again) : attemptId(tenantId, runId, stepId, turn, again);
  const inOrder = (tx: Prisma.TransactionClient, s: Parameters<typeof settledPrefix>[1]) => reading ? mayRead(tx, s) : settledPrefix(tx, s, turn, claimStartedAt);
  const payload = JSON.parse(JSON.stringify(request.payload)) as unknown[];
  if (request.bound !== undefined && !validBound(request.bound)) throw new SpendBlocked("invalid bound");
  const bound = request.bound === undefined ? undefined : Object.freeze({ ...request.bound });
  // The size bound behind the worst-case price is part of the request identity.
  const binding = digest([callId, companyId, claimStartedAt.getTime(), provider, model, source, payload,
    ...(bound ? [[bound.inputBytes, bound.messageCount, bound.maxOutputTokens, ...(bound.imageTokens === undefined ? [] : [bound.imageTokens])]] : [])]);
  const attempt = Object.freeze({ tenantId, runId, stepId, companyId, provider, model, source, binding, callId,
    ...(bound ? { bound } : {}), ...(rerun ? { rerun } : {}) });
  let permit: Permit | undefined;
  let tooSmall: string | undefined;
  let limit: SpendLimit | undefined;
  const store = spendStore({
    target: () => runId,
    async admit(tx, call, period) {
      tooSmall = limit = undefined; // a transaction may run again
      const a = await providerAuthority.approved(tx, attempt, period);
      // The route and the approved key source must name the same payer: member key or company key, never swapped.
      const expected = source === "member-key" ? "member" : "tenant";
      if (!a || a.approved !== true || a.callId !== callId || a.binding !== binding || a.tenantId !== tenantId ||
          !Number.isSafeInteger(a.expiresAt) || a.expiresAt <= Date.now() || !a.maximum ||
          a.keySource !== expected || a.payer !== a.keySource) return null;
      permit = Object.freeze({ ...attempt, maximum: a.maximum, expiresAt: a.expiresAt });
      if (!a || a.runId !== runId || a.stepId !== stepId || a.companyId !== companyId ||
          a.claimAt.getTime() !== claimStartedAt.getTime() || a.model !== model) return null;
      // remaining = +Infinity: the customer set no task budget (no platform-imposed allowance on their own key).
      if (Number.isNaN(request.remaining) || request.remaining < 0) return null;
      if (request.remaining !== Infinity) {
        const left = BigInt(Math.floor(request.remaining * 1e6));
        if (a.maximum > left) {
          tooSmall = request.runLimit && limitTooSmall(request.runLimit, a.maximum, left);
          limit = request.runLimit ? "run" : request.customerAllowance ? "step" : undefined;
          return null;
        }
      }
      // Recheck under the spend fence, including between checkpoint read
      // and dispatch. A timeout cannot be bypassed by advancing the turn.
      if (!await inOrder(tx, { ...a, tenantId })) return null;
      return rerun ? { ...a, rerun } : a;
    },
    reconcile: async () => false,
  });
  if (process.env.RUN_LOOP_BUDGET === "true") {
    // Do not burn a durable loop receipt on an out-of-order delivery.
    // Admission still rechecks under the spend fence after this preflight.
    const ready = await runWithTenant(tenantId, () => tenantTx(async tx => {
      const step = await tx.runStep.findFirst({
        where: { id: stepId, runId, status: "RUNNING", startedAt: claimStartedAt,
          run: { pipeline: { companyId, company: { tenantId } } } },
        select: { agentId: true, run: { select: { pipelineId: true, status: true, completedAt: true } } },
      });
      return !!step?.agentId && mayWork(rerun, step.run) && inOrder(tx, { tenantId, runId, stepId, companyId,
        agentId: step.agentId, projectId: step.run.pipelineId });
    }));
    if (!ready) throw await refusal(scope, new SpendBlocked("unverified turn"));
    const { runLoopStore } = await import("./run-loop-store");
    const { claimLoopEvent } = await import("../modules/pipeline/loop-budget");
    const loop = runLoopStore({ tenantId, runId, companyId, runStepId: stepId, claimStartedAt, ...(rerun ? { rerun } : {}) });
    const neverHeld = () => runWithTenant(tenantId, () => tenantTx(async tx =>
      !await tx.spendHold.findFirst({ where: { tenantId, runId, stepId, callId }, select: { callId: true } })));
    const claim = async (kind: "agent_message" | "turn", eventId: string) => {
      const result = await runWithTenant(tenantId, () => claimLoopEvent(loop, {
        tenantId, runId, kind, eventId, binding,
      }));
      // The receipt of a claim that was paused before it reserved: nothing was sent for this turn and it counted already. The
      // reservation below still takes one call for this turn and no second.
      if (result.action !== "allow" && result.reason === "conflict" && await neverHeld()) return;
      if (result.action !== "allow") {
        const blocked = new SpendBlocked(loopRefusal(result.reason));
        throw result.reason === "forbidden" ? await refusal(scope, blocked) : blocked;
      }
    };
    // A directed delegation is delivered to its worker on the first turn.
    // Resumed turns continue that same message. User chat is never counted.
    if (scope.hierarchical === "worker" && turn === 0 && again === 0) {
      await claim("agent_message", digest(["delegation.v1", tenantId, runId, stepId]));
    }
    await claim("turn", callId);
  }
  const decision = await runWithTenant(tenantId, () => reserve(store, attempt));
  if (decision.decision !== "allow") {
    const blocked = new SpendBlocked(tooSmall ?? decision.reason, limit ?? spendStopScope(decision.reason) ?? undefined);
    // "forbidden" is all the ledger says about a run that is not at work. A limit has a reason of its own.
    throw tooSmall === undefined && decision.reason === "forbidden" ? await refusal(scope, blocked) : blocked;
  }
  // A lost response, Stop or exception is NOT proof of no charge. Never
  // replay this attempt or use token-price estimates as final evidence.
  let result: ChatCompletionResult;
  try {
  await beforeSend?.();
  const live = await runWithTenant(tenantId, () => tenantTx(async tx => {
    const gate = await tx.spendFence.findUnique({ where: { tenantId } });
    return gate && !gate.halted && await tx.spendHold.findFirst({
      where: { tenantId, callId, binding, state: "open" }, select: { callId: true },
    }) && mayWork(rerun, (await tx.runStep.findFirst({
      where: { id: stepId, runId, startedAt: claimStartedAt, status: "RUNNING",
        run: { pipeline: { companyId, company: { tenantId, status: "ACTIVE" } } } },
      select: { run: { select: { status: true, completedAt: true } } },
    }))?.run);
  }));
  if (!live) throw new SpendBlocked("stopped");
  const authorized = permit as Permit | undefined;
  if (!authorized || authorized.expiresAt <= Date.now() || decision.maxMicroUsd !== String(authorized.maximum)) {
    throw new SpendBlocked("expired permit");
  }
  result = await providerAuthority.sendBounded(authorized, payload);
  } catch (err) {
    // Only a proven no-charge (nothing reached the provider) closes the hold here.
    // Any other failure keeps it open at its maximum until a terminal receipt.
    if (await providerAuthority.noCharge?.(attempt).catch(() => false)) {
      const closed = await reconcileProviderCall(attempt, providerAuthority).then(r => r.state === "cancelled" || r.state === "duplicate", () => false);
      // Nothing left and nothing is held: now a refusal can turn out to be a pause.
      if (closed && err instanceof SpendBlocked) throw await refusal(scope, err);
    }
    throw err;
  }
  // A provider may answer an alias with its dated snapshot; that is the same billed model (MAL-01 gap 9).
  const mismatch = result.provider !== provider ? "provider mismatch"
    : !samePricedModel(model, result.model) || (result.reportedModel !== undefined && !samePricedModel(model, result.reportedModel))
      ? "model mismatch" : null;
  if (mismatch) {
    // Answered by something other than the approved model: its real cost may exceed the hold.
    // Mark the hold so the worst-case settlement sweep never closes it; it stays open for review.
    // Retried: a lost marker would let the worst-case sweep close a hold whose real cost may exceed it.
    for (let attempt = 0; attempt < 3; attempt++) {
      const ok = await runWithTenant(tenantId, () => tenantTx(tx => tx.activityLog.create({ data: {
        tenantId, actor: "system", resource: "run", resourceId: runId, action: HOLD_IDENTITY_MISMATCH,
        details: { callId, runStepId: stepId, reason: mismatch },
      } }))).then(() => true, () => false);
      if (ok) break;
    }
    throw new SpendBlocked(mismatch);
  }
  const { state, proof } = await reconcileProviderCall(attempt, providerAuthority);
  if (proof.kind !== "final" || (state !== "settled" && state !== "duplicate" && state !== "overrun")) throw new SpendBlocked(state);
  return { result, actual: proof.actual, overrun: state === "overrun" };
}
