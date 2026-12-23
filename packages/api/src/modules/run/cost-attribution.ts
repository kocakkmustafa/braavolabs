import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { currentTenantContext, runWithTenant } from "../../lib/tenant-context";
import { reportedModel } from "../../lib/modelPricing";
import { LOCAL_PROVIDERS, type AIClientConfig, type ChatCompletionResult } from "../../services/ai-client";

const evidence = { actor: "system", resource: "run", action: "run.model.observed" };
const source = z.object({
  model: z.string().refine(s => s === "unknown" || reportedModel(s) === s),
  keySource: z.enum(["byok-default", "byok-fallback", "member", "unknown"]),
  payer: z.enum(["tenant", "member", "unknown"]),
}).strict().refine(s => s.keySource !== "unknown" || (s.payer === "unknown" && s.model !== "unknown"))
  .refine(s => (s.keySource === "member") === (s.payer === "member"));

type Claim = { tenantId: string; runId: string; runStepId: string; claimStartedAt?: Date };

// Observations are optional, never settlement evidence. Failure after a paid
// response must not cause a retry. Never resolve or serialize a credential.
export async function observeTurn(claim: Claim, config: AIClientConfig, result: ChatCompletionResult, link?: string) {
  try {
    const { tenantId, runId, runStepId, claimStartedAt } = claim;
    const context = currentTenantContext();
    if (process.env.RUN_COST_ATTRIBUTION !== "true" || !claimStartedAt || !context ||
        (context.kind === "tenant" ? context.tenantId !== tenantId : context.reason !== "worker:pipeline-runs") ||
        result.provider !== config.provider) return;
    const byok = typeof config.getApiKey === "function" && (link === "byok-default" || link === "byok-fallback");
    // EKP-03: only member-key-route.ts makes this link, always at the provider's own address.
    const member = link === "member-key";
    const details = source.safeParse({
      model: reportedModel(result.reportedModel) ?? "unknown",
      keySource: member ? "member" : byok ? link : "unknown",
      payer: member ? "member" : byok && !config.baseUrl && !LOCAL_PROVIDERS.has(config.provider) ? "tenant" : "unknown",
    });
    if (!details.success) return;
    await runWithTenant(tenantId, () => tenantTx(async tx => {
      const step = await tx.runStep.findFirst({
        where: { id: runStepId, runId, status: "RUNNING", startedAt: claimStartedAt,
          run: { pipeline: { company: { tenantId } } } },
        select: { id: true },
      });
      if (step) await tx.activityLog.create({ data: { tenantId, ...evidence, resourceId: runId, details: details.data } });
    }));
  } catch { /* best effort, no provider data in logs */ }
}

// One bounded lookup after the caller has authorized the page. Sources are
// distinct recent observations, not an exhaustive transcript or a bill.
export async function costLabels(tenantId: string, ids: string[]) {
  if (process.env.RUN_COST_ATTRIBUTION !== "true") return undefined;
  const labels = new Map(ids.map(id => [id, [] as z.infer<typeof source>[]]));
  try {
    const rows = ids.length ? await prisma.activityLog.findMany({
      where: { tenantId, ...evidence, resourceId: { in: ids } },
      select: { resourceId: true, details: true },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1000,
    }) : [];
    for (const row of rows) {
      const list = row.resourceId && labels.get(row.resourceId);
      if (!list || list.length >= 16) continue;
      const parsed = source.safeParse(row.details);
      if (!parsed.success) continue;
      const item = parsed.data;
      if (!list.some(s => s.model === item.model && s.keySource === item.keySource && s.payer === item.payer)) list.push(item);
    }
  } catch { /* missing observations stay unknown */ }
  return (id: string) => {
    const sources = labels.get(id) ?? [];
    return { costAttribution: { version: "run-cost-source.v1", status: sources.length ? "observed" : "unknown", sources } };
  };
}
