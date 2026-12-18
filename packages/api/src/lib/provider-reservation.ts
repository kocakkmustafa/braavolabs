import type { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import type { ChatCompletionResult } from "../services/ai-client";
import type { ProviderChainSource } from "../services/provider-chain";
import { reserve, resolveHold, type Call } from "../modules/spend-cap/reservation";
import { currentTenantContext, runWithTenant } from "./tenant-context";
import { tenantTx } from "./db";
import { spendStore, type SpendAuthority } from "./spend-store";

export class SpendBlocked extends Error {
  constructor(readonly reason: string) { super("Provider spend blocked: " + reason); }
}

type Attempt = Readonly<Call & {
  runId: string; stepId: string; companyId: string; provider: string; model: string;
  source: ProviderChainSource | undefined;
}>;
export interface ProviderAuthority {
  // No network I/O here. A server-issued quote must cover the complete
  // request, including input, output, tools, reasoning and provider fees.
  forAttempt(attempt: Attempt): Omit<SpendAuthority, "target">;
  finalMicros(attempt: Attempt, result: ChatCompletionResult): Promise<bigint | null>;
}

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
function attemptId(tenant: string, run: string, step: string, turn: number) {
  return digest(["provider.v1", tenant, run, step, turn]);
}

// This proves continuity only within the governed step. It cannot certify
// untracked transport attempts or seal a whole session. The equality check
// bounds hashing by actual persisted rows, never by a transcript alone.
async function settledPrefix(
  tx: Prisma.TransactionClient,
  scope: { tenantId: string; runId: string; stepId: string; agentId: string; companyId: string; projectId: string },
  turns: number,
  resumeAt?: Date,
) {
  const { tenantId, runId, stepId, companyId, projectId, agentId } = scope;
  const rows = await tx.spendHold.findMany({
    where: { tenantId, runId, stepId },
    select: { callId: true, agentId: true, companyId: true, projectId: true, claimAt: true, state: true, actual: true },
  });
  if (rows.length !== turns) return false;
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.state !== "settled" || row.actual === null || row.companyId !== companyId ||
        row.projectId !== projectId || row.agentId !== agentId ||
        (resumeAt && row.claimAt.getTime() >= resumeAt.getTime())) return false;
    ids.add(row.callId);
  }
  for (let i = 0; i < turns; i++) if (!ids.has(attemptId(tenantId, runId, stepId, i))) return false;
  return true;
}

// Only a persisted, settled checkpoint of a previous claim can advance
// the attempt sequence. An old, truncated or modified prompt is not a counter.
export async function resumedTurnBase(scope: {
  tenantId: string; runId: string; runStepId: string; claimStartedAt?: Date;
}) {
  const { tenantId, runId, runStepId: stepId, claimStartedAt } = scope;
  const context = currentTenantContext();
  if (!claimStartedAt || !context || (context.kind === "tenant" ? context.tenantId !== tenantId
    : context.reason !== "worker:pipeline-runs")) throw new SpendBlocked("invalid resume");
  return runWithTenant(tenantId, () => tenantTx(async tx => {
    const step = await tx.runStep.findFirst({
      where: { id: stepId, runId, startedAt: claimStartedAt, status: "RUNNING",
        run: { status: "RUNNING", pipeline: { company: { tenantId } } } },
      select: { transcript: true, agentId: true, run: { select: {
        pipelineId: true, pipeline: { select: { companyId: true } },
      } } },
    });
    const turn = (step?.transcript as { turn?: unknown } | null)?.turn;
    if (!step?.agentId || typeof turn !== "number" || !Number.isSafeInteger(turn) || turn < 1 ||
        !await settledPrefix(tx, { tenantId, runId, stepId, agentId: step.agentId,
          projectId: step.run.pipelineId, companyId: step.run.pipeline.companyId }, turn, claimStartedAt)) {
      throw new SpendBlocked("unverified checkpoint");
    }
    return turn;
  }));
}

