/**
 * Connector marketplace router.
 *
 * Public surfaces:
 *   GET  /marketplace/connectors            catalog list (visibility=PUBLIC + approved)
 *   GET  /marketplace/connectors/:slug      detail
 *
 * Tenant surfaces (auth required):
 *   GET    /marketplace/installed            list this tenant's installs
 *   POST   /marketplace/connectors/:slug/install   { credentials, spendCapUsd? }
 *   POST   /marketplace/connectors/:slug/refresh   re-fetch the live manifest
 *   POST   /marketplace/connectors/:slug/revoke    destroy credentials + disable
 *   POST   /marketplace/connectors/:slug/uninstall
 *   GET    /marketplace/free-marks           what each install costs (ADMIN, FREE_CONNECTOR_MARK)
 *   PUT    /marketplace/free-marks/:id       { markedFree, accountRevision }
 *
 * Publisher surfaces (auth + ADMIN, marketplace:connector-manage):
 *   POST   /marketplace/publish              upsert a connector (own tenant)
 *   PATCH  /marketplace/connectors/:slug     update metadata (publisher only)
 *
 * Admin surfaces (auth + isAdmin):
 *   POST   /marketplace/connectors/:slug/approve
 *   POST   /marketplace/connectors/:slug/unapprove
 */

import { Router } from "express";
import { z } from "zod";
import { authMiddleware } from "../../middleware/auth";
import { requirePermission } from "../../middleware/require-permission";
import { systemScope } from "../../middleware/system-scope";
import { prisma } from "../../lib/db";
import { isPlatformAdmin } from "../../lib/platform-admin";
import { encrypt, decrypt } from "../../lib/encryption";
import { AppError } from "../../middleware/error";
import { planLimitHint } from "../../lib/subscription-copy";
import { logger } from "../../lib/logger";
import { assertSafeExternalUrl, SsrfError } from "../../lib/ssrf";
import { listTools, type McpTool } from "../../lib/mcp";
import { connectorManifestSchema } from "@ai-company-os/connector-sdk";
import { signManifest, verifyManifest, isSignedManifest, carryDeclaredCapabilities } from "./manifest-signature";
import { randomUUID } from "node:crypto";
import { connectorAad, refreshInstall, revokeInstall, uninstallInstall, audienceOf, toInstalledView } from "./connector-lifecycle";
import { readConnectorSpend } from "./connector-spend-store";
import { readFreeMarks, setFreeMark } from "./free-mark";
import { firstOffSiteCredentialUrl } from "./same-site";
import { claimQuota } from "../billing/metering";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { PLAN_LIMITS } from "@ai-company-os/core";
import type { Plan } from "@ai-company-os/core";

export const marketplaceRouter = Router();

// ── Public catalog ────────────────────────────────────────

marketplaceRouter.get("/connectors", systemScope("route:marketplace-public"), async (req, res, next) => {
  try {
    const q = (req.query.q as string | undefined)?.trim();
    const where: any = { visibility: "PUBLIC", isApproved: true };
    if (q) where.OR = [{ name: { contains: q, mode: "insensitive" } }, { slug: { contains: q, mode: "insensitive" } }];
    const list = await prisma.connector.findMany({
      where,
      orderBy: [{ installCount: "desc" }, { name: "asc" }],
      select: {
        id: true,
        slug: true,
        name: true,
        version: true,
        vendor: true,
        description: true,
        iconUrl: true,
        documentationUrl: true,
        authMethod: true,
        installCount: true,
        toolsManifest: true,
      },
    });
    res.json(list);
  } catch (err) { next(err); }
});

marketplaceRouter.get("/connectors/:slug", systemScope("route:marketplace-public"), async (req, res, next) => {
  try {
    const slug = req.params.slug;
    const c = await prisma.connector.findUnique({ where: { slug } });
    if (!c) throw new AppError(404, "Connector not found");
    if (c.visibility !== "PUBLIC" || !c.isApproved) {
      // Hide unapproved from public; the publisher tenant sees the
      // detail via /tenant/installed/.../draft path instead.
      throw new AppError(404, "Connector not found");
    }
    res.json({
      id: c.id,
      slug: c.slug,
      name: c.name,
      version: c.version,
      vendor: c.vendor,
      description: c.description,
      iconUrl: c.iconUrl,
      documentationUrl: c.documentationUrl,
      authMethod: c.authMethod,
      authSchema: c.authSchema,
      installCount: c.installCount,
      toolsManifest: c.toolsManifest,
      manifestSignature: c.manifestSignature,
    });
  } catch (err) { next(err); }
});

