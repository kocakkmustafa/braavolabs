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
import { transitionRun } from "../run/transition";
import { AppError } from "../../middleware/error";
import { getGovernanceConfig, getRiskSummary } from "./engine";
import { DEFAULT_GOVERNANCE_CONFIG, RISK_STOP_DESCRIPTIONS } from "@ai-company-os/core";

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
    const summary = await getRiskSummary(req.auth!.tenantId);
    res.json(summary);
  } catch (err) { next(err); }
});

// GET /api/v1/governance/stops — recent risk stops with details
governanceRouter.get("/stops", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const stops = await prisma.activityLog.findMany({
      where: {
        tenantId,
        action: { startsWith: "governance." },
      },
      orderBy: { createdAt: "desc" },
      take: limit,
    });

    res.json(stops);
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
    await tenantTx(async (tx) => {
      const o = await transitionRun(tx, run.id, "FAILED", {
        tenantId: req.auth!.tenantId,
        extra: {
          error: `Hard stop: ${req.body.reason ?? "Manually stopped by governance policy"}`,
          completedAt: new Date(),
        },
        legacyUnchecked: true,
      });
      if (!o.ok) {
        if (o.reason === "not_found") throw new AppError(404, "Run not found");
        if (o.reason === "illegal_transition") throw new AppError(400, "Run is not in a stoppable state");
        throw new AppError(409, "Run state changed concurrently; retry");
      }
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
    });

    res.json({ success: true, status: "FAILED", stopType: "hard_stop" });
  } catch (err) { next(err); }
});

// GET /api/v1/governance/eval-results — eval run results
governanceRouter.get("/eval-results", async (req, res, next) => {
  try {
    const tenantId = req.auth!.tenantId;
    const limit = Math.min(Number(req.query.limit) || 50, 100);

    const results = await prisma.evalResult.findMany({
      where: { company: memberCompany(req.auth!) },
      orderBy: { createdAt: "desc" },
      take: limit,
      include: { company: { select: { name: true } } },
    });

    res.json(results);
  } catch (err) { next(err); }
});
