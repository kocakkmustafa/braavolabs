/**
 * KOD-13: one look at the deployed service itself after a matched, SIMULATED deployment that its
 * sender calls successful. Behind DEPLOY_HEALTH_PROBE (default OFF), and only inside the deploy
 * health flow, which has its own two switches.
 *
 * The address never comes from a delivery: an administrator of the company names it per environment
 * (PUT /companies/:id/deploy-health/probes). One GET without credentials through the SSRF guard, no
 * other method, a short body limit, five seconds, no retry. A 2xx answer is `ok`; anything else is
 * not. The answer's text is not stored.
 */
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import type { prisma } from "../../lib/db";
import { safeExternalFetch } from "../../lib/ssrf";

export const deployHealthProbeEnabled = (): boolean => process.env.DEPLOY_HEALTH_PROBE === "true";
export const PROBE_ACTION = "deploy_health.probe";
export const PROBES_KEY = "deployHealthProbes";
const PROBE_TIMEOUT_MS = 5_000;

const publicHttps = (raw: string): boolean => {
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
};
export const ProbesSchema = z.object({
  probes: z.array(z.object({
    environment: z.string().min(1).max(200),
    // No query and no user info: the address is written to the company's activity, which its members read.
    url: z.string().max(500).refine(publicHttps, "url must be https without user info, query or fragment"),
  }).strict()).max(10).refine(list => new Set(list.map(p => p.environment)).size === list.length, "one address per environment"),
}).strict();
export type Probe = z.infer<typeof ProbesSchema>["probes"][number];

/** The stored addresses; anything that no longer passes the setter's rule counts as none. */
export function probesOf(config: unknown): Probe[] {
  const stored = config && typeof config === "object" && !Array.isArray(config) ? (config as Record<string, unknown>)[PROBES_KEY] : undefined;
  const parsed = ProbesSchema.safeParse({ probes: stored ?? [] });
  return parsed.success ? parsed.data.probes : [];
}

export const probeRowId = (recordId: string): string => `dhp_${recordId}`;

export type ProbeDb = { company: Pick<typeof prisma.company, "findFirst">; activityLog: Pick<typeof prisma.activityLog, "createMany"> };

/** Look once and write the row (its id comes from the health record, so there is one per record). */
export async function probeDeployment(db: ProbeDb, at: { tenantId: string; companyId: string; recordId: string; environment: string | null }): Promise<void> {
  const company = await db.company.findFirst({ where: { id: at.companyId, tenantId: at.tenantId }, select: { config: true } });
  const target = probesOf(company?.config).find(p => p.environment === at.environment);
  if (!target) return;
  const started = Date.now();
  let status: number | null = null;
  try {
    const res = await safeExternalFetch(target.url, { method: "GET", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) },
      { requireHttps: true, maxRedirects: 2, maxResponseBytes: 1024, responseOverflow: "truncate" });
    status = res.status;
    await res.body?.cancel().catch(() => undefined);
  } catch { /* no answer: status stays null */ }
  const ok = status !== null && status >= 200 && status < 300;
  await db.activityLog.createMany({ skipDuplicates: true, data: [{ id: probeRowId(at.recordId), tenantId: at.tenantId, actor: "system",
    action: PROBE_ACTION, resource: "company", resourceId: at.companyId,
    details: { recordId: at.recordId, environment: target.environment, url: target.url, ok, status, durationMs: Date.now() - started } as Prisma.InputJsonValue }] });
}
