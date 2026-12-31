import { memberCompany, requireMemberCompany } from "../../lib/company-scope";
/**
 * Company definition downloads keep the existing Markdown and JSON
 * envelopes. Rebind private instructions and credentials locally.
 */
import { Router, type RequestHandler } from "express";
import { authMiddleware } from "../../middleware/auth";
import { prisma } from "../../lib/db";
import { shareDefinitions } from "../templates/definition-transfer";
import { portablePrimitives } from "../templates/portable-snapshot";
import { AppError } from "../../middleware/error";
import { exportCompanyToTemplate } from "../templates/templates.service";
import { z, ZodError } from "zod";
import { previewBundleTool } from "./bundle-policy";
import { companyDataPage } from "./company-data";
import { fullDataExportEnabled, MAX_EXPORT_CURSOR_LENGTH } from "../user/personal-export-cursor";
import { applyBundle, signBundle, signedBundlesEnabled } from "./signed-bundle";
import { rateLimit } from "../../middleware/rateLimit";
import { requirePermission } from "../../middleware/require-permission";
import { microAppBundleSchema, toMicroAppBundle, toMicroAppManifest } from "../templates/micro-app-manifest";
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
      where: { id: req.params.companyId, ...memberCompany(req.auth!) },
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
      where: { id: req.params.companyId, ...memberCompany(req.auth!) },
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
      where: { id: req.params.companyId, ...memberCompany(req.auth!) },
      select: { pipelines: triggerFields },
    });
    if (!company) return res.status(404).json({ error: "Company not found" });
    res.json({ companyName: "Draft", hooks: hookDrafts(company.pipelines) });
  } catch (err) { next(err); }
});

