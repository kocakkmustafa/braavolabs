/**
 * Company definition downloads keep the existing Markdown and JSON
 * envelopes. Rebind private instructions and credentials locally.
 */
import { Router } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma } from "../../lib/db";
import { shareDefinitions } from "../templates/definition-transfer";
import { portablePrimitives } from "../templates/portable-snapshot";
import { AppError } from "../../middleware/error";
import { exportCompanyToTemplate } from "../templates/templates.service";
import { ZodError } from "zod";
import { previewBundleTool } from "./bundle-policy";
import { toMicroAppBundle, toMicroAppManifest } from "../templates/micro-app-manifest";
import {
  generateSyntheticData,
  SYNTHETIC_MAX_COUNT,
  SYNTHETIC_MAX_SEED,
} from "../template-pilot/synthetic-data";

export const exportRouter = Router();
exportRouter.use(authMiddleware);

// Keep the four download shapes but never transfer instructions, names,
// tenant credentials, live bindings or executable startup configuration.
const agentFields = { select: { role: true, tools: true }, orderBy: { id: "asc" as const } };
const triggerFields = { select: { trigger: true }, orderBy: { id: "asc" as const } };

function hookDrafts(pipelines: { trigger: string }[]) {
  return pipelines.flatMap(({ trigger }, index) => {
    if (trigger !== "SCHEDULED" && trigger !== "WEBHOOK") return [];
    const event = trigger === "SCHEDULED" ? "cron" : "webhook";
    return [{
      fileName: `hook-${index + 1}.json`, event, description: "Disabled trigger draft",
      content: JSON.stringify({ event, enabled: false, setupRequired: true }),
    }];
  });
}

exportRouter.get("/:companyId/claude-md", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
      select: { agents: agentFields },
    });
    if (!company) return res.status(404).json({ error: "Company not found" });
    const { claudeMd } = shareDefinitions(company.agents);
    res.setHeader("Content-Type", "text/markdown");
    res.setHeader("Content-Disposition", 'attachment; filename="CLAUDE.md"');
    res.send(claudeMd);
  } catch (err) { next(err); }
});

exportRouter.get("/:companyId/skills", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
      select: { agents: agentFields },
    });
    if (!company) return res.status(404).json({ error: "Company not found" });
    const { companyName, skills } = shareDefinitions(company.agents);
    res.json({ companyName, skills });
  } catch (err) { next(err); }
});

exportRouter.get("/:companyId/hooks", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
      select: { pipelines: triggerFields },
    });
    if (!company) return res.status(404).json({ error: "Company not found" });
    res.json({ companyName: "Draft", hooks: hookDrafts(company.pipelines) });
  } catch (err) { next(err); }
});

exportRouter.get("/:companyId/bundle", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, tenantId: req.auth!.tenantId },
      select: { id: true, primitives: true, agents: agentFields, pipelines: triggerFields },
    });
    if (!company) return res.status(404).json({ error: "Company not found" });
    const format = req.query.format ?? "claude-code";
    if (typeof format !== "string" || !["claude-code", "openclaw", "nemoclaw", "n8n", "generic"].includes(format)) {
      throw new AppError(400, "Invalid export format");
    }
    const { companyName, skills, claudeMd } = shareDefinitions(company.agents);
    const bundle = {
      meta: { exportedAt: new Date().toISOString(), format, version: "1.0.0", platform: "ai-company-os" },
      company: { name: companyName, slug: "draft", description: null, primitives: portablePrimitives(company.primitives), config: {} },
      claudeMd, skills, hooks: hookDrafts(company.pipelines), settings: {},
    };
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId, actor: req.auth!.userId, action: "company.export",
        resource: "company", resourceId: company.id, details: { format, agentCount: company.agents.length },
      },
    });
    res.json(bundle);
  } catch (err) { next(err); }
});

/** Fixed default seed: the pilot dataset is never derived from a company id. */
export const MICRO_APP_DEFAULT_SEED = 20260101;
export const MICRO_APP_DEFAULT_COUNT = 25;
const MICRO_APP_VERSION = "1.0.0";

/** Strict non-negative decimal integer from a single query value, else 400. */
function parseQueryInt(raw: unknown, name: string, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== "string" || !/^\d{1,10}$/.test(raw)) {
    throw new AppError(400, `${name} must be an integer between 0 and ${max}`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > max) {
    throw new AppError(400, `${name} must be an integer between 0 and ${max}`);
  }
  return n;
}

/**
 * GET /api/v1/export/:companyId/micro-app?seed=&count=
 * Pilot package: { manifest, syntheticData }. No tenant/company/user ids,
 * no credentials. Same seed+count => byte-identical body.
 */
exportRouter.get("/:companyId/micro-app", async (req, res, next) => {
  try {
    const seed = parseQueryInt(req.query.seed, "seed", MICRO_APP_DEFAULT_SEED, SYNTHETIC_MAX_SEED);
    const count = parseQueryInt(req.query.count, "count", MICRO_APP_DEFAULT_COUNT, SYNTHETIC_MAX_COUNT);

    // Throws AppError(404) for missing AND other-tenant companies alike.
    const snapshot = await exportCompanyToTemplate(req.params.companyId, req.auth!.tenantId);
    const manifest = toMicroAppManifest(snapshot, { version: MICRO_APP_VERSION });
    const syntheticData = generateSyntheticData({ seed, count });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "company.export",
        resource: "company",
        resourceId: req.params.companyId,
        details: { format: "micro-app", seed, count },
      },
    });

    res.set("Cache-Control", "private, no-store");
    res.json({ manifest, syntheticData });
  } catch (err) {
    next(err);
  }
});

// Opt in to v2 with explicit skillRequests and pluginRequests, including
// empty lists. Connector requests come only from the portable template.
exportRouter.post("/:companyId/micro-app", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const { companyId } = req.params;
    const { tenantId, userId } = req.auth!;
    const snapshot = await exportCompanyToTemplate(companyId, tenantId);
    let manifest;
    try {
      manifest = toMicroAppBundle(snapshot, { version: MICRO_APP_VERSION }, req.body);
    } catch (error) {
      if (error instanceof ZodError) throw new AppError(400, "Invalid micro-app requests");
      throw error;
    }
    await prisma.activityLog.create({
      data: {
        tenantId, actor: userId, action: "company.export", resource: "company",
        resourceId: companyId, details: { format: "micro-app", schemaVersion: "2" },
      },
    });
    res.attachment("manifest.json").json(manifest);
  } catch (error) { next(error); }
});

// Keep destination-specific permissions out of the portable download.
exportRouter.post("/:companyId/micro-app/policy", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await previewBundleTool(req.auth!, req.params.companyId, req.body));
  } catch (error) { next(error); }
});
