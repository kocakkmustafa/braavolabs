/**
 * BRA-P0-03d — adım-düzeyi onay kapısı (ADR-0003 "03d notu").
 *
 * Pipeline/plan-kartı adımının `config.needsApproval === true` ya da
 * `config.risk === "high"` ayarı YÜRÜTÜCÜDE zorlanır: adım çalışmadan önce bir
 * onay satırı oluşturulur, koşu WAITING_APPROVAL'a geçer ve adım onay olmadan
 * çalışmaz — araç meta'sından ve ajan autonomy'sinden (AUTONOMOUS dahil)
 * BAĞIMSIZ. Onay, exact-action kalıbıyla (kiracı + koşu + eylem hash'i + nonce
 * + süre) bağlı TEK KULLANIMLIK haktır; tüketilince aynı adım yeniden
 * çalıştırılırsa (retry / resume sonrası yeniden deneme) yeni onay ister.
 *
 * STEP_APPROVAL_GATE (varsayılan KAPALI, yalnız literal "true", çağrı anında
 * okunur — JOB_STATE_DUAL_WRITE / EXACT_ACTION_APPROVAL ile aynı kalıp). Kapalıyken
 * `requireStepApproval` hiçbir şey okumaz/yazmaz: davranış birebir eskisi.
 * Bu modülün import'ta yan etkisi yoktur. Migration gerektirmez: Approval
 * tablosunun mevcut (type=SPEND, metadata.gate="step") alanları kullanılır.
 *
 * Tek çekirdek nokta: `executeStep` (sıralı + paralel runner, /resume ve /continue
 * ile yeniden kuyruğa alma, retry, /steps/:id/rerun hepsi buradan geçer).
 */
import { nonExecutableRun } from "../run/anchor-run";
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { notifyTenantUsers } from "../../services/push";
import { currentRunOwner } from "../run/owner-context";
import { openCard } from "../run/open-card";
import { ownedWrite } from "../run/run-owner";
import {
  canonicalize,
  computeActionHash,
  consumeGrant,
  isExactActionApprovalEnabled,
  waitingStamp,
  type ExactAction,
} from "../approval/exact-action";
import { askedAgainMark, closeFallen } from "../approval/decider-right";
import { grantClock, grantClockIn } from "../approval/grant-clock";
import { approvalsWait } from "../approval/wait-switch";
import { readApprovalPauseMarker, readCheckpointMessages } from "./approval-resume";
import { agentDigest, type ReviewedAgent, type Signed } from "./ordered-review";
import type { Received } from "./ordered-review-content";
import { isOrderedReviewGateEnabled, passOrderedReview, reviewedPlanUnchanged } from "./ordered-review-gate";

/** Yalnız literal "true" kapıyı açar. */
export function isStepApprovalGateEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STEP_APPROVAL_GATE === "true";
}

/** Açıkça "hayır" sayılan değerler; bunun dışındaki her şey (belirsiz tip dahil) fail-closed gated. */
function isExplicitlyOff(v: unknown): boolean {
  if (v === undefined || v === null || v === false || v === 0) return true;
  if (typeof v === "string") {
    const t = v.trim().toLowerCase();
    return t === "" || t === "false";
  }
  return false;
}

/**
 * Adım yüksek riskli mi? FAIL-CLOSED: pipeline şeması `config`i `unknown` kabul eder, bu yüzden
 * `needsApproval` için true/1/"true"/"TRUE"/"1"/"yes" gibi truthy-benzeri ya da yorumlanamayan
 * her değer gated sayılır (yalnız undefined/null/false/0/""/"false" gated değildir). `risk`
 * büyük/küçük harf ve boşluk duyarsız "high" ya da string olmayan belirsiz değerse gated.
 * config nesne değilse (null/undefined hariç) gated.
 */
export function stepRequiresApproval(config: unknown): boolean {
  if (config === undefined || config === null) return false;
  if (typeof config !== "object" || Array.isArray(config)) return true;
  const c = config as Record<string, unknown>;
  if ("orderedApprovers" in c) return true;
  if (!isExplicitlyOff(c.needsApproval)) return true;
  const r = c.risk;
  if (r === undefined || r === null) return false;
  if (typeof r !== "string") return true;
  return r.trim().toLowerCase() === "high";
}

