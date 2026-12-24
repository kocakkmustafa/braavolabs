import { requireMemberCompany } from "../../lib/company-scope";
import { decodeTeamFile, encodeTeamFile } from "./team-file";
/**
 * Template marketplace router.
 *
 * Mirrors the connector marketplace shape (Feature 8) so the UI can
 * lean on shared list / detail / install patterns. The big
 * difference: templates carry executable structure (pipelines +
 * agents) rather than tool bindings, so the install
 * endpoint runs a transactional materialise rather than a creds
 * write.
 */

import { portableSnapshot, portablePrimitives } from "./portable-snapshot";
import { Router } from "express";
import { z } from "zod";
import { requirePermission } from "../../middleware/require-permission";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { prisma } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { guardAgentTools } from "../agent/tool-policy";
import {
  exportCompanyToTemplate,
  materialiseTemplate,
  assertSnapshotPublishable,
  installTemplate,
  listPublicTemplates,
  rateTemplate,
} from "./templates.service";
import { capturePlaybook, captureSchema, listPlaybooks, listPlaybooksSchema, playbookCaptureEnabled } from "./playbook";
import { signedRunProvenance } from "./playbook-provenance";

export const templatesRouter = Router();

// ── Public catalog ────────────────────────────────────────

templatesRouter.get("/", systemScope("route:templates-public"), async (req, res, next) => {
  try {
    const page = await listPublicTemplates(req.query);
    // Body stays a bare array (backwards compatible); the next page token
    // travels in a header so existing consumers are not broken.
    if (page.nextCursor) res.setHeader("X-Next-Cursor", page.nextCursor);
    // Legacy mode cut at LEGACY_LIST_HARD_MAX rows: signal it (page via sort=newest).
    if (page.truncated) res.setHeader("X-Truncated", "true");
    res.json(page.items);
  } catch (err) { next(err); }
});


// ── Tenant surfaces ────────────────────────────────────────

const tenantRouter = Router();
// Auth is applied PER ROUTE, not as a pathless `tenantRouter.use(authMiddleware)`.
// This router is mounted ahead of the public `GET /:slug` (see below), so a
// router-level guard would 401 every public template lookup on its way past.
// Same reasoning as the per-route systemScope markers (BR-P0-004).

// Tenant-wide library and reviews use the same ADMIN+ gate as marketplace
// connectors. CompanyMember does not grant tenant-wide publishing authority.
const manageLibrary = requirePermission("marketplace:connector-manage");

tenantRouter.post("/file/export", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const { sourceCompanyId } = z.object({ sourceCompanyId: z.string().min(1).max(200) }).strict().parse(req.body);
    await requireMemberCompany(sourceCompanyId, req.auth!);
    const snapshot = await exportCompanyToTemplate(sourceCompanyId, req.auth!.tenantId, "file");
    assertSnapshotPublishable(snapshot);
    res.set("Cache-Control", "no-store").json({ file: encodeTeamFile(snapshot) });
  } catch (err) { next(err); }
});

tenantRouter.post("/file/import", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const { file } = z.object({ file: z.string(), confirm: z.literal(true) }).strict().parse(req.body);
    const snapshot = decodeTeamFile(file);
    assertSnapshotPublishable(snapshot);
    const { tenantId, userId, role } = req.auth!;
    const draft = await materialiseTemplate(null, tenantId, snapshot, {}, userId, { role });
    res.status(201).json({ ...draft, status: "DRAFT" });
  } catch (err) { next(err); }
});

// EK1-08: save one successful, authorized run as a frozen playbook in its own workspace (flag PLAYBOOK_CAPTURE, off by default).
// Owner-or-admin and every eligibility rule are checked in capturePlaybook; see playbook.md.
tenantRouter.post("/playbooks/from-run", authMiddleware, async (req, res, next) => {
  try {
    if (!playbookCaptureEnabled()) throw new AppError(404, "Not found");
    const body = captureSchema.parse(req.body);
    const { tenantId, userId, role } = req.auth!;
    const playbook = await capturePlaybook({ tenantId, userId, role }, body);
    res.status(201).set("Cache-Control", "no-store").json(playbook);
  } catch (err) { next(err); }
});

// EK1-08: the caller's playbooks. With the flag off the path stays what it was, a template lookup by slug.
tenantRouter.get("/playbooks", (_req, _res, next) => next(playbookCaptureEnabled() ? undefined : "route"), authMiddleware, async (req, res, next) => {
  try {
    const { tenantId, userId } = req.auth!;
    res.set("Cache-Control", "no-store").json(await listPlaybooks({ tenantId, userId }, listPlaybooksSchema.parse(req.query)));
  } catch (err) { next(err); }
});

