import { memberCompanyIds, requireMemberCompany } from "../../lib/company-scope";
import { requirePermission } from "../../middleware/require-permission";
/**
 * External-automation connections API.
 *
 * Connect an existing n8n / Make / Zapier instance so the poller mirrors its
 * executions into ExternalRun — the dashboard then shows native + external
 * runs together. Credentials are AES-256-GCM encrypted at rest with a
 * row-bound AAD; the plaintext key is never returned (PUBLIC_SELECT omits it).
 */
import { bindWebhook, usesWebhook, webhookAad, webhookId } from "./webhook";
import { Router } from "express";
import { z } from "zod";
import { PLAN_LIMITS } from "@ai-company-os/core";
import { authMiddleware } from "../../middleware/auth";
import { prisma, tenantTx } from "../../lib/db";
import { AppError } from "../../middleware/error";
import { planLimitHint } from "../../lib/subscription-copy";
import { encrypt } from "../../lib/encryption";
import { assertMakeUrl, assertPublicUrl, needsPinnedApproval } from "./adapters/types";
import { pollConnection, credentialsAad, validateConnectionCredentials } from "./poller";
import { capabilitiesFor, listExternalWorkflows, runControlAction } from "./control";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { connectionHealth, healthEnabled } from "./health";
import { outsideAskGrantRouter, revokeFlowCredentials } from "./outside-ask-routes";
import { holdTenant } from "../telegram/ownership";
import { outsideAsksEnabled } from "./outside-ask";
import { alreadyRetried, executionActions, personControlEnabled, personControls, reviewPersonControl, sendPersonControl } from "./person-control";
import { roleCan, type AppRole } from "../../lib/rbac";

export const externalRouter = Router();
// OTO-02: the credential with which an outside flow asks for approvals; signs in by itself (outside-ask-routes.ts).
externalRouter.use("/:id/asks", outsideAskGrantRouter);
externalRouter.use(authMiddleware);

// Never select encryptedCredentials — the plaintext key must never round-trip.
const PUBLIC_SELECT = {
  id: true,
  platform: true,
  label: true,
  baseUrl: true,
  companyId: true,
  pollIntervalSec: true,
  lateAfterSec: true,
  enabled: true,
  status: true,
  lastPolledAt: true,
  lastError: true,
  createdAt: true,
  updatedAt: true,
} as const;

const createSchema = z.object({
  platform: z.enum(["N8N", "MAKE", "ZAPIER", "GENERIC"]),
  label: z.string().min(1).max(120),
  baseUrl: z.string().url().max(500),
  apiKey: z.string().min(1).max(2000),
  companyId: z.string().min(1).optional(),
  pollIntervalSec: z.number().int().min(30).max(3600).optional(),
});

// POST /api/v1/external-connections — connect a platform
externalRouter.post("/", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const body = createSchema.parse(req.body);
    if (body.companyId) await requireMemberCompany(body.companyId, req.auth!);
    try {
      if (body.platform === "MAKE") await assertMakeUrl(body.baseUrl);
      else await assertPublicUrl(body.baseUrl);
    } catch (e) {
      throw new AppError(400, (e as Error).message);
    }

    // Resolve current ledger rights before validating or storing credentials.
    const tenant = await prisma.tenant.findUnique({
      where: { id: req.auth!.tenantId },
      select: { plan: true },
    });
    if (!tenant) throw new AppError(401, "Tenant not found");
    const plan = await getEffectivePlan(req.auth!.tenantId, tenant.plan);
    const limit = PLAN_LIMITS[plan].maxConnectedAutomations;
    if (limit !== -1) {
      const count = await prisma.externalConnection.count({ where: { tenantId: req.auth!.tenantId } });
      if (count >= limit) {
        throw new AppError(
          402,
          `Connected-automation limit reached for ${plan} plan (${limit}).${planLimitHint(limit)}`,
        );
      }
    }

    // Feature F3 — live validation before we commit the connection's health.
    // One real fetchExecutions with the submitted credential tells the user
    // immediately whether it works, instead of silently creating a dead row.
    // Never throws — the connection is still created either way.
    const validation = await validateConnectionCredentials({
      platform: body.platform,
      baseUrl: body.baseUrl,
      apiKey: body.apiKey,
    });

    // Create first to get the row id, then encrypt the key bound to it.
    const conn = await prisma.externalConnection.create({
      data: {
        tenantId: req.auth!.tenantId,
        platform: body.platform,
        label: body.label,
        baseUrl: body.baseUrl,
        companyId: body.companyId ?? null,
        pollIntervalSec: body.pollIntervalSec ?? 60,
        encryptedCredentials: "",
      },
    });
    const enc = encrypt(body.apiKey, credentialsAad(req.auth!.tenantId, conn.id));
    // Reflect the validation result on the existing status/lastError columns
    // (no migration needed — same fields the poller writes). Validated →
    // ACTIVE with lastPolledAt; failed → ERROR + lastError so the card shows
    // the reason. The poller will retry a failed connection on schedule.
    const updated = await prisma.externalConnection.update({
      where: { id: conn.id },
      data: {
        encryptedCredentials: enc,
        status: validation.validated ? "ACTIVE" : "ERROR",
        lastError: validation.validated ? null : validation.validationError ?? "Validation failed",
        ...(validation.validated ? { lastPolledAt: new Date() } : {}),
      },
      select: PUBLIC_SELECT,
    });

    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "external.connect",
        resource: "external_connection",
        resourceId: conn.id,
        details: {
          platform: body.platform,
          label: body.label,
          validated: validation.validated,
          recentRuns: validation.recentRuns,
        },
      },
    });

    // Return the connection plus the explicit validation outcome so the UI can
    // surface "Connected ✓ — N recent runs found" or "Couldn't reach it: …".
    res.status(201).json({
      ...updated,
      validated: validation.validated,
      validationError: validation.validationError,
      recentRuns: validation.recentRuns,
    });
  } catch (err) { next(err); }
});

