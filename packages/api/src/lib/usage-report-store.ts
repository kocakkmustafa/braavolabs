// MAL-01 b: server store for usage reports from an executor that holds the
// provider key itself (CLI, desktop). Table usage_reports (schema batch 1,
// migration 20261221000300). Founder spending policy 2026-12-20: metadata only,
// never prompts, content or keys; unknown cost is null, never zero.
//
// Trust: the client reports the route, model and token counts; the cost is
// priced here from the server's price table (route-policy settledMicros), never
// taken from the client. An unpriced model is stored with cost null. Tokens are
// the customer's own claim about the customer's own key: they can only tighten
// the customer's own budget, never loosen ours (the platform route is refused).
//
// Accept-once: the binding is a server-side fingerprint of every reported
// field. An identical redelivery is a duplicate, a different report under the
// same callId is a conflict. The table itself refuses UPDATE and DELETE.
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { LOCAL_PROVIDERS, type AIProviderType } from "../services/ai-client";
import { settledMicros } from "../modules/spend-cap/route-policy";

type Tx = Prisma.TransactionClient;

const id = z.string().min(1).max(200);
/** Upper bound per report: far above any single call, keeps sums far from overflow. */
const MAX_TOKENS = 1_000_000_000;
const tokens = z.number().int().min(0).max(MAX_TOKENS);
const PROVIDERS = ["ANTHROPIC", "OPENAI", "GOOGLE", "MISTRAL", "GROQ", "OPENROUTER", "DEEPSEEK", "KIMI", "QWEN",
  "CEREBRAS", "ZHIPU", "OLLAMA", "LMSTUDIO", "CUSTOM"] as const;

export const ClientUsageReportSchema = z.object({
  version: z.literal("client-usage-report.v1"),
  // Same pattern the table's CHECK enforces.
  callId: z.string().regex(/^[A-Za-z0-9_:.-]{1,200}$/),
  route: z.enum(["tenant-key", "local", "subscription"]),
  provider: z.enum(PROVIDERS),
  // A model id, not free text: no spaces or newlines, so no prompt fragment fits.
  model: z.string().regex(/^[A-Za-z0-9._:/@+-]{1,200}$/),
  /** null = the client could not read usage (recorded as unknown). */
  inputTokens: tokens.nullable(),
  outputTokens: tokens.nullable(),
  reportedAt: z.string().datetime({ offset: true }),
  scope: z.object({ companyId: id, projectId: id.optional(), agentId: id.optional(), runId: id.optional() }).strict(),
}).strict();
export type ClientUsageReport = z.infer<typeof ClientUsageReportSchema>;

export type RecordResult =
  | { status: "recorded" | "duplicate"; costMicros: string | null }
  | { status: "conflict" | "invalid" | "unknown-scope" | "quota" };

/** New rows per tenant in any rolling 24 hours. Rows are retained, so growth is bounded here. */
export const DAILY_REPORT_QUOTA = 10_000;

/** Canonical fingerprint of the whole report (field order fixed here, not by the client). */
export function reportBinding(r: ClientUsageReport): string {
  const canonical = JSON.stringify([r.version, r.callId, r.route, r.provider, r.model, r.inputTokens, r.outputTokens,
    new Date(r.reportedAt).toISOString(), r.scope.companyId, r.scope.projectId ?? null, r.scope.agentId ?? null,
    r.scope.runId ?? null]);
  return `ur1:${createHash("sha256").update(canonical).digest("hex")}`;
}

/** Server price for a tenant-key report; null for unknown usage, an unpriced model, local or subscription. */
export function reportCost(r: ClientUsageReport): bigint | null {
  if (r.route !== "tenant-key" || r.inputTokens === null || r.outputTokens === null) return null;
  return settledMicros(r.model, r.inputTokens, r.outputTokens);
}

/** The route must match the provider: a local endpoint is never metered, a cloud one never local. */
function routeMatchesProvider(r: ClientUsageReport): boolean {
  const local = LOCAL_PROVIDERS.has(r.provider as AIProviderType);
  return r.route === "local" ? local : !local;
}

/** Every scope id must belong to the tenant and to each other (company > project > run; agent in company). */
async function scopeBelongs(tx: Tx, tenantId: string, s: ClientUsageReport["scope"]): Promise<boolean> {
  const company = await tx.company.findFirst({ where: { id: s.companyId, tenantId }, select: { id: true } });
  if (!company) return false;
  if (s.projectId && !await tx.pipeline.findFirst({ where: { id: s.projectId, companyId: s.companyId, company: { tenantId } },
    select: { id: true } })) return false;
  if (s.agentId && !await tx.agent.findFirst({ where: { id: s.agentId, companyId: s.companyId, company: { tenantId } },
    select: { id: true } })) return false;
  if (s.runId) {
    if (!s.projectId) return false;
    if (!await tx.run.findFirst({ where: { id: s.runId, pipelineId: s.projectId, pipeline: { companyId: s.companyId,
      company: { tenantId } } }, select: { id: true } })) return false;
  }
  return true;
}