// ── Tenant surfaces (auth) ────────────────────────────────

const tenantRouter = Router();
tenantRouter.use(authMiddleware);

// Profile clients use a separate path so older servers cannot silently target default.
tenantRouter.post("/profiles/:slug/:action", (req, _res, next) => {
  if (!req.body?.profile || (req.params.action === "install" ? req.body.profile === "default" : !req.body.installationId || !req.body.accountRevision)) {
    return next(new AppError(400, "Explicit connector profile required"));
  }
  next();
});

tenantRouter.get("/tool-authority", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const { readToolAuthority } = await import("./tool-authority");
    res.json(await readToolAuthority(req.auth!, req.query));
  } catch (error) { next(error); }
});

// EK2-03: ordered rules on the server's current policy epoch (ORDERED_RULES_READ, OFF).
tenantRouter.get("/tool-authority/ordered", async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    const { readOrderedVerdict } = await import("../approval/ordered-verdict");
    res.json(await readOrderedVerdict(req.auth!, req.query));
  } catch (error) { next(error); }
});

for (const method of ["get", "put"] as const) {
  tenantRouter[method]("/tool-preference", requirePermission("marketplace:connector-manage"), async (req, res, next) => {
    try {
      res.set("Cache-Control", "private, no-store");
      const { toolPreference } = await import("./tool-authority");
      res.json(await toolPreference(req.auth!, method === "put" ? req.body : req.query, method === "put"));
    } catch (error) { next(error); }
  });
}

const profile = z.string().regex(/^[a-z][a-z0-9-]{0,23}$/).default("default");
const selection = z.strictObject({ profile, accountRevision: z.string().min(1).optional(), installationId: z.string().min(1).optional() })
  .refine(value => value.profile === "default" || !!value.installationId);

const installSchema = z.strictObject({
  profile,
  credentials: z.record(z.string(), z.string()).default({}),
  spendCapUsd: z.number().min(0.01).max(10_000).nullable().optional(),
  // Allowed remote tool names; empty/omitted = unrestricted (legacy).
  scopes: z.array(z.string().min(1).max(120)).max(200).optional(),
});

tenantRouter.get("/installed", async (req, res, next) => {
  try {
    const installs = await prisma.tenantConnector.findMany({
      where: { tenantId: req.auth!.tenantId },
      include: {
        connector: {
          select: {
            id: true,
            slug: true,
            name: true,
            vendor: true,
            version: true,
            iconUrl: true,
            description: true,
            authMethod: true,
          },
        },
      },
      orderBy: { createdAt: "desc" },
    });
    const spend = await readConnectorSpend(req.auth!.tenantId, installs.map(i => i.id));
    res.json(installs.map(install => ({ ...toInstalledView(install), spendUsd: spend.get(install.id) ?? null })));
  } catch (err) { next(err); }
});