// GET /api/v1/external-connections — list the tenant's connections
externalRouter.get("/", async (req, res, next) => {
  try {
    const conns = await prisma.externalConnection.findMany({
      where: { ...await connectionScope(req.auth!) },
      select: PUBLIC_SELECT,
      orderBy: { createdAt: "desc" },
    });
    // Attach the platform's honest control capabilities so the UI knows which
    // buttons (trigger / pause / stop) to render per connection.
    // `controls` is what this person can do here now; an action that is missing would be refused (OTO-03).
    res.json(conns.map((c) => ({ ...c, capabilities: capabilitiesFor(c.platform), controls: personControls(c, req.auth!.role), ...(outsideAsksEnabled() && roleCan(req.auth!.role as AppRole, "integration:credentials-manage") ? { asks: true } : {}) })));
  } catch (err) { next(err); }
});

const patchSchema = z.object({
  enabled: z.boolean().optional(),
  pollIntervalSec: z.number().int().min(30).max(3600).optional(),
  label: z.string().min(1).max(120).optional(),
  // OTO-01: own health delay threshold (5 min to 30 days); null = server default.
  // A display threshold, not control configuration: config_version does not move.
  lateAfterSec: z.number().int().min(300).max(2592000).nullable().optional(),
});

// PATCH /api/v1/external-connections/:id — toggle enabled / interval / label / health threshold
externalRouter.patch("/:id", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    const patch = patchSchema.parse(req.body);
    const mine = { id: conn.id, tenantId: req.auth!.tenantId };
    const updated = await tenantTx(async (tx) => {
      // Old value read in the same transaction as the write (audit "from"). When
      // the threshold is set, the write only lands if the row still holds the
      // value read (compare and set, tenant in every where); two edits at the
      // same moment cannot both claim the same old value, the loser reads again.
      let before = await tx.externalConnection.findUniqueOrThrow({ where: mine, select: { lateAfterSec: true } });
      if (patch.lateAfterSec !== undefined) {
        for (let attempt = 0; ; attempt++) {
          const { count } = await tx.externalConnection.updateMany({
            where: { ...mine, lateAfterSec: before.lateAfterSec }, data: patch,
          });
          if (count === 1) break;
          if (attempt >= 4) throw new AppError(409, "Connection changed, try again");
          before = await tx.externalConnection.findUniqueOrThrow({ where: mine, select: { lateAfterSec: true } });
        }
      } else {
        await tx.externalConnection.update({ where: mine, data: patch });
      }
      const row = await tx.externalConnection.findUniqueOrThrow({ where: mine, select: PUBLIC_SELECT });
      // OTO-01 c: a changed health threshold is audited (old and new value, nothing else).
      if (patch.lateAfterSec !== undefined && patch.lateAfterSec !== before.lateAfterSec) {
        await tx.activityLog.create({ data: {
          tenantId: req.auth!.tenantId, actor: req.auth!.userId, action: "external.health_threshold.update",
          resource: "external_connection", resourceId: conn.id,
          details: { from: before.lateAfterSec ?? null, to: patch.lateAfterSec },
        } });
      }
      return row;
    });
    res.json(updated);
  } catch (err) { next(err); }
});