// MAL-12: the platform's signed statement about the run behind a playbook; see playbook-provenance.md. Same flag as capture.
tenantRouter.get("/playbooks/:id/provenance", authMiddleware, async (req, res, next) => {
  try {
    if (!playbookCaptureEnabled()) throw new AppError(404, "Not found");
    const { tenantId, userId } = req.auth!;
    res.set("Cache-Control", "no-store").json(await signedRunProvenance({ tenantId, userId }, req.params.id));
  } catch (err) { next(err); }
});

tenantRouter.get("/my-installs", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const installs = await prisma.templateInstall.findMany({
      where: { tenantId: req.auth!.tenantId },
      include: { template: { select: { slug: true, name: true, vendor: true, iconUrl: true } } },
      orderBy: { createdAt: "desc" },
    });
    res.json(installs);
  } catch (err) { next(err); }
});

const installSchema = z.object({ companyNameOverride: z.string().min(1).max(120).optional() });

tenantRouter.post("/:slug/install", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const body = installSchema.parse(req.body);
    const t = await prisma.companyTemplate.findUnique({ where: { slug: req.params.slug } });
    if (!t) throw new AppError(404, "Template not found");
    const result = await installTemplate(t.id, req.auth!.tenantId, body, req.auth!.userId, { role: req.auth!.role });
    res.status(201).json(result);
  } catch (err) { next(err); }
});

// There is no server-owned template checkout or payment verification yet.
// Never turn an untrusted paymentIntentId into a paid install record.
tenantRouter.post("/:slug/install-paid", authMiddleware, (_req, _res, next) => {
  next(new AppError(503, "Paid template installation is unavailable until verified checkout is implemented."));
});

const rateSchema = z.object({
  rating: z.number().int().min(1).max(5),
  review: z.string().max(2000).optional(),
});

tenantRouter.post("/:slug/rate", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const body = rateSchema.parse(req.body);
    const t = await prisma.companyTemplate.findUnique({ where: { slug: req.params.slug } });
    if (!t) throw new AppError(404, "Template not found");
    if ((t.visibility === "PRIVATE" && t.publisherTenantId !== req.auth!.tenantId) ||
        (t.visibility === "PUBLIC" && !t.isApproved)) throw new AppError(404, "Template not found");
    await rateTemplate(t.id, req.auth!.tenantId, body.rating, body.review);
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ── Publish flow ──────────────────────────────────────────

const publishSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/),
  name: z.string().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).default("1.0.0"),
  vendor: z.string().min(1).max(120),
  description: z.string().min(1).max(4000),
  iconUrl: z.string().url().max(500).optional(),
  screenshotUrls: z.array(z.string().url().max(500)).max(5).default([]),
  // The company this template freezes. Must belong to the publisher
  // tenant.
  sourceCompanyId: z.string().min(1),
  pricing: z.enum(["FREE", "PAID"]).default("FREE"),
  priceUsd: z.number().min(1).max(10_000).optional(),
  visibility: z.enum(["PUBLIC", "UNLISTED", "PRIVATE"]).default("PRIVATE"),
});

tenantRouter.post("/publish", authMiddleware, manageLibrary, async (req, res, next) => {
  try {
    const body = publishSchema.parse(req.body);
    if (body.pricing === "PAID" && !body.priceUsd) {
      throw new AppError(400, "PAID templates require priceUsd");
    }
    await requireMemberCompany(body.sourceCompanyId, req.auth!);
    const snapshot = await exportCompanyToTemplate(body.sourceCompanyId, req.auth!.tenantId);
    assertSnapshotPublishable(snapshot); // BRA-111b
    // BRA-217: a template other tenants install must not carry a tool the publisher may not assign (publisher role
    // and plan; every name counts as newly added). The installer is checked again at install time.
    for (const agentSnapshot of snapshot.agents) {
      await guardAgentTools({
        tenantId: req.auth!.tenantId, role: req.auth!.role, requested: agentSnapshot.tools ?? [], previous: [], where: "template.publish",
      });
    }
    const existing = await prisma.companyTemplate.findUnique({ where: { slug: body.slug } });
    if (existing && existing.publisherTenantId !== req.auth!.tenantId) {
      throw new AppError(409, "Template slug already taken by another publisher");
    }
    const { sourceCompanyId: _source, ...metadata } = body;
    const data = {
      ...metadata,
      snapshot: snapshot as any,
      primitives: snapshot.primitives as any,
      // Even an unchanged version can replace the entire snapshot.
      isApproved: body.visibility !== "PUBLIC",
    };
    const publisherTenantId = req.auth!.tenantId;
    const t = await (existing
      ? prisma.companyTemplate.update({
          where: { id: existing.id, slug: body.slug, publisherTenantId, updatedAt: existing.updatedAt },
          data: { ...data, updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1)) },
        })
      : prisma.companyTemplate.create({ data: { ...data, publisherTenantId } })
    ).catch((err) => {
      // A concurrent create must never become another publisher's update.
      if (err.code === "P2002" || err.code === "P2025") {
        throw new AppError(409, "Template changed, refresh before publishing");
      }
      throw err;
    });
    res.json({
      id: t.id,
      slug: t.slug,
      version: t.version,
      isApproved: t.isApproved,
      pendingReview: !t.isApproved && t.visibility === "PUBLIC",
    });
  } catch (err) { next(err); }
});