tenantRouter.post(["/connectors/:slug/install", "/profiles/:slug/install"], requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const body = installSchema.parse(req.body);
    const connector = await prisma.connector.findUnique({ where: { slug: req.params.slug } });
    if (!connector) throw new AppError(404, "Connector not found");
    // PRIVATE connectors can only be installed by their publisher
    // tenant; UNLISTED can be installed by anyone who knows the
    // slug; PUBLIC requires approval (which the catalog enforces).
    if (connector.visibility === "PRIVATE" && connector.publisherTenantId !== req.auth!.tenantId) {
      throw new AppError(404, "Connector not found");
    }
    if (connector.visibility === "PUBLIC" && !connector.isApproved) {
      throw new AppError(404, "Connector not found");
    }

    // BRA-P1-02a-2: a tokenUrl outside the connector's own domain would receive the
    // refresh token / clientSecret at refresh time. Reject at registration (no credential in the message).
    const offSite = firstOffSiteCredentialUrl(body.credentials, connector.mcpServerUrl);
    if (offSite) {
      throw new AppError(400, `${offSite} bağlayıcının alanıyla (alan adı veya alt alanı) eşleşmeli`);
    }

    const credsBlob = JSON.stringify(body.credentials);
    const encryptedCredentials = encrypt(credsBlob, connectorAad(req.auth!.tenantId, connector.id, body.profile));

    // Probe the MCP server with the supplied credentials before
    // committing — fail-fast on a bad API key rather than letting
    // the agent discover it mid-run.
    let manifest: unknown = connector.toolsManifest;
    let probedTools: McpTool[] | null = null;
    try {
      probedTools = carryDeclaredCapabilities(
        connector.toolsManifest,
        await listTools(connector.mcpServerUrl, connector.authMethod, body.credentials),
      );
      manifest = probedTools as any;
    } catch (err) {
      // Cleartext-with-credentials and a malformed connector header are hard, deliberate
      // fail-fast refusals (the same credential would fail on every call), not probe hiccups.
      if (err instanceof AppError && err.statusCode === 400 && err.message === "Bağlayıcı başlığı geçersiz") {
        throw err;
      }
      if (err instanceof AppError && err.statusCode === 400 && /HTTPS is required/.test(err.message)) {
        throw new AppError(400, "Bağlayıcı URL'si HTTPS olmalı: kimlik bilgisi düz metin gönderilemez. Bağlayıcı sahibi URL'yi https'e çevirmeli.");
      }
      logger.warn(
        { slug: connector.slug, tenantId: req.auth!.tenantId },
        "Connector probe failed during install — caching publish-time manifest instead",
      );
    }

    // ── Manifest HMAC verification (E5/T5) ───────────────────────
    // When the connector carries a signature AND we got a live tool set,
    // verify the live surface matches what the publisher signed. A mismatch
    // means the MCP server's tool set was swapped after publish — reject the
    // install rather than caching a tampered manifest. Legacy/unsigned
    // connectors (no HMAC signature) skip verification for back-compat, and a
    // probe failure falls back to the already-signed publish-time manifest.
    if (probedTools && isSignedManifest(connector.manifestSignature)) {
      const ok = verifyManifest(connector.publisherTenantId ?? "", connector.manifestSignature, {
        slug: connector.slug,
        version: connector.version,
        tools: probedTools,
      });
      if (!ok) {
        throw new AppError(
          409,
          "Connector manifest signature mismatch — the live tool set does not match the signed manifest. " +
            "This connector may have been tampered with; install refused.",
        );
      }
    }

    const data = {
        profile: body.profile,
        tenantId: req.auth!.tenantId,
        connectorId: connector.id,
        encryptedCredentials,
        cachedToolsManifest: manifest as any,
        cachedAt: new Date(),
        spendCapUsd: body.spendCapUsd ?? null,
        scopes: body.scopes ?? [],
        audience: audienceOf(connector.mcpServerUrl),
    };
    // Named profiles never silently replace an account behind an existing grant.
    const install = body.profile !== "default"
      ? await prisma.tenantConnector.create({ data }).catch(error => {
          if (error.code === "P2002") throw new AppError(409, "Profile already exists");
          throw error;
        })
      : await prisma.tenantConnector.upsert({
      where: { tenantId_connectorId_profile: { tenantId: data.tenantId, connectorId: connector.id, profile: body.profile } },
      create: data,
      update: {
        accountRevision: randomUUID(),
        encryptedCredentials,
        cachedToolsManifest: manifest as any,
        cachedAt: new Date(),
        spendCapUsd: body.spendCapUsd ?? null,
        // Other credentials can belong to an account that is billed: an administrator marks it again.
        markedFree: false,
        // Re-install keeps the existing scopes unless the body sets them.
        ...(body.scopes !== undefined ? { scopes: body.scopes } : {}),
        audience: audienceOf(connector.mcpServerUrl),
        revokedAt: null,
        isEnabled: true,
      },
    });
    await prisma.connector.update({
      where: { id: connector.id },
      data: { installCount: { increment: 1 } },
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "marketplace.install",
        resource: "tenant_connector",
        resourceId: install.id,
        details: { slug: connector.slug, version: connector.version },
      },
    });
    res.json({ profile: body.profile, id: install.id, slug: connector.slug, version: connector.version });
  } catch (err) { next(err); }
});

tenantRouter.get("/free-marks", requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    res.set("Cache-Control", "private, no-store");
    res.json(await readFreeMarks(req.auth!.tenantId));
  } catch (err) { next(err); }
});

tenantRouter.put("/free-marks/:id", requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    await setFreeMark(req.auth!, req.params.id, req.body);
    res.json({ success: true });
  } catch (err) { next(err); }
});

tenantRouter.post(["/connectors/:slug/refresh", "/profiles/:slug/refresh"], requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const { toolCount } = await refreshInstall(req.auth!.tenantId, req.params.slug, selection.parse(req.body ?? {}));
    res.json({ success: true, toolCount });
  } catch (err) { next(err); }
});