export async function reservedProviderCall(
  scope: { tenantId: string; runId: string; runStepId: string; companyId: string;
    claimStartedAt?: Date; providerAuthority?: ProviderAuthority; hierarchical?: "manager" | "worker" },
  request: { provider: string; model: string; source?: ProviderChainSource; remaining: number; turn: number; payload: unknown[] },
  dispatch: () => Promise<ChatCompletionResult>,
) {
  const { tenantId, runId, runStepId: stepId, companyId, claimStartedAt, providerAuthority } = scope;
  if (!providerAuthority || !claimStartedAt) throw new SpendBlocked("unbounded");
  const { provider, model, source, turn } = request;
  if (!Number.isSafeInteger(turn) || turn < 0) throw new SpendBlocked("invalid turn");
  if (source === "trial") throw new SpendBlocked("trial unsupported");
  // Same logical attempt on redelivery cannot spend again. The separate
  // binding also detects changed model, credential route or request.
  const callId = attemptId(tenantId, runId, stepId, turn);
  const binding = digest([callId, companyId, claimStartedAt.getTime(), provider, model, source, request.payload]);
  const attempt = Object.freeze({ tenantId, runId, stepId, companyId, provider, model, source, binding, callId });
  const authority = providerAuthority.forAttempt(attempt);
  const store = spendStore({
    target: () => runId,
    async admit(tx, call, period) {
      const a = await authority.admit(tx, call, period);
      if (!a || a.runId !== runId || a.stepId !== stepId || a.companyId !== companyId ||
          a.claimAt.getTime() !== claimStartedAt.getTime() || a.model !== model) return null;
      if (!Number.isFinite(request.remaining) || request.remaining < 0 ||
          (a.maximum !== null && a.maximum > BigInt(Math.floor(request.remaining * 1e6)))) return null;
      // Recheck under the spend fence, including between checkpoint read
      // and dispatch. A timeout cannot be bypassed by advancing the turn.
      if (!await settledPrefix(tx, { ...a, tenantId }, turn)) return null;
      return a;
    },
    reconcile: (tx, call, row, change) => authority.reconcile(tx, call, row, change),
  });
  const context = currentTenantContext();
  if (context?.kind !== "tenant" && !(context?.kind === "system" && context.reason === "worker:pipeline-runs")) {
    throw new SpendBlocked("invalid context");
  }
  if (context.kind === "tenant" && context.tenantId !== tenantId) throw new SpendBlocked("tenant mismatch");
  if (process.env.RUN_LOOP_BUDGET === "true") {
    // Do not burn a durable loop receipt on an out-of-order delivery.
    // Admission still rechecks under the spend fence after this preflight.
    const ready = await runWithTenant(tenantId, () => tenantTx(async tx => {
      const step = await tx.runStep.findFirst({
        where: { id: stepId, runId, status: "RUNNING", startedAt: claimStartedAt,
          run: { status: "RUNNING", pipeline: { companyId, company: { tenantId } } } },
        select: { agentId: true, run: { select: { pipelineId: true } } },
      });
      return !!step?.agentId && settledPrefix(tx, { tenantId, runId, stepId, companyId,
        agentId: step.agentId, projectId: step.run.pipelineId }, turn);
    }));
    if (!ready) throw new SpendBlocked("unverified turn");
    const { runLoopStore } = await import("./run-loop-store");
    const { claimLoopEvent } = await import("../modules/pipeline/loop-budget");
    const loop = runLoopStore({ tenantId, runId, companyId, runStepId: stepId, claimStartedAt });
    const claim = async (kind: "agent_message" | "turn", eventId: string) => {
      const result = await runWithTenant(tenantId, () => claimLoopEvent(loop, {
        tenantId, runId, kind, eventId, binding,
      }));
      if (result.action !== "allow") throw new SpendBlocked("loop " + result.reason);
    };
    // A directed delegation is delivered to its worker on the first turn.
    // Resumed turns continue that same message. User chat is never counted.
    if (scope.hierarchical === "worker" && turn === 0) {
      await claim("agent_message", digest(["delegation.v1", tenantId, runId, stepId]));
    }
    await claim("turn", callId);
  }
  const decision = await runWithTenant(tenantId, () => reserve(store, attempt));
  if (decision.decision !== "allow") throw new SpendBlocked(decision.reason);
  // A lost response, Stop or exception is NOT proof of no charge. Never
  // replay this attempt or use token-price estimates as final evidence.
  const live = await runWithTenant(tenantId, () => tenantTx(async tx => {
    const gate = await tx.spendFence.findUnique({ where: { tenantId } });
    return gate && !gate.halted && await tx.spendHold.findFirst({
      where: { tenantId, callId, binding, state: "open" }, select: { callId: true },
    }) && await tx.runStep.findFirst({
      where: { id: stepId, runId, startedAt: claimStartedAt, status: "RUNNING",
        run: { status: "RUNNING", pipeline: { companyId, company: { tenantId, status: "ACTIVE" } } } },
      select: { id: true },
    });
  }));
  if (!live) throw new SpendBlocked("stopped");
  const result = await dispatch();
  if (result.provider !== provider) throw new SpendBlocked("provider mismatch");
  if (result.model !== model || (result.reportedModel !== undefined && result.reportedModel !== model)) {
    throw new SpendBlocked("model mismatch");
  }
  const actual = await providerAuthority.finalMicros(attempt, result);
  if (actual === null) throw new SpendBlocked("pending receipt");
  const state = await runWithTenant(tenantId, () => resolveHold(store, attempt, { kind: "final", actual }));
  if (state !== "settled" && state !== "overrun") throw new SpendBlocked(state);
  return { result, actual, overrun: state === "overrun" };
}