export interface StepGateInput {
  tenantId: string;
  runId: string;
  stepIndex: number;
  stepName: string;
  agentRole: string;
  config?: Record<string, unknown> | null;
  /** The agent row the step runs with. Ordered signatures cover its definition (EKP-08 d), and so does the yes to a card that waits (APPROVALS_WAIT). */
  agent?: ReviewedAgent | null;
  /** EKP-08 w: what the executor will build the prompt from, and the company settings it holds. The signatures cover both. */
  received?: Received;
  companyConfig?: unknown;
  /** Who asks: a crash-recovered delivery, a single step run again by hand, or an ordinary job. */
  delivery?: { recoveryGeneration?: number; rerunOf?: string };
}

export type StepGateResult =
  /** `signed`: the models and connector tools of a signed step, nothing else may be used. `resumeOnly`: it may only go on from its parked row. */
  | { proceed: true; gated: boolean; signed?: Signed; resumeOnly?: boolean }
  /** Onay bekleniyor (satır var/yeni, koşu WAITING_APPROVAL): adım ÇALIŞMAZ. */
  | { proceed: false; reason: "awaiting_approval"; approvalId: string }
  /** EKP-08 d: the run is paused or finished and nothing waits for a decision: the step does not run, the run keeps its state. */
  | { proceed: false; reason: "run_not_running"; message: string }
  /** EKP-08 w: another worker has the signed step: this one writes nothing. */
  | { proceed: false; reason: "step_running"; message: string }
  /** EKP-08 w: the worker that had the signed step finished it while this one waited. */
  | { proceed: false; reason: "step_completed"; stepId: string; output: unknown; costUsd: number }
  /** Kapı güvenle kurulamadı (koşu artık aktif değil / eylem bağlanamadı): adım ÇALIŞMAZ. */
  | { proceed: false; reason: "gate_unavailable"; message: string };

/** Adımın normalize (sıralı anahtar) config özeti: sha256, sır içermez. Düzenleme (TOCTOU) onayı geçersiz kılar. */
function configDigest(config: unknown): string {
  return createHash("sha256").update(canonicalize(config === undefined ? null : config)).digest("hex");
}

export function buildStepAction(i: StepGateInput): ExactAction {
  const c = (i.config ?? {}) as Record<string, unknown>;
  // Owner-only paired review and generic grants cannot represent a named chain.
  if (typeof c === "object" && "orderedApprovers" in c) throw new Error("Ordered review required");
  return {
    tenantId: i.tenantId,
    runId: i.runId,
    type: "STEP",
    toolName: `step:${i.stepIndex}:${i.stepName}`,
    // previousOutput bilerek hash'e girmez: yeniden denemede değişir ve onayı geçersiz kılardı.
    // agentRole + config özeti girer: onaydan sonra adım düzenlenirse onay geçmez.
    input: {
      gate: "step",
      stepIndex: i.stepIndex,
      name: i.stepName,
      agentRole: i.agentRole,
      tool: typeof c.tool === "string" ? c.tool : null,
      risk: typeof c.risk === "string" ? c.risk : null,
      configDigest: configDigest(i.config ?? null),
      // APPROVALS_WAIT: a yes may be given and used much later, so it is for the agent as it was then: its text, tools and model too.
      ...(approvalsWait() ? { agent: agentDigest(i.agent) } : {}),
    },
    amountUsd: null,
  };
}

/** What the card of a step says; also written anew when a waiting card is opened and its step changed (approval/step-card.ts). */
export function stepCard(input: Pick<StepGateInput, "stepIndex" | "stepName" | "agentRole" | "config">) {
  const c = (input.config ?? {}) as Record<string, unknown>;
  return {
    description: `Step needs your approval: ${input.stepName}`,
    metadata: {
      gate: "step",
      stepIndex: input.stepIndex,
      stepName: input.stepName,
      agentRole: input.agentRole,
      tool: typeof c.tool === "string" ? c.tool : null,
      risk: typeof c.risk === "string" ? c.risk : null,
      needsApproval: !isExplicitlyOff(c.needsApproval),
    } satisfies Prisma.InputJsonObject,
  };
}

