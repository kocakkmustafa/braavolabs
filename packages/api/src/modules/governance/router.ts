import { memberActivity } from "../../lib/member-activity";
import { memberCompany } from "../../lib/company-scope";
/**
 * Governance Router — Faz 6
 *
 * Risk detection, safety stops, policy enforcement.
 */

import { Router } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { endWaitingRepeats, RUN_STOPPED } from "../run/waiting-repeat";
import { transitionRun } from "../run/transition";
import { AppError } from "../../middleware/error";
import { withRiskReason } from "../spend-cap/refusal-reason";
import { getGovernanceConfig, getRiskSummary } from "./engine";
import { DEFAULT_GOVERNANCE_CONFIG, RISK_STOP_DESCRIPTIONS } from "@ai-company-os/core";
import { z } from "zod";
import { EVALUATION_SUITE_PREFIX } from "../bench/bench-run-status";
import { closeOpenApprovals, engageScopeStop, readActiveLatches, releaseScopeStop, resolveScope, scopeStopEnabled, type StopScope } from "./scope-stop";
import { endQuestions } from "../approval/open-gate";
import { publishRunEvent } from "../../lib/runEvents";

export const governanceRouter = Router();
governanceRouter.use(authMiddleware);

// GET /api/v1/governance/config — get governance config
governanceRouter.get("/config", async (_req, res) => {
  const config = DEFAULT_GOVERNANCE_CONFIG;
  res.json({
    config,
    stopDescriptions: RISK_STOP_DESCRIPTIONS,
  });
});

// GET /api/v1/governance/risks — risk event summary
governanceRouter.get("/risks", async (req, res, next) => {
  try {
    const summary = await getRiskSummary(req.auth!);
    res.json({ ...summary, recent: summary.recent.map(withRiskReason) });
  } catch (err) { next(err); }
});

// GET /api/v1/governance/stops — recent risk stops with details
governanceRouter.get("/stops", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const { logs: stops } = await memberActivity(req.auth!, { kind: "governance", limit });
    res.json(stops.map(withRiskReason));
  } catch (err) { next(err); }
});

// POST /api/v1/governance/hard-stop/:runId — manually trigger a hard stop on a run
governanceRouter.post("/hard-stop/:runId", requirePermission("governance:hard-stop"), async (req, res, next) => {
  try {
    const run = await prisma.run.findUnique({
      where: { id: req.params.runId, pipeline: { company: memberCompany(req.auth!) } },
      include: { pipeline: { include: { company: true } } },
    });

    if (!run || run.pipeline.company.tenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Run not found");
    }

    if (run.status !== "RUNNING" && run.status !== "PAUSED" && run.status !== "WAITING_APPROVAL") {
      throw new AppError(400, "Run is not in a stoppable state");
    }

    // transitionRun first (compare-and-set); the audit row is written in the
    // same transaction only when the CAS won, so a lost race leaves no log.
    const ended = await tenantTx(async (tx) => {
      // A stopped run stays stopped: every approval it waits for ends with it, as in /runs/:id/stop (OTO-02: an outside
      // program then reads a no). Approvals first, then the run.
      const closed = await closeOpenApprovals(tx, req.auth!.tenantId, run.id);
      const o = await transitionRun(tx, run.id, "FAILED", {
        tenantId: req.auth!.tenantId,
        extra: {
          error: `Hard stop: ${req.body.reason ?? "Manually stopped by governance policy"}`,
          completedAt: new Date(),
        },
        legacyUnchecked: true,
        // A run that ended while this waited keeps its own end; what was closed above then rolls back with it.
        onlyIfStatus: ["RUNNING", "PAUSED", "WAITING_APPROVAL"],
      });
      if (!o.ok) {
        if (o.reason === "not_found") throw new AppError(404, "Run not found");
        if (o.reason === "illegal_transition") throw new AppError(400, "Run is not in a stoppable state");
        throw new AppError(409, "Run state changed concurrently; retry");
      }
      await endWaitingRepeats(tx, req.auth!.tenantId, run.id, RUN_STOPPED);
      await tx.activityLog.create({
        data: {
          tenantId: req.auth!.tenantId,
          actor: req.auth!.userId,
          action: "governance.hard_stop",
          resource: "run",
          resourceId: run.id,
          details: { reason: req.body.reason ?? "Manual hard stop" },
        },
      });
      for (const a of closed) {
        await tx.activityLog.create({
          data: {
            tenantId: req.auth!.tenantId,
            actor: req.auth!.userId,
            action: "approval.closed_by_stop",
            resource: "approval",
            resourceId: a.id,
            details: { runId: run.id, closedBy: "system:hard_stop" },
          },
        });
      }
      return closed;
    });
    // Who follows the run live learns its end here: the runner writes nothing over it. Never throws, and the answer does not wait for it.
    void publishRunEvent(run.id, { type: "RUN_FAILED", error: "Hard stop", costUsd: Number(run.costUsd ?? 0) });
    await endQuestions(req.auth!.tenantId, ended);

    res.json({ success: true, status: "FAILED", stopType: "hard_stop" });
  } catch (err) { next(err); }
});

