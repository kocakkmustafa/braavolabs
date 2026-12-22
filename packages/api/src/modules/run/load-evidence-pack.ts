/**
 * Reads the rows of one run's evidence pack and builds it (evidence-pack.ts). Moved out of run/router.ts so that
 * `GET /runs/:id/evidence` and the signed run provenance (templates/playbook-provenance.ts) read the same pack.
 */
import type { JobReceipt, Prisma } from "@prisma/client";
import { buildReceiptSummaries, CODE_SUMMARY_TOOL_NAMES, MAX_SUMMARY_CALLS } from "./code-summary";
import {
  buildEvidencePack, EVIDENCE_PACK_TOOL_NAMES, MAX_PACK_APPROVALS, MAX_PACK_CALLS, MAX_PACK_STEPS, type EvidencePack,
} from "./evidence-pack";
import { toJobReceiptDto } from "./receipt";

const SUMMARY_CALL = { toolName: true, status: true, input: true, output: true } satisfies Prisma.ToolCallSelect;
const PACK_CALL = { id: true, toolName: true, status: true, output: true, createdAt: true } satisfies Prisma.ToolCallSelect;
const PACK_RUN = {
  id: true,
  costUsd: true,
  steps: {
    orderBy: { stepIndex: "asc" },
    take: MAX_PACK_STEPS + 1,
    select: { stepIndex: true, name: true, status: true, costUsd: true, startedAt: true, completedAt: true },
  },
  approvals: {
    orderBy: { createdAt: "asc" },
    take: MAX_PACK_APPROVALS + 1,
    select: { id: true, type: true, status: true, decidedBy: true, decidedAt: true, createdAt: true, amountUsd: true },
  },
} satisfies Prisma.RunSelect;

type Calls<S extends Prisma.ToolCallSelect> = {
  findMany(args: { where: Prisma.ToolCallWhereInput; orderBy: Prisma.ToolCallOrderByWithRelationInput[]; take: number; select: S }):
    PromiseLike<Array<Prisma.ToolCallGetPayload<{ select: S }>>>;
};
/** The reads used here, so that both `prisma` (extended client) and the client of an open transaction fit. */
export interface SummaryDb { toolCall: Calls<typeof SUMMARY_CALL> }
export interface EvidenceDb {
  run: { findFirst(args: { where: Prisma.RunWhereInput; select: typeof PACK_RUN }): PromiseLike<Prisma.RunGetPayload<{ select: typeof PACK_RUN }> | null> };
  jobReceipt: { findFirst(args: { where: Prisma.JobReceiptWhereInput; orderBy: Prisma.JobReceiptOrderByWithRelationInput }): PromiseLike<JobReceipt | null> };
  toolCall: Calls<typeof SUMMARY_CALL> & Calls<typeof PACK_CALL>;
}

/** code-summary ve makbuz ortak okuyucusu: kiracı + koşu kapsamlı, yalnız izinli diff/test araçları. */
export async function loadCodeSummaryCalls(db: SummaryDb, runId: string, tenantId: string) {
  // En YENİ çağrılar okunur (nihai durum sondadır); sınır aşılırsa en eskiler atılır ve diff `complete:false` olur.
  const rows = await db.toolCall.findMany({
    where: {
      runStep: { runId, run: { pipeline: { company: { tenantId } } } },
      OR: CODE_SUMMARY_TOOL_NAMES.map((n) => ({ toolName: { equals: n, mode: "insensitive" as const } })),
    },
    orderBy: [{ runStep: { stepIndex: "desc" } }, { createdAt: "desc" }, { id: "desc" }], // `id`: aynı createdAt'te belirleyici sıra
    take: MAX_SUMMARY_CALLS + 1,
    select: SUMMARY_CALL,
  });
  return { calls: rows.slice(0, MAX_SUMMARY_CALLS).reverse(), truncated: rows.length > MAX_SUMMARY_CALLS };
}

/** null: no such run in this tenant. `pack: null`: the run has no receipt, so it has no pack. */
export async function loadEvidencePack(db: EvidenceDb, runId: string, tenantId: string): Promise<{ pack: EvidencePack | null } | null> {
  const run = await db.run.findFirst({
    where: { id: runId, pipeline: { company: { tenantId } } },
    select: PACK_RUN,
  });
  if (!run) return null;
  const receipt = await db.jobReceipt.findFirst({
    where: { runId: run.id, tenantId },
    orderBy: { createdAt: "desc" },
  });
  if (!receipt) return { pack: null };
  const summaryCalls = await loadCodeSummaryCalls(db, run.id, tenantId);
  // Makbuzdan sonra gelen çağrılar süzülmez: paket "şimdiki durum" görünümüdür; makbuz contentHash'i kendi anındaki kanıtı bağlar.
  const rows = await db.toolCall.findMany({
    where: {
      runStep: { runId: run.id, run: { pipeline: { company: { tenantId } } } },
      OR: EVIDENCE_PACK_TOOL_NAMES.map((n) => ({ toolName: { equals: n, mode: "insensitive" as const } })),
    },
    orderBy: [{ runStep: { stepIndex: "desc" } }, { createdAt: "desc" }, { id: "desc" }],
    take: MAX_PACK_CALLS + 1,
    select: PACK_CALL,
  });
  return {
    pack: buildEvidencePack({
      runId: run.id,
      receipt: toJobReceiptDto(receipt),
      runCostUsd: run.costUsd,
      steps: run.steps.slice(0, MAX_PACK_STEPS),
      approvals: run.approvals.slice(0, MAX_PACK_APPROVALS),
      calls: rows.slice(0, MAX_PACK_CALLS).reverse(),
      summaries: buildReceiptSummaries(run.id, summaryCalls.calls, summaryCalls.truncated),
      truncated: {
        calls: rows.length > MAX_PACK_CALLS,
        steps: run.steps.length > MAX_PACK_STEPS,
        approvals: run.approvals.length > MAX_PACK_APPROVALS,
        summaryCalls: summaryCalls.truncated,
      },
    }),
  };
}
