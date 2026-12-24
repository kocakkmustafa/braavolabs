/**
 * KOD-13: the merge and deployment records of a company with what belongs to them, read together:
 * the runs a delivery started (their verdict and approvals), the decision an agent wrote in them, the
 * repair rounds of the pull request (KOD-04) and the look at the service itself. Read-only; joined at
 * read time, so a run that finishes or a round that is reported later is still shown.
 */
import type { prisma } from "../../lib/db";
import { DEPLOY_HEALTH_ACTION, MERGE_RECORD_ACTION } from "./deploy-health";
import { probeRowId } from "./deploy-probe";
import { pullResource, roundsOf, type LinkedRound, type RoundsDb } from "./repair-rounds";

export const PAGE = 25;
const DECISIONS = ["keep", "watch", "roll_back"] as const;
export type AgentDecision = { decision: typeof DECISIONS[number]; reason: string };

/**
 * An agent states its decision about the deployment in the last line of its answer that starts with
 * `DEPLOY_DECISION:`: `keep`, `watch` or `roll_back`, then optionally ` - reason`. It is advice
 * shown to people; nothing in the platform acts on it. A last line that does not parse is no decision.
 */
export function agentDecision(output: unknown): AgentDecision | null {
  const content = output && typeof output === "object" && !Array.isArray(output) ? (output as { content?: unknown }).content : null;
  if (typeof content !== "string") return null;
  const last = content.split("\n").map(l => l.trim()).filter(l => l.startsWith("DEPLOY_DECISION:")).at(-1);
  const m = last && /^DEPLOY_DECISION:\s*([a-z_]+)(?:\s+-\s+(.*))?$/.exec(last);
  const decision = m && DECISIONS.find(d => d === m[1]);
  return decision ? { decision, reason: (m[2] ?? "").slice(0, 500) } : null;
}

export type ViewDb = RoundsDb & { run: Pick<typeof prisma.run, "findMany"> };
type Json = Record<string, unknown>;
const text = (v: unknown) => typeof v === "string" ? v : null;
const ids = (v: unknown): string[] => Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

export type RunVerdict = { runId: string; status: string; resultStatus: string | null; completedAt: string | null;
  approvals: { type: string; status: string; decidedAt: string | null }[]; decision: AgentDecision | null };
export type ProbeResult = { ok: boolean; status: number | null; checkedAt: string };

/** What the sender reported, corrected by what we saw: a service that does not answer is not healthy. */
export const healthState = (reported: string | null, probe: ProbeResult | null): string | null =>
  reported === "healthy" && probe && !probe.ok ? "unhealthy" : reported;

/** Null when `before` names no record of this company. Newest first. */
export async function deployHealthPage(db: ViewDb, scope: { tenantId: string; companyId: string }, before?: string) {
  const { tenantId, companyId } = scope;
  // The form activity_log_deploy_health_idx serves (tenant, resource, created_at; these two actions).
  const where = { tenantId, resourceId: companyId, action: { in: [MERGE_RECORD_ACTION, DEPLOY_HEALTH_ACTION] } };
  if (before && !await db.activityLog.findFirst({ where: { ...where, id: before }, select: { id: true } })) return null;
  const found = await db.activityLog.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: PAGE + 1,
    ...(before ? { cursor: { id: before }, skip: 1 } : {}), select: { id: true, action: true, details: true, createdAt: true } });
  const rows = found.slice(0, PAGE).map(r => ({ ...r, d: (r.details ?? {}) as Json }));
  const pullOf = (d: Json) => typeof d.repository === "string" && typeof d.prNumber === "number" ? pullResource(companyId, d.repository, d.prNumber) : null;

  const runIds = [...new Set(rows.flatMap(r => ids(r.d.runIds)))];
  const runs = runIds.length === 0 ? [] : await db.run.findMany({
    where: { id: { in: runIds }, pipeline: { companyId, company: { tenantId } } },
    select: { id: true, status: true, resultStatus: true, completedAt: true,
      approvals: { select: { type: true, status: true, decidedAt: true }, orderBy: { createdAt: "asc" } },
      steps: { where: { status: "COMPLETED" }, orderBy: [{ stepIndex: "desc" }, { createdAt: "desc" }], take: 1, select: { output: true } } } });
  const verdicts = new Map(runs.map(r => [r.id, { runId: r.id, status: r.status, resultStatus: r.resultStatus,
    completedAt: r.completedAt?.toISOString() ?? null,
    approvals: r.approvals.map(a => ({ type: a.type, status: a.status, decidedAt: a.decidedAt?.toISOString() ?? null })),
    // Only a finished run has decided.
    decision: r.status === "COMPLETED" ? agentDecision(r.steps[0]?.output) : null } satisfies RunVerdict]));
  const rounds = await roundsOf(db, tenantId, rows.map(r => pullOf(r.d)).filter((v): v is string => v !== null));
  const health = rows.filter(r => r.action === DEPLOY_HEALTH_ACTION);
  const probeRows = health.length === 0 ? [] : await db.activityLog.findMany({
    where: { tenantId, id: { in: health.map(r => probeRowId(r.id)) } }, select: { id: true, details: true, createdAt: true } });
  const probes = new Map(probeRows.map(p => {
    const d = p.details as Json;
    return [p.id, { ok: d.ok === true, status: typeof d.status === "number" ? d.status : null, checkedAt: p.createdAt.toISOString() } satisfies ProbeResult];
  }));

  return {
    version: "deploy-health.v1" as const,
    records: rows.map(({ id, action, createdAt, d }) => {
      const pull = pullOf(d);
      const shared = { id, recordedAt: createdAt.toISOString(), repository: text(d.repository), prNumber: typeof d.prNumber === "number" ? d.prNumber : null,
        proof: text(d.proof),
        // A run that is gone, or not this company's, is still named: its verdict is unknown.
        runs: ids(d.runIds).map((runId): RunVerdict => verdicts.get(runId) ?? { runId, status: "UNKNOWN", resultStatus: null, completedAt: null, approvals: [], decision: null }),
        repairRounds: (pull ? rounds.get(pull) ?? [] : []) as LinkedRound[] };
      if (action === MERGE_RECORD_ACTION) return { kind: "merge" as const, ...shared, sha: text(d.mergeCommitSha) };
      const probe = probes.get(probeRowId(id)) ?? null;
      const reported = text(d.outcome);
      return { kind: "health" as const, ...shared, sha: text(d.sha), environment: text(d.environment), mergeRecordId: text(d.mergeRecordId),
        reported, probe, state: healthState(reported, probe) };
    }),
    next: found.length > PAGE ? rows[rows.length - 1].id : null,
  };
}
