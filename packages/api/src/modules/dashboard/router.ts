import { memberActivity } from "../../lib/member-activity";
import { toPublicRun } from "../run/public-run";
import { withRiskReason } from "../spend-cap/refusal-reason";
import { listHosts } from "../run/run-host";
import { publicPipeline } from "../pipeline/public-pipeline";
import { notAnchorRun, ordinaryRuns, publicRun } from "../run/anchor-run";
import { memberCompany } from "../../lib/company-scope";
import { monthStartUtc } from "../company/models-overview";
import { downloadDecision } from "./audit-download";
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";

export const dashboardRouter = Router();

/** BRA-121: list page size from the client, always in [1, 100] (default 50). A negative or fractional value never reaches `take`. */
export function clampLimit(raw: unknown): number {
  const n = Math.floor(Number(raw));
  if (!Number.isFinite(n) || n === 0) return 50;
  return Math.min(Math.max(n, 1), 100);
}
/** BRA-121: `skip` from the client, always a non-negative integer (fractions floor, negative / non-numeric become 0). */
export function clampOffset(raw: unknown): number {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n > 0 ? n : 0;
}
dashboardRouter.use(authMiddleware);
dashboardRouter.post("/audit/download", downloadDecision);

// GET /api/v1/dashboard/health — system health
dashboardRouter.get("/health", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    // BRA-121: one transaction (one BEGIN/set_config/COMMIT) instead of three.
    const { companyCount, activeRuns, pendingApprovals } = await tenantTx(async (tx) => ({
      companyCount: await tx.company.count({ where: { ...memberCompany(req.auth!), status: "ACTIVE" } }),
      activeRuns: await tx.run.count({
        where: {
          status: "RUNNING",
          pipeline: { company: memberCompany(req.auth!) },
        },
      }),
      pendingApprovals: await tx.approval.count({
        where: {
          status: "PENDING",
          run: { pipeline: { company: memberCompany(req.auth!) } },
        },
      }),
    }));

    res.json({
      status: "healthy",
      activeCompanies: companyCount,
      activeRuns,
      pendingApprovals,
      timestamp: new Date().toISOString(),
    });
  } catch (err) { next(err); }
});

// GET /api/v1/dashboard/usage — usage stats
dashboardRouter.get("/usage", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    const now = new Date();
    const periodStart = monthStartUtc(now);

    // BRA-121: one transaction instead of three.
    const { totalRuns, completedRuns, failedRuns } = await tenantTx(async (tx) => {
      // One action on a computer (BIL-02), a draft being read (KOD-07) or a question to the phone (MOB-04) is no run of a pipeline.
      const base = { createdAt: { gte: periodStart }, pipeline: { company: memberCompany(req.auth!) }, ...ordinaryRuns };
      return {
        totalRuns: await tx.run.count({ where: base }),
        completedRuns: await tx.run.count({ where: { ...base, status: "COMPLETED" } }),
        failedRuns: await tx.run.count({ where: { ...base, status: "FAILED" } }),
      };
    });

    res.json({
      period: { start: periodStart.toISOString(), end: now.toISOString() },
      totalRuns,
      completedRuns,
      failedRuns,
      successRate: totalRuns > 0 ? completedRuns / totalRuns : 0,
    });
  } catch (err) { next(err); }
});

// GET /api/v1/dashboard/runs — recent runs list
dashboardRouter.get("/runs", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = clampLimit(req.query.limit);
    const offset = clampOffset(req.query.offset);

    // BRA-121: rows and total in one transaction (one BEGIN/COMMIT; READ COMMITTED, so the two statements are not one snapshot).
    const { runs, total } = await tenantTx(async (tx) => ({
      runs: await tx.run.findMany({
        where: { pipeline: { company: memberCompany(req.auth!) }, ...notAnchorRun },
        include: {
          pipeline: { include: { company: { select: { id: true, name: true } } } },
          _count: { select: { steps: true } },
        },
        orderBy: { createdAt: "desc" },
        take: limit,
        skip: offset,
      }),
      total: await tx.run.count({ where: { pipeline: { company: memberCompany(req.auth!) }, ...notAnchorRun } }),
    }));

    // MOB-04: the same word as GET /runs, null while RUN_EXECUTION_HOST is off.
    const hosts = await listHosts(req.auth!, runs);
    if (hosts) res.set("Cache-Control", "private, no-store");
    res.json({ runs: runs.map(r => ({ ...toPublicRun(publicRun(r)), ...hosts?.get(r.id), pipeline: publicPipeline(r.pipeline) })), total, limit, offset });
  } catch (err) { next(err); }
});