// DELETE /api/v1/external-connections/:id
externalRouter.delete("/:id", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    const { tenantId, userId } = req.auth!;
    await tenantTx(async (tx) => {
      await holdTenant(tx, tenantId); // before connection, company and credential, as when a flow credential is given
      const held = await tx.$queryRaw<unknown[]>`SELECT 1 FROM external_connections WHERE id = ${conn.id} AND tenant_id = ${tenantId} FOR UPDATE`;
      if (held.length !== 1) throw new AppError(404, "Connection not found");
      // Its credentials for asking (OTO-02) end with it, whatever the switch for asking says now. The rows stay, without a value.
      for (const companyId of await revokeFlowCredentials(tx, tenantId, conn.id, userId)) {
        await tx.activityLog.create({ data: { tenantId, actor: userId, action: "external.asks.revoke", resource: "external_connection",
          resourceId: conn.id, details: { companyId, reason: "disconnected" } } });
      }
      await tx.externalConnection.delete({ where: { id: conn.id } });
      await tx.activityLog.create({ data: { tenantId, actor: userId, action: "external.disconnect", resource: "external_connection", resourceId: conn.id } });
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// POST /api/v1/external-connections/:id/poll — poll now (test the connection)
externalRouter.post("/:id/poll", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    await pollConnection(conn);
    const fresh = await prisma.externalConnection.findUnique({
      where: { id: conn.id },
      select: PUBLIC_SELECT,
    });
    res.json(fresh);
  } catch (err) { next(err); }
});

// GET /api/v1/external-connections/:id/runs — mirrored external executions
externalRouter.get("/:id/runs", async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
      select: { id: true, platform: true, enabled: true, baseUrl: true },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    const runs = await prisma.externalRun.findMany({
      where: { connectionId: conn.id, connection: { tenantId: req.auth!.tenantId } },
      orderBy: [{ startedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      take: 50,
    });
    const actions = new Map(runs.map((run) => [run.id, executionActions(conn, req.auth!.role, run)]));
    // An execution is repeated once; after that the button is gone.
    const again = runs.filter((run) => actions.get(run.id)!.includes("RETRY")).map((run) => run.externalId);
    const retried = again.length ? await tenantTx((tx) => alreadyRetried(tx, req.auth!.tenantId, conn.id, again)) : new Set<string>();
    res.json(runs.map((run) => ({ ...run, actions: actions.get(run.id)!.filter((type) => type !== "RETRY" || !retried.has(run.externalId)) })));
  } catch (err) { next(err); }
});

// GET /api/v1/external-connections/:id/health — OTO-01: last real success,
// delay threshold and provider-reported cost. A poll is never success evidence.
// Read-only, flag EXTERNAL_AUTOMATION_HEALTH (OFF → 404).
externalRouter.get("/:id/health", async (req, res, next) => {
  try {
    if (!healthEnabled()) throw new AppError(404, "Not found");
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
      select: {
        id: true, tenantId: true, platform: true, enabled: true, status: true,
        pollIntervalSec: true, lastPolledAt: true, lastError: true, lateAfterSec: true,
      },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    res.json(await connectionHealth(conn));
  } catch (err) { next(err); }
});

// ── Control plane ──────────────────────────────────────────────

// Configure, replace or revoke one trigger per connection. Never test-fire it.
externalRouter.put("/:id/webhook", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const { tenantId, role, userId } = req.auth!;
    if (role !== "OWNER" && role !== "ADMIN") throw new AppError(403, "Administrator required");
    const conn = await prisma.externalConnection.findFirst({ where: { ...await connectionScope(req.auth!), id: req.params.id } });
    if (!conn || !usesWebhook(conn.platform)) throw new AppError(404, "Webhook connection not found");
    const { webhookUrl } = z.object({ webhookUrl: z.string().min(1).max(2000).nullable() }).parse(req.body);
    let ciphertext = null;
    if (webhookUrl !== null) {
      try {
        const url = await assertPublicUrl(webhookUrl);
        if (url.protocol !== "https:" || url.username || url.password || url.hash ||
            url.href === new URL(conn.baseUrl).href) throw new Error();
      } catch {
        throw new AppError(400, "Expected a separate public HTTPS webhook");
      }
      ciphertext = encrypt(webhookUrl, webhookAad(conn));
    }
    const encryptedCredentials = bindWebhook(conn.encryptedCredentials, ciphertext);
    const targetId = webhookId({ ...conn, encryptedCredentials });
    await tenantTx(async (tx) => {
      const changed = await tx.externalConnection.updateMany({
        where: { tenantId, id: conn.id, encryptedCredentials: conn.encryptedCredentials },
        data: { encryptedCredentials },
      });
      if (!changed.count) throw new AppError(409, "Connection changed");
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, action: ciphertext ? "external.webhook.bind" : "external.webhook.revoke",
        resource: "external_connection", resourceId: conn.id, details: { targetId },
      } });
    });
    res.json({ connectionId: conn.id, targetId });
  } catch (err) { next(err); }
});

