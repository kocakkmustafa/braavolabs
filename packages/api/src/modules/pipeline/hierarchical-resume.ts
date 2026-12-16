/**
 * BRA-P0-04j — hiyerarşik koşuda retry: aynı koşunun önceki denemesinde COMPLETED olan
 * delegasyonları atla ve maliyeti onlardan tohumla.
 *
 * Yönetici bir LLM döngüsüdür; retry'da baştan koşar ve delegasyonları yeniden ister.
 * Kimlik anahtarı = (workerAgentId, task metni) — tam eşleşme; her önceki COMPLETED satır
 * EN ÇOK BİR kez tüketilir (stepIndex sırasıyla; aynı anahtar iki kez istenirse iki satır
 * gerekir). Satır yalnız AYNI koşudan (runId + kiracı kapsamı) okunur. Şema/migration yok:
 * mevcut `run_steps` satırları (name "delegate:*", stepIndex > 0, input {agentId,task}).
 */
import { prisma } from "../../lib/db";

export interface PriorDelegation {
  id: string;
  stepIndex: number;
  agentId: string | null;
  task: string | null;
  output: unknown;
  costUsd: number;
}

/**
 * BRA-111 P2: a delegation interrupted at a turn boundary (approval wait, pause, cancel, handoff)
 * left its row PENDING with the loop's checkpoint (`transcript`) and the cost it already paid.
 * A resumed run continues THAT row from the checkpoint instead of re-running the task from the
 * start (which would repeat the side effects of tools that already ran).
 */
export interface InterruptedDelegation {
  id: string;
  stepIndex: number;
  agentId: string | null;
  task: string | null;
  /** Paid by the loop before it was interrupted; already inside the resume floor (`delegationCost`). */
  costUsd: number;
  /** Null on legacy rows whose earlier turns were not measured. */
  promptTokens: number | null;
  completionTokens: number | null;
  /** Validated checkpoint messages; an unreadable checkpoint never gets here (the row is just not resumed). */
  messages: Array<{ role: string; content: unknown }>;
  /** The checkpoint was cut to fit its size cap: the oldest turns are gone and the model must be told. */
  truncated: boolean;
}

export interface DelegationResumePlan {
  /** Anahtar → kuyruk (stepIndex artan). Tüketildikçe kısalır. */
  reusable: Map<string, PriorDelegation[]>;
  /** BRA-111 P2: key → interrupted (PENDING + readable checkpoint) delegations, stepIndex ascending; each is consumed at most once. */
  interrupted: Map<string, InterruptedDelegation[]>;
  /** Önceki denemelerde tamamlanan TÜM delegasyonların maliyet toplamı. */
  seededCost: number;
  /**
   * Önceki delegasyon satırlarının HER durumdaki (COMPLETED/FAILED/INTERRUPTED) maliyet toplamı.
   * İlk deneme terminal yazıma varmadan biterse (çökme/dış iptal/CAS kaybı) `run.costUsd` 0 kalır;
   * bu toplam o harcamayı tabana taşır (BRA-P0-04j-b). Atlama/tohum mantığını ETKİLEMEZ.
   */
  delegationCost: number;
  /**
   * Koşunun kayıtlı `run.costUsd` değeri (önceki denemelerin yönetici + FAILED/INTERRUPTED worker
   * harcaması dahil; COMPLETED delegasyon toplamından büyük olabilir). Retry maliyet sayacının TABANI:
   * `max(priorRunCost, delegationCost)` (bkz. `startingCost`). İlk koşuda 0.
   */
  priorRunCost: number;
  /** Önceki delegasyon satırlarının (her durum) en büyük stepIndex'i; yeni satırlar bunun ardından. */
  maxStepIndex: number;
  completedCount: number;
}

export const delegationKey = (agentId: string, task: string): string => `${agentId}\u0000${task}`;

export function planDelegationResume(
  rows: Array<{
    id: string;
    stepIndex: number;
    status: string;
    agentId: string | null;
    input: unknown;
    output: unknown;
    costUsd: unknown;
    promptTokens?: number | null;
    completionTokens?: number | null;
    transcript?: unknown;
  }>,
): DelegationResumePlan {
  const reusable = new Map<string, PriorDelegation[]>();
  const interrupted = new Map<string, InterruptedDelegation[]>();
  let seededCost = 0;
  let delegationCost = 0;
  let maxStepIndex = 0;
  let completedCount = 0;
  const sorted = [...rows].sort((a, b) => a.stepIndex - b.stepIndex || a.id.localeCompare(b.id));
  for (const r of sorted) {
    if (r.stepIndex > maxStepIndex) maxStepIndex = r.stepIndex;
    const rowCost = Number(r.costUsd ?? 0);
    delegationCost += Number.isFinite(rowCost) && rowCost > 0 ? rowCost : 0;
    if (r.status === "PENDING") {
      const inp = (r.input ?? {}) as { agentId?: unknown; task?: unknown };
      const messages = readCheckpointMessages(r.transcript);
      if (messages && typeof inp.agentId === "string" && typeof inp.task === "string") {
        const key = delegationKey(inp.agentId, inp.task);
        const q = interrupted.get(key) ?? [];
        q.push({
          id: r.id,
          stepIndex: r.stepIndex,
          agentId: r.agentId,
          task: inp.task,
          costUsd: Number.isFinite(rowCost) && rowCost > 0 ? rowCost : 0,
          promptTokens: r.promptTokens ?? null,
          completionTokens: r.completionTokens ?? null,
          messages,
          truncated: (r.transcript as { truncated?: unknown }).truncated === true,
        });
        interrupted.set(key, q);
      }
      continue;
    }
    if (r.status !== "COMPLETED") continue;
    const inp = (r.input ?? {}) as { agentId?: unknown; task?: unknown };
    const cost = Number(r.costUsd ?? 0) || 0;
    seededCost += cost;
    completedCount++;
    if (typeof inp.agentId !== "string" || typeof inp.task !== "string") continue; // eşleşemez ama maliyeti sayılır
    const key = delegationKey(inp.agentId, inp.task);
    const q = reusable.get(key) ?? [];
    q.push({ id: r.id, stepIndex: r.stepIndex, agentId: r.agentId, task: inp.task, output: r.output, costUsd: cost });
    reusable.set(key, q);
  }
  return { reusable, interrupted, seededCost, delegationCost, priorRunCost: 0, maxStepIndex, completedCount };
}