tenantRouter.post(["/connectors/:slug/revoke", "/profiles/:slug/revoke"], requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const { revokedAt } = await revokeInstall(req.auth!.tenantId, req.auth!.userId, req.params.slug, selection.parse(req.body ?? {}));
    res.json({ success: true, revokedAt });
  } catch (err) { next(err); }
});

tenantRouter.post(["/connectors/:slug/uninstall", "/profiles/:slug/uninstall"], requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    await uninstallInstall(req.auth!.tenantId, req.auth!.userId, req.params.slug, selection.parse(req.body ?? {}));
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ── Publisher surface ─────────────────────────────────────

const publishSchema = z.object({
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,60}[a-z0-9]$/),
  name: z.string().min(1).max(120),
  version: z.string().regex(/^\d+\.\d+\.\d+$/).default("1.0.0"),
  vendor: z.string().min(1).max(120),
  description: z.string().min(1).max(2000),
  iconUrl: z.string().url().max(500).optional(),
  documentationUrl: z.string().url().max(500).optional(),
  mcpServerUrl: z.string().url().max(500),
  authMethod: z.enum(["NONE", "API_KEY", "OAUTH2", "BASIC", "CUSTOM"]).default("NONE"),
  authSchema: z.record(z.string(), z.unknown()).default({}),
  visibility: z.enum(["PUBLIC", "UNLISTED", "PRIVATE"]).default("PRIVATE"),
  // Publisher-declared tool surface. Optional — when omitted the publish-time
  // MCP probe supplies the tool list. Either way the SERVER signs it (the
  // publisher can NOT supply their own `manifestSignature`; a self-signed
  // digest would defeat the integrity check).
  tools: z
    .array(
      z.object({
        name: z.string().min(1).max(80),
        description: z.string().max(1000).optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional(),
        riskHint: z.enum(["low", "medium", "high", "money"]).optional(),
        capability: z.enum(["read", "write", "deploy", "merge", "destructive"]).optional(),
      }),
    )
    .max(200)
    .optional(),
});

// Connectors publishing is gated by plan connected-automation limits. FREE
// tenants may not publish at all; the rest are capped by
// maxConnectedAutomations (the same lever that bounds importer connections).
// A platform admin bypasses the gate entirely.
function publishLimitForPlan(plan: Plan): number {
  return PLAN_LIMITS[plan]?.maxConnectedAutomations ?? 0;
}