/**
 * Adım çalışmadan ÖNCE çağrılır. Kapı kapalıysa ya da adım yüksek riskli değilse
 * `{proceed:true, gated:false}`. Aksi halde geçerli bir onay hakkı atomik tüketilirse
 * `{proceed:true, gated:true}`; tüketilemezse onay satırı oluşturulur/yeniden
 * kullanılır, koşu WAITING_APPROVAL'a geçirilir ve `proceed:false` döner.
 */
export async function requireStepApproval(input: StepGateInput): Promise<StepGateResult> {
  if (input.config && typeof input.config === "object" && "orderedApprovers" in input.config) {
    // EKP-08 c: only the named reviewers' own signatures can pass this step (ORDERED_REVIEW_GATE, default OFF).
    if (isOrderedReviewGateEnabled() && !input.runId.startsWith("pr16_")) return passOrderedReview(input);
    return { proceed: false, reason: "gate_unavailable", message: "Ordered review cannot authorize execution" };
  }
  if (nonExecutableRun(input.runId)) {
    return { proceed: false, reason: "gate_unavailable", message: "Paired review cannot execute a step" };
  }
  if (isOrderedReviewGateEnabled() && !(await reviewedPlanUnchanged(input))) {
    return { proceed: false, reason: "gate_unavailable", message: "The plan changed after an ordered review was issued; start a new run" };
  }
  if (!isStepApprovalGateEnabled() || !stepRequiresApproval(input.config)) {
    return { proceed: true, gated: false };
  }

  let action: ExactAction;
  let actionHash: string;
  try {
    action = buildStepAction(input);
    actionHash = computeActionHash(action);
  } catch (err) {
    logger.error({ runId: input.runId, err }, "Step gate: action cannot be bound — blocking");
    return { proceed: false, reason: "gate_unavailable", message: `Step "${input.stepName}" cannot be bound to an approval` };
  }

  // The 30-minute use window belongs to the exact-action flag: with it off (step gate only) the approval is valid 24 h as on main.
  const useWindow = isExactActionApprovalEnabled();
  const grant = await ownedWrite(input.runId, (db) => consumeGrant(db, { tenantId: input.tenantId, runId: input.runId, actionHash }, !useWindow && !approvalsWait() ? new Date() : currentRunOwner(input.runId) ? () => grantClockIn(db) : grantClock, { useWindow }));
  if (grant.ok) {
    await prisma.activityLog.create({
      data: {
        tenantId: input.tenantId,
        actor: "system",
        action: "approval.consumed",
        resource: "approval",
        resourceId: grant.approvalId,
        details: { gate: "step", runId: input.runId, step: input.stepName, stepIndex: input.stepIndex } as never,
      },
    });
    logger.info({ runId: input.runId, step: input.stepName, approvalId: grant.approvalId }, "Step gate: grant consumed — step may run");
    return { proceed: true, gated: true };
  }

  if (approvalsWait() && !input.delivery?.rerunOf && await parkedAfterYes(input, actionHash)) return { proceed: true, gated: true, resumeOnly: true };

  const { description, metadata } = stepCard(input);
  // One transaction with the run's wait (openCard). An open card for the same action is used again: putting the step back in the queue
  // makes no second one.
  const card = await openCard(input.runId, input.tenantId, async (tx) => {
    await closeFallen(tx, input, grant.lapsed ?? []);
    const open = await tx.approval.findFirst({
      where: { runId: input.runId, tenantId: input.tenantId, actionHash, status: "PENDING" }, select: { id: true },
    });
    if (open) return { id: open.id, existing: true };
    const { id } = await tx.approval.create({
      data: {
        runId: input.runId,
        type: "SPEND",
        amountUsd: null as never,
        description,
        metadata: { ...metadata, ...askedAgainMark(grant.lapsed) },
        status: "PENDING",
        ...waitingStamp(action),
        tenantId: input.tenantId,
      },
    });
    return { id, existing: false };
  });
  if (!card) return { proceed: false, reason: "gate_unavailable", message: "Run is no longer active; step approval was not requested" };
  const { id: approvalId, existing } = card;

  // GUV-03: the worker that made the card may have stopped before it told anybody.
  const told = existing && (!currentRunOwner(input.runId) || await prisma.activityLog.count({
    where: { tenantId: input.tenantId, action: "approval.requested", details: { path: ["approvalId"], equals: approvalId } },
  }) > 0);
  if (!told) {
    await prisma.activityLog.create({
      data: {
        tenantId: input.tenantId,
        actor: "system",
        action: "approval.requested",
        resource: "run_step",
        details: { gate: "step", approvalId, runId: input.runId, step: input.stepName, stepIndex: input.stepIndex } as never,
      },
    });
    notifyTenantUsers(input.tenantId, "approval", {
      title: "Approval needed",
      body: `Step "${input.stepName}" is waiting for your decision`,
      data: { kind: "approval", id: approvalId },
    }).catch(() => {});
  }
  logger.info({ runId: input.runId, step: input.stepName, approvalId }, "Step gate: step requires approval — paused");
  return { proceed: false, reason: "awaiting_approval", approvalId };
}