/**
 * Verbs that mean "someone looked at something".
 *
 * The activity log is an AUDIT log and is right to record reads — that stays
 * untouched. But this endpoint feeds a user-facing "what happened" surface,
 * and reads are not things that happened to the business; they are things
 * the viewer just did. Because the clients poll `/companies` on several
 * screens, every few seconds writes another `company.list` row: measured
 * against the live App Review tenant on 2026-07-26, **99 of the 100 most
 * recent rows were `company.list`** and the only other row was a sign-in.
 * Any client rendering this endpoint showed a wall of "Viewed".
 *
 * Matched by SUFFIX so new read actions (`x.list`, `x.get`, …) are excluded
 * automatically instead of needing this list updated. `auth.login` is
 * deliberately NOT here: a sign-in is a security-relevant event the owner
 * should see.
 */
export const READ_ACTION_SUFFIXES = [".list", ".get", ".view", ".read", ".fetch", ".search", ".export"] as const;

/** Exported for tests: the `where` both the rows and the count must share. */
export function buildActivityWhere(tenantId: string, includeReads: boolean) {
  if (includeReads) return { tenantId };
  return {
    tenantId,
    AND: READ_ACTION_SUFFIXES.map((suffix) => ({ NOT: { action: { endsWith: suffix } } })),
  };
}

// GET /api/v1/dashboard/activity — recent activity log
// `?includeReads=1` returns the unfiltered audit stream (for a future audit
// view); the default is the business-event feed the clients render.
dashboardRouter.get("/activity", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = clampLimit(req.query.limit);
    const offset = clampOffset(req.query.offset);
    const includeReads = req.query.includeReads === "1" || req.query.includeReads === "true";

    const { logs, total } = await memberActivity(req.auth!, {
      limit, offset, excludeSuffixes: includeReads ? [] : READ_ACTION_SUFFIXES,
    });

    res.json({ logs, total, limit, offset });
  } catch (err) { next(err); }
});

// GET /api/v1/dashboard/risk-events — risk stops and anomalies from activity log
dashboardRouter.get("/risk-events", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = clampLimit(req.query.limit);

    const { logs: events } = await memberActivity(req.auth!, { kind: "risk", limit });
    res.json(events.map(withRiskReason));
  } catch (err) { next(err); }
});