tenantRouter.post("/publish", requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const body = publishSchema.parse(req.body);
    const tenantId = req.auth!.tenantId;

    // Full manifest validation FAIL-CLOSED. The Zod publishSchema already
    // constrained the individual fields, but running the SDK's
    // connectorManifestSchema here is the single source of truth so a
    // publish body and a `createConnector(...)` manifest validate identically.
    const manifestCheck = connectorManifestSchema.safeParse({
      slug: body.slug,
      name: body.name,
      version: body.version,
      vendor: body.vendor,
      description: body.description,
      iconUrl: body.iconUrl,
      documentationUrl: body.documentationUrl,
      mcpServerUrl: body.mcpServerUrl,
      authMethod: body.authMethod,
      visibility: body.visibility,
      tools: body.tools ?? [],
    });
    if (!manifestCheck.success) {
      const detail = manifestCheck.error.issues
        .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
        .join("; ");
      throw new AppError(400, `Invalid connector manifest: ${detail}`);
    }

    // SSRF guard on the MCP server URL — same as every other tenant-
    // supplied URL across the platform.
    try {
      let hasQuery = false;
      try {
        hasQuery = new URL(body.mcpServerUrl).search !== "";
      } catch {
        /* assertSafeExternalUrl reports the invalid URL */
      }
      await assertSafeExternalUrl(body.mcpServerUrl, {
        requireHttps: body.authMethod !== "NONE" || hasQuery,
      });
    } catch (err) {
      if (err instanceof SsrfError) {
        throw new AppError(400, `mcpServerUrl rejected: ${err.message}`);
      }
      throw err;
    }
    // PUBLIC submissions land as is_approved=false; admin
    // approval flips the flag and surfaces them in the catalog.
    // UNLISTED / PRIVATE are usable immediately by anyone who
    // knows the slug or by the publishing tenant.
    const existing = await prisma.connector.findUnique({ where: { slug: body.slug } });
    if (existing && existing.publisherTenantId !== tenantId) {
      throw new AppError(409, "Connector slug already taken");
    }

    // ── Publish gate (E5/T6 — plan / quota / admin) ──────────────
    // Publishing was previously unbounded for any authenticated tenant.
    // Now it is gated: platform admins bypass; everyone else is bounded by
    // their plan's connected-automation allowance and a per-tenant publish
    // meter (claimQuota). A brand-new version of an EXISTING owned connector
    // is an update, not a new publish, so it doesn't re-consume the gate.
    const admin = await isPlatformAdmin(req.auth!);
    const isNewPublish = !existing;
    if (!admin && isNewPublish) {
      const tenant = await prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { plan: true },
      });
      const plan = await getEffectivePlan(tenantId, tenant?.plan);
      const limit = publishLimitForPlan(plan);
      if (limit === 0) {
        throw new AppError(
          403,
          `Your plan does not include publishing connectors.${planLimitHint(limit)}`,
        );
      }
      if (limit > 0) {
        const publishedCount = await prisma.connector.count({
          where: { publisherTenantId: tenantId },
        });
        if (publishedCount >= limit) {
          throw new AppError(
            403,
            `You have reached your plan's connector limit (${limit}). Unpublish a connector to publish another.`,
          );
        }
      }
      // Record a per-tenant publish in the billing meter for visibility.
      // NOTE: `connector_publishes` has no hard plan limit (limit=-1), so
      // claimQuota only increments the counter — in prod it never refuses, and
      // the 429 branch is defense-in-depth (kept harmless). The real cap is the
      // `publishedCount >= limit` check above, which is check-then-act: two
      // *concurrent* new publishes could marginally overshoot a tenant's OWN
      // cap. Acceptable for a low-frequency, admin-approved publish flow — a
      // transactional cap is a follow-up (would need a metered connector-
      // publish limit, i.e. a plans.ts change).
      const claim = await claimQuota(tenantId, "connector_publishes");
      if (!claim.claimed) {
        throw new AppError(429, "Connector publish quota exceeded for this billing period.");
      }
    }

    // Probe the manifest at publish time so the catalog listing shows the
    // live tool list. Prefer the publisher-DECLARED tool list when supplied
    // (that's the surface the publisher intends to sign); otherwise fall back
    // to a live probe. Failures degrade gracefully to an empty manifest.
    let toolsManifest: McpTool[] = [];
    if (body.tools && body.tools.length > 0) {
      toolsManifest = body.tools.map((t) => ({
        name: t.name,
        description: t.description ?? "",
        inputSchema: t.inputSchema ?? { type: "object", properties: {} },
        ...(t.capability ? { capability: t.capability } : {}),
      }));
    } else {
      try {
        toolsManifest = await listTools(body.mcpServerUrl, body.authMethod, {});
      } catch (err) {
        logger.warn({ err, slug: body.slug }, "Manifest probe failed at publish");
      }
    }

    // ── FULL HMAC signature (E5/T5) ──────────────────────────────
    // Sign the canonical tool surface with a key derived from the PUBLISHER's
    // tenant. Stored in manifestSignature; verified at install/refresh. The
    // publisher can never supply their own signature — a self-signed digest
    // would defeat the integrity check.
    const manifestSignature = signManifest(tenantId, {
      slug: body.slug,
      version: body.version,
      tools: toolsManifest,
    });

    // YENI-47: legacy installs have audience NULL. Bind them to the CURRENT (old)
    // origin before the connector row can be re-pointed, otherwise the first call
    // after a re-point would pin the NEW origin and send the stored credential there.
    if (existing) {
      await prisma.tenantConnector.updateMany({
        where: { connectorId: existing.id, audience: null },
        data: { audience: audienceOf(existing.mcpServerUrl) },
      });
    }

    const upserted = await prisma.connector.upsert({
      where: { slug: body.slug },
      create: {
        slug: body.slug,
        name: body.name,
        version: body.version,
        vendor: body.vendor,
        description: body.description,
        iconUrl: body.iconUrl,
        documentationUrl: body.documentationUrl,
        mcpServerUrl: body.mcpServerUrl,
        authMethod: body.authMethod,
        authSchema: body.authSchema as any,
        visibility: body.visibility,
        manifestSignature,
        toolsManifest: toolsManifest as any,
        publisherTenantId: tenantId,
        isApproved: body.visibility !== "PUBLIC",
      },
      update: {
        name: body.name,
        version: body.version,
        vendor: body.vendor,
        description: body.description,
        iconUrl: body.iconUrl,
        documentationUrl: body.documentationUrl,
        mcpServerUrl: body.mcpServerUrl,
        authMethod: body.authMethod,
        authSchema: body.authSchema as any,
        visibility: body.visibility,
        toolsManifest: toolsManifest as any,
        manifestSignature,
        // Updating an approved PUBLIC connector requires re-approval
        // to prevent a published-then-swapped malicious manifest.
        isApproved: body.visibility !== "PUBLIC" ? true : !!(existing?.isApproved && existing.version === body.version),
      },
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "marketplace.publish",
        resource: "connector",
        resourceId: upserted.id,
        details: { slug: upserted.slug, version: upserted.version, visibility: upserted.visibility },
      },
    });
    res.json({
      id: upserted.id,
      slug: upserted.slug,
      version: upserted.version,
      isApproved: upserted.isApproved,
      pendingReview: !upserted.isApproved && upserted.visibility === "PUBLIC",
    });
  } catch (err) { next(err); }
});