/**
 * OTO-02: the step had its yes, began, and was parked by a question of its own. It goes on from there with the same yes: asked again
 * for the step, a person who is slow would be asked in turns without end (the answer inside is over before the step is approved).
 * The yes is found by what it was given for: when the step or its agent was changed since, the person is asked about it as it is now.
 * A new try of the run is not that: it asks again, as for a stage.
 */
async function parkedAfterYes({ tenantId, runId, stepIndex }: StepGateInput, actionHash: string): Promise<boolean> {
  const spent = await prisma.approval.findFirst({
    where: { runId, tenantId, actionHash, status: "APPROVED", consumedAt: { not: null }, openEnded: true },
    orderBy: [{ consumedAt: "desc" }, { id: "desc" }], select: { consumedAt: true } });
  if (!spent || await prisma.activityLog.count({ where: { tenantId, resource: "run", resourceId: runId, action: "run.retry", createdAt: { gte: spent.consumedAt! } } }) > 0) return false;
  const last = await prisma.runStep.findFirst({ where: { runId, stepIndex, run: { pipeline: { company: { tenantId } } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { status: true, output: true, transcript: true } });
  return last?.status === "PENDING" && !!readApprovalPauseMarker(last.output) && !!readCheckpointMessages(last.transcript);
}

/** Hiyerarşik/başka yürütücü adım yapılandırmasını zorlayamıyorsa fail-closed için: kapı açık + gated adım var mı. */
export function pipelineHasGatedSteps(steps: unknown): boolean {
  if (!Array.isArray(steps)) return false;
  return steps.some((s) => s && typeof s === "object" && stepRequiresApproval((s as { config?: Record<string, unknown> }).config));
}

export type StepIdentity<T extends { name: string; order?: number }> =
  | { ok: true; step: T & { order: number } }
  | { ok: false; reason: "no_match" };

/**
 * Bir RunStep'in pipeline adımını KESİN kimlikle bulur: runner'ın `allSteps` dizisiyle
 * (eksik `order` → dizi indeksi, `order`a göre kararlı sıralama) AYNI yoldan `stepIndex`
 * konumundaki adım, ve adı RunStep adıyla birebir eşleşmeli. Gevşek ad-veya-sıra
 * eşleşmesi kapıyı başka adımın config'iyle atlatabildiği için rerun bunu kullanır.
 */
export function resolveStepByIdentity<T extends { name: string; order?: number }>(
  steps: unknown,
  stepIndex: number,
  stepName: string,
): StepIdentity<T> {
  if (!Array.isArray(steps)) return { ok: false, reason: "no_match" };
  const all = (steps as T[]).map((s, idx) => ({ ...s, order: s.order ?? idx })).sort((a, b) => a.order - b.order);
  const cand = all[stepIndex];
  if (!cand || cand.name !== stepName) return { ok: false, reason: "no_match" };
  return { ok: true, step: cand };
}