/**
 * The messages of a persisted checkpoint (`run_steps.transcript`, claude.ts TranscriptCheckpoint), or null when it
 * is missing / not shaped like one. A null checkpoint means "do not resume this row": the delegation then starts
 * fresh in a new row (the documented fallback, with the repeat-side-effects limit of a restart).
 */
export function readCheckpointMessages(transcript: unknown): InterruptedDelegation["messages"] | null {
  if (!transcript || typeof transcript !== "object") return null;
  const messages = (transcript as { messages?: unknown }).messages;
  if (!Array.isArray(messages) || messages.length === 0) return null;
  for (const m of messages) {
    if (!m || typeof m !== "object" || typeof (m as { role?: unknown }).role !== "string") return null;
    if (!("content" in (m as object))) return null;
  }
  // The loop was interrupted before it asked for another turn: the transcript must not end on an assistant
  // message with unanswered tool calls, which providers reject; a checkpoint is written at a turn START, so
  // it ends with tool results (user/tool role) or the first user message.
  const last = messages[messages.length - 1] as { role: string };
  if (last.role === "assistant") return null;
  return messages as InterruptedDelegation["messages"];
}

/**
 * Retry'da kümülatif maliyet sayacının başlangıcı. Asla `run.costUsd`'nin ve TÜM delegasyon
 * satırları toplamının (FAILED dahil) altına düşmez: ilk deneme terminal yazıma varmadan biterse
 * `run.costUsd` 0 kalır; yalnız COMPLETED'ı saymak FAILED worker harcamasını atlayıp job
 * bütçesini aşılabilir kılar. Sonlu olmayan/negatif değerler 0 sayılır.
 */
export function startingCost(plan: Pick<DelegationResumePlan, "delegationCost" | "priorRunCost">): number {
  const ok = (n: number) => (Number.isFinite(n) && n > 0 ? n : 0);
  return Math.max(ok(plan.priorRunCost), ok(plan.delegationCost));
}

/** Anahtara uyan ilk (en düşük stepIndex) kullanılmamış satırı tüketip döndürür; yoksa null. */
export function takeReusable(plan: DelegationResumePlan, agentId: string, task: string): PriorDelegation | null {
  const q = plan.reusable.get(delegationKey(agentId, task));
  if (!q || q.length === 0) return null;
  return q.shift() ?? null;
}

/** BRA-111 P2: first (lowest stepIndex) unconsumed interrupted delegation for this key, consumed; null when none. */
export function takeInterrupted(plan: DelegationResumePlan, agentId: string, task: string): InterruptedDelegation | null {
  const q = plan.interrupted.get(delegationKey(agentId, task));
  if (!q || q.length === 0) return null;
  return q.shift() ?? null;
}

/** Aynı koşu + kiracı kapsamlı önceki delegasyon satırlarını yükler (başka koşu/kiracı asla). */
export async function loadDelegationResumePlan(runId: string, tenantId: string): Promise<DelegationResumePlan> {
  const [rows, run] = await Promise.all([
    prisma.runStep.findMany({
      where: {
        runId,
        stepIndex: { gt: 0 },
        name: { startsWith: "delegate:" },
        run: { pipeline: { company: { tenantId } } },
      },
      select: { id: true, stepIndex: true, status: true, agentId: true, input: true, output: true, costUsd: true, promptTokens: true, completionTokens: true, transcript: true },
      orderBy: { stepIndex: "asc" },
    }),
    // Kiracı kapsamlı (rule #10): yalnız bu kiracının koşusunun kayıtlı maliyeti.
    prisma.run.findFirst({
      where: { id: runId, pipeline: { company: { tenantId } } },
      select: { costUsd: true },
    }),
  ]);
  const plan = planDelegationResume(rows as never);
  plan.priorRunCost = Number((run as { costUsd?: unknown } | null)?.costUsd ?? 0) || 0;
  return plan;
}
