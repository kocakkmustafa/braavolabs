/**
 * SSO router — two surfaces:
 *
 *   /api/v1/sso/oidc          owner-only config CRUD (BUSINESS+)
 *   /api/v1/auth/sso/:slug    public-ish auth flow (init + callback)
 *
 * The auth flow lives under /auth/ instead of /sso/ so it matches the
 * shape of the Google + GitHub OAuth routes already mounted there —
 * one mental model for "redirect-based sign-in flows" rather than
 * scattering them across modules. The OAuth exchange-code pattern
 * from SEC-006 is reused: the IdP callback emits a code in the
 * redirect URL, the SPA POSTs to /auth/oauth/exchange to redeem it.
 */

import { Router, type Response } from "express";
import { requirePermission } from "../../middleware/require-permission";
import { z } from "zod";
import crypto from "node:crypto";
import { authMiddleware } from "../../middleware/auth";
import { systemScope } from "../../middleware/system-scope";
import { rateLimit } from "../../middleware/rateLimit";
import { prisma } from "../../lib/db";
import { redis } from "../../lib/redis";
import { AppError } from "../../middleware/error";
import { env } from "../../config/env";
import { logger } from "../../lib/logger";
import {
  SSO_PLANS,
  upsertOidcConnection,
  deleteOidcConnection,
  getOidcConfigSafe,
  buildAuthUrl,
  consumeCallback,
} from "./sso.service";
import { closedAccountPass } from "../../lib/account-closure-pass";
import { askSecondStep } from "../../lib/second-step";
import { stashOAuthExchange, issueTokenPair } from "../auth/auth.service";
import { getEffectivePlan } from "../billing/entitlement-ledger.service";
import { setSsoStateCookie, consumeSsoStateCookie } from "./sso-state-cookie";

// ─── /sso/oidc — owner-only config CRUD ──────────────────────

export const ssoConfigRouter = Router();
ssoConfigRouter.use(authMiddleware);

async function requireSsoEnabledPlan(tenantId: string): Promise<void> {
  const tenant = await prisma.tenant.findUnique({
    where: { id: tenantId },
    select: { plan: true },
  });
  const plan = await getEffectivePlan(tenantId, tenant?.plan);
  if (!tenant || !SSO_PLANS.has(plan)) {
    // No pointer to the app: Business / Enterprise are not sold in the iOS app (BRA-255).
    throw new AppError(402, "Enterprise SSO is not available on current plans.");
  }
}

ssoConfigRouter.get("/oidc", async (req, res, next) => {
  try {
    const cfg = await getOidcConfigSafe(req.auth!.tenantId);
    res.json(cfg);
  } catch (err) { next(err); }
});

const oidcUpsertSchema = z.object({
  issuer: z.string().url().max(500),
  clientId: z.string().min(1).max(200),
  // Required on create, optional on update (the existing encrypted
  // secret stays unless a new one is provided). The service layer
  // enforces the "required on create" branch.
  clientSecret: z.string().min(1).max(500).optional(),
  redirectUri: z.string().url().max(500),
  scopes: z.string().min(1).max(200).optional(),
  domains: z.string().max(500).optional(),
  discoveryUrl: z.string().url().max(500).optional(),
  isActive: z.boolean().optional(),
});

