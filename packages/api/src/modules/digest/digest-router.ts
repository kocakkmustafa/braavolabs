// SOH-09 b: the authorized way to mark a pipeline as a digest and set its
// ceiling. Mounted inside the pipelines router; the route carries its own auth marker.
//
// PATCH /pipelines/:id/digest { enabled, maxCostUsd? } — ADMIN+ (billing:budget,
// the bar of the other limits), member of the pipeline's company. Refuses a
// schedule that fires more often than a digest may run. An omitted maxCostUsd keeps
// the stored ceiling; an explicit null removes it, and so does turning the digest off. Design: digest-limit.md.
import { Router } from "express";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { memberCompany } from "../../lib/company-scope";
import { tenantTx } from "../../lib/db";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { requirePermission } from "../../middleware/require-permission";
import { checkScheduleEdit, lockSchedule } from "../pipeline/schedule-policy";
import { parseBudget } from "../spend-cap/scope-limits";
import { isPlaybookConfig } from "../templates/playbook";
import { DIGEST_KEY, digestCeilingUnenforced, microsToUsd, parseDigestConfig } from "./digest-limit";
import { lockCompanyDigests } from "./digest-lock";
import { assertDigestSchedule } from "./digest-schedule";

const body = z.object({ enabled: z.boolean(), maxCostUsd: z.unknown().optional() }).strict();

export const digestRouter = Router();

digestRouter.patch("/:id/digest", authMiddleware, requirePermission("billing:budget"), async (req, res, next) => {
  try {
    const input = body.parse(req.body ?? {});
    const asked = parseBudget(input.maxCostUsd);
    if (asked === false) throw new AppError(400, "maxCostUsd must be null or a number between 0 and 1000000 with at most 2 decimals");
    if (!input.enabled && asked !== null) throw new AppError(400, "maxCostUsd needs enabled: true");
    const auth = req.auth!;
    const where = { id: req.params.id as string, company: memberCompany(auth) };
    const digest = await tenantTx(async tx => {
      const found = await tx.pipeline.findFirst({ where, select: { id: true, companyId: true } });
      if (!found) throw new AppError(404, "Pipeline not found");
      const scope = { tenantId: auth.tenantId, companyId: found.companyId, pipelineId: found.id };
      // Same locks and order as a digest admission: the set it counts cannot change under it.
      // Turning a digest off only restores the ordinary schedule and must work even when that set is unreadable.
      if (input.enabled && !(await lockCompanyDigests(tx, scope))) {
        throw new AppError(409, "The company's digests changed at the same time, or it has too many pipelines to check");
      }
      await lockSchedule(tx, scope);
      await checkScheduleEdit(tx, auth, found);
      const pipeline = await tx.pipeline.findFirst({ where, select: { config: true, trigger: true, schedule: true, scheduleTimeZone: true, pipelineType: true } });
      if (!pipeline) throw new AppError(404, "Pipeline not found");
      if (isPlaybookConfig(pipeline.config)) throw new AppError(409, "A playbook cannot be a digest");
      const config = pipeline.config && typeof pipeline.config === "object" && !Array.isArray(pipeline.config)
        ? { ...(pipeline.config as Record<string, unknown>) } : {};
      let maxCostUsd = asked;
      if (input.enabled) {
        if (input.maxCostUsd === undefined) {
          const stored = parseDigestConfig(pipeline.config);
          if (stored === false) throw new AppError(409, "The stored digest settings are invalid; send maxCostUsd (null for no limit)");
          maxCostUsd = stored && stored.maxCostMicros !== null ? microsToUsd(stored.maxCostMicros) : null;
        }
        if (pipeline.trigger !== "SCHEDULED") throw new AppError(409, "Only a scheduled pipeline can be a digest");
        config[DIGEST_KEY] = maxCostUsd === null ? true : { maxCostUsd };
        if (digestCeilingUnenforced(config, pipeline.pipelineType)) {
          throw new AppError(409, "A digest with a cost limit cannot use a manager agent while the provider spend cap is off");
        }
        assertDigestSchedule({ config, trigger: pipeline.trigger, schedule: pipeline.schedule, scheduleTimeZone: pipeline.scheduleTimeZone });
      } else delete config[DIGEST_KEY];
      await tx.pipeline.update({ where, data: { config: config as Prisma.InputJsonValue } });
      const saved = { enabled: input.enabled, maxCostUsd };
      await tx.activityLog.create({ data: {
        tenantId: auth.tenantId, actor: auth.userId, action: "pipeline.digest.update",
        resource: "pipeline", resourceId: found.id, details: saved,
      } });
      return saved;
    }, { isolationLevel: "ReadCommitted" });
    res.json({ id: req.params.id, digest });
  } catch (err) { next(err); }
});