/**
 * Record one report under the tenant fence (call inside tenantTx). Never
 * updates a stored row: a redelivery is compared by binding.
 */
export async function recordUsageReport(tx: Tx, tenantId: string, raw: unknown): Promise<RecordResult> {
  const parsed = ClientUsageReportSchema.safeParse(raw);
  if (!parsed.success || !tenantId) return { status: "invalid" };
  const report = parsed.data;
  if (!routeMatchesProvider(report)) return { status: "invalid" };
  if ((report.inputTokens === null) !== (report.outputTokens === null)) return { status: "invalid" };
  if (!await scopeBelongs(tx, tenantId, report.scope)) return { status: "unknown-scope" };
  const binding = reportBinding(report);
  const cost = reportCost(report);
  const recent = await tx.usageReport.count({
    where: { tenantId, receivedAt: { gte: new Date(Date.now() - 86_400_000) } },
  });
  if (recent >= DAILY_REPORT_QUOTA) {
    // A redelivery of a stored report is still answered; only new rows are refused.
    const prior = await tx.usageReport.findUnique({
      where: { tenantId_callId: { tenantId, callId: report.callId } }, select: { binding: true, costMicros: true },
    });
    if (!prior) return { status: "quota" };
    if (prior.binding !== binding) return { status: "conflict" };
    return { status: "duplicate", costMicros: prior.costMicros === null ? null : prior.costMicros.toString() };
  }
  // ON CONFLICT DO NOTHING: a duplicate key never aborts the surrounding transaction.
  const inserted = await tx.usageReport.createMany({
    data: [{
      tenantId, callId: report.callId, binding, companyId: report.scope.companyId,
      projectId: report.scope.projectId ?? null, agentId: report.scope.agentId ?? null, runId: report.scope.runId ?? null,
      route: report.route, provider: report.provider, model: report.model,
      inputTokens: report.inputTokens === null ? null : BigInt(report.inputTokens),
      outputTokens: report.outputTokens === null ? null : BigInt(report.outputTokens),
      costMicros: cost, reportedAt: new Date(report.reportedAt),
    }],
    skipDuplicates: true,
  });
  if (inserted.count === 1) return { status: "recorded", costMicros: cost === null ? null : cost.toString() };
  const prior = await tx.usageReport.findUnique({
    where: { tenantId_callId: { tenantId, callId: report.callId } }, select: { binding: true, costMicros: true },
  });
  if (!prior || prior.binding !== binding) return { status: "conflict" };
  return { status: "duplicate", costMicros: prior.costMicros === null ? null : prior.costMicros.toString() };
}

export type ClientUsage = Readonly<{
  /** Known settled cost of tenant-key reports received since the period start, per scope. */
  tenant: bigint; company: bigint; project: bigint; agent: bigint; run: bigint;
  /** Tenant-key reports of unknown cost (never counted as zero): anywhere in the tenant this period, or on this run. */
  unknownCostCalls: number;
}>;

/**
 * Client-reported tenant-key spend for the scopes of one call. Period by
 * received_at (server clock), the same month the spend store measures. The run
 * scope is lifetime, like the other run sums.
 */
export async function clientUsage(tx: Tx, tenantId: string,
    ids: { companyId: string; projectId: string; agentId: string; runId: string }, start: Date): Promise<ClientUsage> {
  const base = { tenantId, route: "tenant-key", costMicros: { not: null } } as const;
  const period = { receivedAt: { gte: start } };
  const sum = async (where: Prisma.UsageReportWhereInput) =>
    (await tx.usageReport.aggregate({ where: { ...base, ...where }, _sum: { costMicros: true } }))._sum.costMicros ?? 0n;
  // Tenant-wide: a tenant budget covers every company. Plus this run's lifetime (a task budget is lifetime).
  const unknownCostCalls = await tx.usageReport.count({
    where: { tenantId, route: "tenant-key", costMicros: null, OR: [period, { companyId: ids.companyId, runId: ids.runId }] },
  });
  return {
    tenant: await sum(period),
    company: await sum({ ...period, companyId: ids.companyId }),
    project: await sum({ ...period, companyId: ids.companyId, projectId: ids.projectId }),
    agent: await sum({ ...period, companyId: ids.companyId, agentId: ids.agentId }),
    run: await sum({ companyId: ids.companyId, runId: ids.runId }),
    unknownCostCalls,
  };
}