ssoConfigRouter.put("/oidc", requirePermission("sso:configure"), async (req, res, next) => {
  try {
    await requireSsoEnabledPlan(req.auth!.tenantId);
    const body = oidcUpsertSchema.parse(req.body);
    const result = await upsertOidcConnection(req.auth!.tenantId, body);
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "sso.oidc.upsert",
        resource: "oidc_connection",
        resourceId: result.id,
        details: { issuer: body.issuer, isActive: body.isActive ?? true },
      },
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

ssoConfigRouter.delete("/oidc", requirePermission("sso:configure"), async (req, res, next) => {
  try {
    await deleteOidcConnection(req.auth!.tenantId);
    await prisma.activityLog.create({
      data: {
        tenantId: req.auth!.tenantId,
        actor: req.auth!.userId,
        action: "sso.oidc.delete",
        resource: "oidc_connection",
        resourceId: req.auth!.tenantId,
      },
    });
    res.json({ success: true });
  } catch (err) { next(err); }
});

// ─── /auth/sso/:tenantSlug — auth flow ────────────────────────

export const ssoAuthRouter = Router();
// BR-P0-004: pre-auth by definition — the SSO handshake establishes the
// session. ssoConfigRouter above is authMiddleware-gated and stays so.

const initRateLimit = rateLimit({
  windowMs: 60_000,
  maxRequests: 20,
  keyPrefix: "rl:sso:init",
});

// GET /api/v1/auth/sso/:tenantSlug  → redirect to IdP authorization
//
// Public — anyone with the tenant's slug can hit this. The IdP's own
// session enforcement is the real gate; we just need to know which
// connection to use.
ssoAuthRouter.get("/:tenantSlug", systemScope("route:sso-login"), initRateLimit, async (req, res, next) => {
  try {
    const slug = z.string().min(1).max(120).parse(req.params.tenantSlug);
    const tenant = await prisma.tenant.findUnique({ where: { slug }, select: { id: true, plan: true } });
    if (!tenant) {
      // Avoid leaking which slugs exist — return a generic 404 page hint.
      res.status(404).json({ error: "SSO is not configured for this workspace" });
      return;
    }
    const plan = await getEffectivePlan(tenant.id, tenant.plan);
    if (!SSO_PLANS.has(plan)) {
      res.status(402).json({ error: "SSO is not available on this workspace's plan" });
      return;
    }
    const { url, state } = await buildAuthUrl(tenant.id, { redirectAfter: undefined });
    setSsoStateCookie(res, state);
    res.redirect(url);
  } catch (err) { next(err); }
});

/** The browser gets a one-time code; what it opens (a session or a question) is read with it. */
async function backToApp(res: Response, bundle: Parameters<typeof stashOAuthExchange>[0]): Promise<void> {
  const redirectUrl = new URL("/auth/callback", env.APP_URL);
  redirectUrl.searchParams.set("code", await stashOAuthExchange(bundle));
  res.redirect(redirectUrl.toString());
}

// GET /api/v1/auth/sso/:tenantSlug/callback  → consume IdP response
ssoAuthRouter.get("/:tenantSlug/callback", systemScope("route:sso-login"), async (req, res, next) => {
  try {
    const { code, state, error } = z
      .object({
        code: z.string().optional(),
        state: z.string().optional(),
        error: z.string().optional(),
        error_description: z.string().optional(),
      })
      .parse(req.query);

    if (error) {
      const redirectUrl = new URL("/login", env.APP_URL);
      redirectUrl.searchParams.set("sso_error", error.slice(0, 100));
      res.redirect(redirectUrl.toString());
      return;
    }
    if (!code || !state) {
      throw new AppError(400, "SSO callback missing code or state");
    }

    // Login-CSRF defence: the state must come back in the same browser that
    // started the flow. Checked (and the cookie cleared) before the
    // single-use server state is redeemed.
    if (!consumeSsoStateCookie(req, res, state)) {
      throw new AppError(400, "SSO state does not match this browser session");
    }

    const profile = await consumeCallback({ code, state });
    if (!profile.sub) throw new AppError(401, "OIDC token has no subject");

    // A subscription may expire during the IdP round trip. Recheck before
    // linking/creating a user or issuing a fresh session for this tenant.
    await requireSsoEnabledPlan(profile.tenantId);

    // Find-or-create user. Tenant is already bound by the connection
    // (one issuer per tenant, so (tenant, sub) identifies (iss, sub)).
    // The IdP `sub` is the only stable key: once an account is bound to a
    // subject it is matched by that subject alone. Email is used solely to
    // find a not-yet-linked account for the FIRST binding; an account already
    // bound to a different subject is never taken over via a matching email.
    let user = await prisma.user.findFirst({
      where: { tenantId: profile.tenantId, oidcSubject: profile.sub },
    });
    if (!user) {
      const byEmail = await prisma.user.findFirst({
        where: { tenantId: profile.tenantId, email: profile.email },
      });
      if (byEmail?.oidcSubject && byEmail.oidcSubject !== profile.sub) {
        logger.warn(
          { tenantId: profile.tenantId, userId: byEmail.id },
          "SSO login rejected: email matches an account bound to a different subject",
        );
        throw new AppError(403, "This account is linked to a different SSO identity");
      }
      if (byEmail) {
        // With a second step the code binds it (docs/sign-in-security.md); the question travels like every other one.
        const question = await askSecondStep({ userId: byEmail.id, tenantId: byEmail.tenantId, tokenVersion: byEmail.tokenVersion },
          { field: "oidcSubject", subject: profile.sub, email: byEmail.email, avatarUrl: profile.picture ?? null })
          .then(() => null, closedAccountPass);
        if (question) {
          await backToApp(res, question);
          return;
        }
        // First binding: record the subject atomically (only if still unbound).
        const linked = await prisma.user.updateMany({
          where: { id: byEmail.id, tenantId: profile.tenantId, oidcSubject: null },
          data: { oidcSubject: profile.sub, avatarUrl: profile.picture ?? byEmail.avatarUrl },
        });
        if (linked.count !== 1) {
          throw new AppError(403, "This account is linked to a different SSO identity");
        }
        user = { ...byEmail, oidcSubject: profile.sub };
      } else {
        // First-time SSO sign-in → provision a MEMBER user in the
        // connection's tenant. SSO never grants OWNER on its own.
        user = await prisma.user.create({
          data: {
            tenantId: profile.tenantId,
            email: profile.email,
            name: profile.name ?? null,
            avatarUrl: profile.picture ?? null,
            oidcSubject: profile.sub,
            role: "MEMBER",
          },
        });
      }
    }

    await prisma.activityLog.create({
      data: {
        tenantId: profile.tenantId,
        actor: user.id,
        action: "auth.sso_login",
        resource: "user",
        resourceId: user.id,
      },
    });

    // Issue token bundle via the shared OAuth-exchange flow so the
    // browser never sees the bearer token in the URL.
    const tenantRow = await prisma.tenant.findUniqueOrThrow({ where: { id: profile.tenantId } });
    const signedIn = user;
    await backToApp(res, await issueTokenPair({
      userId: signedIn.id,
      tenantId: signedIn.tenantId,
      role: signedIn.role,
      tokenVersion: signedIn.tokenVersion,
    }).then((tokens) => ({
      token: tokens.token,
      refreshToken: tokens.refreshToken,
      user: { id: signedIn.id, email: signedIn.email, name: signedIn.name, role: signedIn.role },
      tenant: { id: tenantRow.id, name: tenantRow.name, slug: tenantRow.slug, plan: tenantRow.plan },
    })).catch(closedAccountPass));
  } catch (err) { next(err); }
});