// GET /api/v1/dashboard/agent-performance — per-agent metrics
dashboardRouter.get("/agent-performance", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const now = new Date();
    const periodStart = monthStartUtc(now);

    // BRA-121: the five reads share ONE transaction (one BEGIN/set_config/COMMIT instead of five).
    const { agents, stepGroups, stepDurations, toolCallsByAgent, toolCallCountsByAgent } = await tenantTx(async (tx) => {
      // Get all agents belonging to this tenant
      const agents = await tx.agent.findMany({
        where: { company: memberCompany(req.auth!) },
        select: {
          id: true,
          name: true,
          role: true,
          companyId: true,
          company: { select: { name: true } },
        },
      });
      const agentIds = agents.map((a) => a.id);

      // Aggregate run steps by agent
      const stepGroups = await tx.runStep.groupBy({
        by: ["agentId", "status"],
        where: { agentId: { in: agentIds }, createdAt: { gte: periodStart } },
        _count: { id: true },
        _sum: { costUsd: true },
      });

      // Average duration per agent
      const stepDurations = await tx.runStep.findMany({
        where: {
          agentId: { in: agentIds },
          createdAt: { gte: periodStart },
          startedAt: { not: null },
          completedAt: { not: null },
        },
        select: { agentId: true, startedAt: true, completedAt: true, costUsd: true },
      });

      // Tool call distribution per agent
      const toolCallsByAgent = await tx.toolCall.groupBy({
        by: ["toolName"],
        where: { runStep: { agentId: { in: agentIds }, createdAt: { gte: periodStart } } },
        _count: { id: true },
      });

      // Tool calls count per agent
      // Real table/column names (@@map/@map): tool_calls, run_steps, run_step_id, agent_id, created_at. Tenant-filtered through
      // agents -> companies on top of the tenantTx RLS binding and the agent id list.
      const toolCallCountsByAgent = await tx.$queryRaw<Array<{ agentId: string; count: bigint }>>`
        SELECT rs.agent_id AS "agentId", COUNT(tc.id) AS count
        FROM tool_calls tc
        JOIN run_steps rs ON tc.run_step_id = rs.id
        JOIN agents ag ON ag.id = rs.agent_id
        JOIN companies co ON co.id = ag.company_id
        WHERE co.tenant_id = ${tenantId}
          AND rs.agent_id = ANY(${agentIds})
          AND rs.created_at >= ${periodStart}::timestamptz AT TIME ZONE 'UTC'
        GROUP BY rs.agent_id
      `;
      return { agents, stepGroups, stepDurations, toolCallsByAgent, toolCallCountsByAgent };
    });

    // Build per-agent stats map
    const statsMap: Record<string, {
      totalRuns: number;
      completedRuns: number;
      failedRuns: number;
      successRate: number;
      totalCostUsd: number;
      avgCostPerRun: number;
      avgDurationMs: number;
      totalToolCalls: number;
    }> = {};

    for (const agent of agents) {
      const completed = stepGroups.find((g) => g.agentId === agent.id && g.status === "COMPLETED")?._count.id ?? 0;
      const failed = stepGroups.find((g) => g.agentId === agent.id && g.status === "FAILED")?._count.id ?? 0;
      const total = completed + failed;

      const costSum = stepGroups
        .filter((g) => g.agentId === agent.id)
        .reduce((sum, g) => sum + Number(g._sum.costUsd ?? 0), 0);

      const agentDurations = stepDurations.filter((s) => s.agentId === agent.id);
      const avgDuration = agentDurations.length > 0
        ? agentDurations.reduce((sum, s) => {
          const ms = s.completedAt && s.startedAt
            ? s.completedAt.getTime() - s.startedAt.getTime()
            : 0;
          return sum + ms;
        }, 0) / agentDurations.length
        : 0;

      const toolCallEntry = toolCallCountsByAgent.find((t) => t.agentId === agent.id);
      const toolCalls = Number(toolCallEntry?.count ?? 0);

      statsMap[agent.id] = {
        totalRuns: total,
        completedRuns: completed,
        failedRuns: failed,
        successRate: total > 0 ? completed / total : 0,
        totalCostUsd: costSum,
        avgCostPerRun: total > 0 ? costSum / total : 0,
        avgDurationMs: avgDuration,
        totalToolCalls: toolCalls,
      };
    }

    const result = agents.map((agent) => ({
      agentId: agent.id,
      agentName: agent.name,
      role: agent.role,
      companyId: agent.companyId,
      companyName: agent.company.name,
      period: { start: periodStart.toISOString(), end: now.toISOString() },
      ...statsMap[agent.id],
    }));

    // Sort by total runs desc
    result.sort((a, b) => b.totalRuns - a.totalRuns);

    res.json({
      agents: result,
      toolDistribution: toolCallsByAgent.map((t) => ({
        toolName: t.toolName,
        count: t._count.id,
      })).sort((a, b) => b.count - a.count),
      period: { start: periodStart.toISOString(), end: now.toISOString() },
    });
  } catch (err) { next(err); }
});

// GET /api/v1/dashboard/finance — cost summary
dashboardRouter.get("/finance", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;

    const now = new Date();
    const periodStart = monthStartUtc(now);

    // Summed in the database; the month's rows are never loaded.
    const agg = await prisma.run.aggregate({
      where: {
        createdAt: { gte: periodStart },
        pipeline: { company: memberCompany(req.auth!) },
        costUsd: { not: null },
      },
      _sum: { costUsd: true },
      _count: { _all: true },
    });

    const totalCost = Number(agg._sum.costUsd ?? 0);
    const runCount = agg._count._all;

    res.json({
      period: { start: periodStart.toISOString(), end: now.toISOString() },
      totalCostUsd: totalCost,
      runCount,
      avgCostPerRun: runCount > 0 ? totalCost / runCount : 0,
    });
  } catch (err) { next(err); }
});