const controlSchema = z.object({
  type: z.enum(["TRIGGER", "PAUSE", "RESUME", "STOP"]),
  // workflow/scenario id, execution id, or (GENERIC trigger) an opaque webhook id.
  targetId: z.string().min(1).max(2000),
});

// OTO-03: a person's action that needs a pinned approval names the review it confirms (person-control.ts).
const personSchema = controlSchema.extend({
  type: z.enum(["TRIGGER", "PAUSE", "RESUME", "STOP", "RETRY"]),
  reviewId: z.string().regex(/^xcr_[a-f0-9-]{36}$/).optional(),
  reason: z.string().trim().max(4000).optional(),
});

// GET /api/v1/external-connections/:id/workflows — list automations on the platform
externalRouter.get("/:id/workflows", async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    // A connection that is switched off is not asked.
    res.json(conn.enabled ? await listExternalWorkflows(conn) : []);
  } catch (err) { next(err); }
});

// POST /api/v1/external-connections/:id/control/review — OTO-03: what a confirmed action would do. Sends nothing.
// Switch EXTERNAL_PERSON_CONTROL (OFF → 404).
externalRouter.post("/:id/control/review", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    if (!personControlEnabled()) throw new AppError(404, "Not found");
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) }, select: { id: true },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    const { type, targetId } = z.object({ type: z.enum(["PAUSE", "RESUME", "STOP", "RETRY"]), targetId: z.string().min(1).max(128) }).parse(req.body);
    res.status(201).json(await reviewPersonControl(req.auth!, conn.id, { type, targetId }));
  } catch (err) { next(err); }
});

// POST /api/v1/external-connections/:id/control — trigger / pause / resume / stop
externalRouter.post("/:id/control", requirePermission("integration:credentials-manage"), async (req, res, next) => {
  try {
    const conn = await prisma.externalConnection.findFirst({
      where: { id: req.params.id, ...await connectionScope(req.auth!) },
    });
    if (!conn) throw new AppError(404, "Connection not found");
    if (personControlEnabled()) {
      const body = personSchema.parse(req.body);
      if (needsPinnedApproval(conn.platform, body.type)) {
        const { type, targetId, reviewId, reason } = body;
        if (!reviewId || personControls(conn, req.auth!.role)[type] !== "review") throw new AppError(403, "A fresh approval is required");
        if (type === "STOP" && !reason) throw new AppError(400, "A reason is required to stop an execution");
        res.json(await sendPersonControl(req.auth!, conn, { type, targetId, reviewId, reason }));
        return;
      }
    }
    if (conn.platform === "N8N") throw new AppError(403, "A fresh run approval is required");
    // A confirmation is good for one request. If a switch went off since the review, it is never sent the direct way: it may have been sent already.
    if (req.body?.reviewId !== undefined) {
      throw new AppError(409, "This confirmation can no longer be used. Look at the automation before you try again.", undefined, "CONTROL_REFUSED");
    }
    if (usesWebhook(conn.platform) && !["OWNER", "ADMIN"].includes(req.auth!.role)) {
      throw new AppError(403, "Administrator required");
    }
    const { type, targetId } = controlSchema.parse(req.body);
    const result = await runControlAction({ conn, actor: req.auth!.userId, type, targetId });
    res.json(result);
  } catch (err) { next(err); }
});

async function connectionScope(actor: { tenantId: string; userId: string }) {
  return { tenantId: actor.tenantId, OR: [{ companyId: null }, { companyId: { in: await memberCompanyIds(actor) } }] };
}