// Admin approval gate, env-listed admin emails (same approach as the
// connector marketplace).
async function requireModerator(userId: string) {
  const adminEmails = (process.env.MARKETPLACE_ADMIN_EMAILS ?? "")
    .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const me = await prisma.user.findUnique({ where: { id: userId }, select: { email: true, emailVerifiedAt: true } });
  if (!me?.emailVerifiedAt || !adminEmails.includes(me.email.toLowerCase())) {
    throw new AppError(403, "Template moderation is restricted to platform admins");
  }
}

tenantRouter.get("/:slug/review", authMiddleware, async (req, res, next) => {
  try {
    await requireModerator(req.auth!.userId);
    const pending = await prisma.companyTemplate.findUnique({
      where: {
        slug: req.params.slug, visibility: "PUBLIC", isApproved: false,
        publisherTenantId: { not: req.auth!.tenantId },
      },
    });
    if (!pending) throw new AppError(404, "Template not found");
    res.setHeader("Cache-Control", "no-store");
    // Older moderators parse the nested snapshot strictly but allow envelope metadata.
    const detail = publicDetail(pending);
    const { schemaVersion: snapshotSchemaVersion, ...snapshot } = detail.snapshot;
    res.json({ ...detail, snapshotSchemaVersion, snapshot });
  } catch (err) { next(err); }
});

tenantRouter.post("/:slug/approve", authMiddleware, async (req, res, next) => {
  try {
    await requireModerator(req.auth!.userId);
    // Compare the reviewed revision, not just a reusable catalog slug.
    const reviewed = z.object({ id: z.string().min(1), updatedAt: z.string().datetime() }).parse(req.body);
    const where = {
      id: reviewed.id, slug: req.params.slug, updatedAt: new Date(reviewed.updatedAt),
      visibility: "PUBLIC" as const, isApproved: false,
      publisherTenantId: { not: req.auth!.tenantId },
    };
    // A direct approval may bypass the preview. Validate the same revision we write.
    const pending = await prisma.companyTemplate.findUnique({ where, select: { snapshot: true } });
    if (!pending) throw new AppError(409, "Template is not eligible for this review");
    portableSnapshot(pending.snapshot);
    const result = await prisma.companyTemplate.updateMany({
      where,
      data: { isApproved: true },
    });
    if (!result.count) throw new AppError(409, "Template is not eligible for this review");
    res.json({ success: true });
  } catch (err) { next(err); }
});

templatesRouter.use(tenantRouter);

// ── Public template detail — registered LAST, deliberately ──────────────────
//
// `GET /:slug` matches any single segment, so wherever it sits, every literal
// sibling route with the same verb and segment count registered AFTER it
// becomes unreachable. `GET /marketplace/templates/my-installs` was answering
// 404 "Template not found" instead of reaching its handler for exactly this
// reason. Keeping the catch-all last is what makes the literal routes above
// win. Same shadowing class as the index.ts mount-order rule, one level down.
templatesRouter.get("/:slug", systemScope("route:templates-public"), async (req, res, next) => {
  try {
    const t = await prisma.companyTemplate.findUnique({ where: { slug: req.params.slug } });
    if (!t) throw new AppError(404, "Template not found");
    if (t.visibility !== "PUBLIC" || !t.isApproved) throw new AppError(404, "Template not found");
    const ratings = await prisma.templateRating.findMany({
      where: { templateId: t.id, review: { not: null } },
      orderBy: { createdAt: "desc" },
      take: 10,
      select: { rating: true, review: true, createdAt: true },
    });
    res.json({ ...publicDetail(t), recentRatings: ratings });
  } catch (err) { next(err); }
});

function publicDetail(t: NonNullable<Awaited<ReturnType<typeof prisma.companyTemplate.findUnique>>>) {
  const { publisherTenantId: _publisher, ...detail } = t;
  return { ...detail, primitives: portablePrimitives(t.primitives), snapshot: portableSnapshot(t.snapshot) };
}