// ── Admin moderation (env-gated) ──────────────────────────

/** Throws 403 unless the caller is a platform admin (env-listed, verified email). A full
 * RBAC refactor is a follow-up; this keeps the moderation gate explicit and
 * bypassable only by the operator with shell access to .env. */
async function assertAdmin(auth: { userId: string; tenantId: string }): Promise<void> {
  if (!(await isPlatformAdmin(auth))) {
    throw new AppError(403, "Marketplace moderation is restricted to platform admins");
  }
}

tenantRouter.post("/connectors/:slug/approve", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    await prisma.connector.update({
      where: { slug: req.params.slug },
      data: { isApproved: true },
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "marketplace.approve",
        resource: "connector",
        resourceId: req.params.slug,
        details: { slug: req.params.slug },
      },
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /connectors/:slug/unapprove — admin only. Pulls a previously-approved
// connector back out of the public catalog (spam / policy violation / manifest
// concern). The header documented this route but the code never had it.
tenantRouter.post("/connectors/:slug/unapprove", async (req, res, next) => {
  try {
    await assertAdmin(req.auth!);
    const connector = await prisma.connector.findUnique({ where: { slug: req.params.slug } });
    if (!connector) throw new AppError(404, "Connector not found");
    await prisma.connector.update({
      where: { slug: req.params.slug },
      data: { isApproved: false },
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "marketplace.unapprove",
        resource: "connector",
        resourceId: connector.id,
        details: { slug: connector.slug },
      },
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// PATCH /connectors/:slug — publisher-only metadata update. Lets a publisher
// fix cosmetic fields (name, description, icon, docs URL) without a full
// re-publish. Deliberately NOT allowed to change mcpServerUrl / tools /
// visibility / version — those are the integrity-relevant fields that must go
// through the signed publish path (which re-signs + drops approval on a PUBLIC
// swap). This route never touches manifestSignature or isApproved.
const patchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  description: z.string().min(1).max(2000).optional(),
  iconUrl: z.string().url().max(500).nullable().optional(),
  documentationUrl: z.string().url().max(500).nullable().optional(),
});

tenantRouter.patch("/connectors/:slug", requirePermission("marketplace:connector-manage"), async (req, res, next) => {
  try {
    const body = patchSchema.parse(req.body);
    const connector = await prisma.connector.findUnique({ where: { slug: req.params.slug } });
    if (!connector) throw new AppError(404, "Connector not found");
    // Publisher-only: the connector must belong to the caller's tenant.
    if (connector.publisherTenantId !== req.auth!.tenantId) {
      throw new AppError(403, "Only the publishing tenant can update this connector");
    }
    // Build a data patch with only the fields that were supplied.
    const data: Record<string, unknown> = {};
    if (body.name !== undefined) data.name = body.name;
    if (body.description !== undefined) data.description = body.description;
    if (body.iconUrl !== undefined) data.iconUrl = body.iconUrl;
    if (body.documentationUrl !== undefined) data.documentationUrl = body.documentationUrl;
    if (Object.keys(data).length === 0) {
      throw new AppError(400, "No updatable fields supplied");
    }
    const updated = await prisma.connector.update({
      where: { slug: req.params.slug },
      data,
    });
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "marketplace.update",
        resource: "connector",
        resourceId: updated.id,
        details: { slug: updated.slug, fields: Object.keys(data) },
      },
    });
    res.json({ id: updated.id, slug: updated.slug });
  } catch (err) { next(err); }
});

// Mount the auth-protected surface on the same prefix so the catalog
// (public) and tenant routes share one base.
marketplaceRouter.use(tenantRouter);