// ─── BRA-230 / ONY-05: global Stop and agent locks (OFF unless GOVERNANCE_SCOPE_STOP) ───
// Distinct from /runs/:id/stop and /hard-stop/:runId: these cancel every stoppable run in scope AND leave a latch
// that refuses later runs in scope until released. Tenant ADMIN (governance:hard-stop); company and agent scopes
// also need membership of that company. See scope-stop.md.
const reasonField = z.string().trim().min(1).max(500).optional();
const scopeBody = z.discriminatedUnion("scope", [
  z.strictObject({ scope: z.literal("tenant"), reason: reasonField }),
  z.strictObject({ scope: z.literal("company"), id: z.string().min(1).max(64), reason: reasonField }),
  z.strictObject({ scope: z.literal("agent"), id: z.string().min(1).max(64), reason: reasonField }),
]);
function parseScope(body: unknown): { scope: StopScope; reason: string | null } {
  const parsed = scopeBody.safeParse(body ?? {});
  if (!parsed.success) throw new AppError(400, "Invalid stop scope");
  const b = parsed.data;
  const scope: StopScope = b.scope === "tenant" ? { kind: "tenant" } : b.scope === "company" ? { kind: "company", companyId: b.id } : { kind: "agent", agentId: b.id };
  return { scope, reason: b.reason ?? null };
}
function scopeStopGate(_req: unknown, _res: unknown, next: (err?: unknown) => void): void {
  if (!scopeStopEnabled()) return next(new AppError(404, "Not found"));
  next();
}
async function resolveOr404(actor: { tenantId: string; userId: string }, scope: StopScope) {
  const target = await resolveScope(actor, scope);
  if (!target) throw new AppError(404, scope.kind === "agent" ? "Agent not found" : "Company not found");
  return target;
}

// POST /api/v1/governance/scope-stop — engage a global Stop (tenant/company) or an agent lock, then fan out.
governanceRouter.post("/scope-stop", scopeStopGate, requirePermission("governance:hard-stop"), async (req, res, next) => {
  try {
    const { scope, reason } = parseScope(req.body);
    const target = await resolveOr404(req.auth!, scope);
    const result = await engageScopeStop(req.auth!, scope, target.companyId, reason);
    res.json({ success: result.failed.length === 0, scope: scope.kind, ...result });
  } catch (err) { next(err); }
});

// POST /api/v1/governance/scope-stop/release — release the latch of one scope. Runs already cancelled stay cancelled.
// Not flag-gated: a latch engaged before the flag was turned off must stay releasable.
governanceRouter.post("/scope-stop/release", requirePermission("governance:hard-stop"), async (req, res, next) => {
  try {
    const { scope } = parseScope(req.body);
    await resolveOr404(req.auth!, scope);
    const released = await releaseScopeStop(req.auth!, scope);
    res.json({ success: true, scope: scope.kind, released });
  } catch (err) { next(err); }
});

// GET /api/v1/governance/scope-stop — active latches the caller may see (tenant latch, own companies and their agents).
governanceRouter.get("/scope-stop", scopeStopGate, async (req, res, next) => {
  try {
    const actor = req.auth!;
    const companies = await prisma.company.findMany({ where: memberCompany(actor), select: { id: true, name: true, agents: { select: { id: true, name: true } } } });
    const companyNames = new Map(companies.map((c) => [c.id, c.name]));
    const agentNames = new Map(companies.flatMap((c) => c.agents.map((a) => [a.id, a.name] as const)));
    const latches = (await readActiveLatches(prisma, actor.tenantId)).filter((l) =>
      (l.resource === "tenant" && l.resourceId === actor.tenantId) ||
      (l.resource === "company" && companyNames.has(l.resourceId)) ||
      (l.resource === "agent" && agentNames.has(l.resourceId)));
    const people = await prisma.user.findMany({ where: { tenantId: actor.tenantId, id: { in: latches.map((l) => l.actor) } }, select: { id: true, name: true } });
    const personNames = new Map(people.map((p) => [p.id, p.name]));
    res.json({ latches: latches.map((l) => ({
      id: l.id, scope: l.resource, targetId: l.resourceId, reason: l.reason, engagedBy: l.actor, engagedAt: l.createdAt,
      // For people: null when the account has no name (the clients then show the id) or the target is the whole team.
      targetName: companyNames.get(l.resourceId) ?? agentNames.get(l.resourceId) ?? null,
      engagedByName: personNames.get(l.actor) ?? null,
    })) });
  } catch (err) { next(err); }
});

// GET /api/v1/governance/eval-results — eval run results
governanceRouter.get("/eval-results", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const results = await prisma.evalResult.findMany({
      // Customer evaluations carry costs and are for administrators: /bench/evaluations.
      where: { company: memberCompany(req.auth!), NOT: { suite: { startsWith: EVALUATION_SUITE_PREFIX } } },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { company: { select: { name: true } } },
    });

    res.json(results);
  } catch (err) { next(err); }
});