exportRouter.get("/:companyId/bundle", async (req, res, next) => {
  try {
    const company = await prisma.company.findFirst({
      where: { id: req.params.companyId, ...memberCompany(req.auth!) },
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
    await requireMemberCompany(req.params.companyId, req.auth!);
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

// Dynamic MCP bindings are private and deliberately stripped by portableSnapshot.
// Require explicit portable requests (even empty), never infer from local IDs.
const bundleRequests = z.strictObject({
  skillRequests: microAppBundleSchema.shape.skillRequests,
  pluginRequests: microAppBundleSchema.shape.pluginRequests,
  connectorRequests: microAppBundleSchema.shape.connectorRequests,
});

async function companyBundle(companyId: string, auth: Express.Request["auth"], body: unknown) {
  await requireMemberCompany(companyId, auth!);
  const snapshot = await exportCompanyToTemplate(companyId, auth!.tenantId);
  try {
    const { connectorRequests, ...components } = bundleRequests.parse(body);
    const projected = toMicroAppBundle(snapshot, { version: MICRO_APP_VERSION }, components);
    // Reject ambiguous duplicate providers instead of overwriting template scopes.
    const manifest = microAppBundleSchema.parse({
      ...projected, connectorRequests: [...projected.connectorRequests, ...connectorRequests],
    });
    return { manifest, snapshot };
  } catch (error) {
    if (error instanceof ZodError) throw new AppError(400, "Invalid micro-app requests");
    throw error;
  }
}

// EK3-06 (SIGNED_BUNDLES, off): the same package as one signed text, and the only way to apply one.
const signedOnly: RequestHandler<any, any, any, any> = (_req, _res, next) => next(signedBundlesEnabled() ? undefined : new AppError(404, "Not found"));

const bundleLimiter: RequestHandler<any, any, any, any> = rateLimit({ windowMs: 60_000, maxRequests: 30, keyPrefix: "rl:signed-bundle", identify: req => req.auth?.userId });

exportRouter.post("/micro-app/apply", signedOnly, bundleLimiter, requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const { tenantId, userId, role } = req.auth!;
    res.status(201).set("Cache-Control", "private, no-store").json(await applyBundle({ tenantId, userId, role }, req.body));
  } catch (error) { next(error); }
});

exportRouter.post("/:companyId/micro-app/signed", signedOnly, bundleLimiter, async (req, res, next) => {
  try {
    const { companyId } = req.params;
    const { tenantId, userId } = req.auth!;
    const { manifest, snapshot } = await companyBundle(companyId, req.auth, req.body);
    const signed = signBundle(manifest, snapshot);
    await prisma.activityLog.create({
      data: {
        tenantId, actor: userId, action: "company.export", resource: "company",
        resourceId: companyId, details: { format: "micro-app", schemaVersion: "2", signed: true },
      },
    });
    res.set("Cache-Control", "private, no-store").json(signed);
  } catch (error) { next(error); }
});

exportRouter.post("/:companyId/micro-app", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const { companyId } = req.params;
    const { tenantId, userId } = req.auth!;
    const { manifest } = await companyBundle(companyId, req.auth, req.body);
    const download = JSON.stringify(manifest);
    if (Buffer.byteLength(download) > 256 * 1024) throw new AppError(413, "Manifest exceeds CLI size limit");
    await prisma.activityLog.create({
      data: {
        tenantId, actor: userId, action: "company.export", resource: "company",
        resourceId: companyId, details: { format: "micro-app", schemaVersion: "2" },
      },
    });
    res.attachment("manifest.json").send(download);
  } catch (error) { next(error); }
});

// EKP-10 (FULL_DATA_EXPORT, off): the results, memory and contacts of a company, for its owner (company-data.md).
const dataOnly: RequestHandler<any, any, any, any> = (_req, _res, next) => next(fullDataExportEnabled() ? undefined : new AppError(404, "Not found"));
const byPerson = (req: { auth?: { tenantId: string; userId: string } }) => req.auth && `${req.auth.tenantId}:${req.auth.userId}`;
const dataStarts: RequestHandler<any, any, any, any> = rateLimit({ windowMs: 60 * 60_000, maxRequests: 5, keyPrefix: "rl:auth:company-data", identify: byPerson });
const dataPages: RequestHandler<any, any, any, any> = rateLimit({ windowMs: 60_000, maxRequests: 120, keyPrefix: "rl:auth:company-data-page", identify: byPerson });

exportRouter.get("/:companyId/data", dataOnly, requirePermission("company:export-data"), async (req, res, next) => {
  try {
    await requireMemberCompany(req.params.companyId, req.auth!);
    res.set("Cache-Control", "private, no-store").json({ available: true });
  } catch (error) { next(error); }
});

exportRouter.post("/:companyId/data", dataOnly, requirePermission("company:export-data"), dataStarts, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    const { companyId } = req.params;
    const page = await companyDataPage({ tenantId, userId }, companyId);
    await prisma.activityLog.create({
      data: { tenantId, actor: userId, action: "company.data_export", resource: "company", resourceId: companyId },
    });
    res.set("Cache-Control", "private, no-store").json(page);
  } catch (error) { next(error); }
});

// The cursor stays in the body: a query string ends up in the browser history and in access logs.
const dataCursor = z.strictObject({ cursor: z.string().min(1).max(MAX_EXPORT_CURSOR_LENGTH) });
exportRouter.post("/:companyId/data/page", dataOnly, requirePermission("company:export-data"), dataPages, async (req, res, next) => {
  try {
    const parsed = dataCursor.safeParse(req.body);
    if (!parsed.success) throw new AppError(400, "Invalid or expired export cursor");
    const { tenantId, userId } = req.auth!;
    res.set("Cache-Control", "private, no-store").json(await companyDataPage({ tenantId, userId }, req.params.companyId, parsed.data.cursor));
  } catch (error) { next(error); }
});

// Keep destination-specific permissions out of the portable download.
exportRouter.post("/:companyId/micro-app/policy", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await previewBundleTool(req.auth!, req.params.companyId, req.body));
  } catch (error) { next(error); }
});
