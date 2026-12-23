/**
 * BRA-504 / ONY-09: the owner of a tenant approves, lists and removes the
 * destinations that tenant's own settings may reach once EGRESS_RULES_ENFORCE
 * is on (lib/tenant-egress-rules.ts reads them). This route is the only writer.
 *
 * Trust: tenant and user come from the verified session. Approving is
 * OWNER-only, checked here, again in the transaction, and by the table's
 * trigger; whoever edits a setting therefore cannot widen its own egress. The
 * body names a URL; the server reduces it to one https origin and a path prefix.
 *
 * Behind EGRESS_RULES_APPROVAL (OFF: 404), so owners can approve before
 * enforcement starts; enforcement alone opens it too, or nobody could.
 *
 * Nothing is approved automatically. GET also lists what the tenant already has
 * configured without an approval, so the owner sees what enforcement would stop.
 */
import { Prisma } from "@prisma/client";
import { Router, type Request } from "express";
import { z } from "zod";
import { prisma, tenantTx } from "../../lib/db";
import { canonicalDestination, egressRulesEnforced, serviceEgressRuleFor, underPathPrefix } from "../../lib/egress-rules";
import { roleCan, type AppRole } from "../../lib/rbac";
import { TENANT_EGRESS_PURPOSES, type TenantEgressPurpose } from "../../lib/tenant-egress-rules";
import { authMiddleware } from "../../middleware/auth";
import { AppError } from "../../middleware/error";
import { rateLimit } from "../../middleware/rateLimit";
import { requirePermission } from "../../middleware/require-permission";

/** Live approvals per tenant: far above real use, a bound on one tenant's rows. */
export const MAX_LIVE_RULES = 200;
const METHODS = ["GET", "POST"] as const;
type Method = typeof METHODS[number];

export const egressApprovalOpen = () => process.env.EGRESS_RULES_APPROVAL === "true" || egressRulesEnforced();

const createBody = z.object({
  purpose: z.enum(TENANT_EGRESS_PURPOSES),
  url: z.string().trim().min(1).max(2048),
  methods: z.array(z.enum(METHODS)).min(1).max(METHODS.length).default([...METHODS]),
}).strict();

// The same limits as the table's CHECK constraints.
const ORIGIN = /^https:\/\/([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** The approvable form of a URL, or undefined: https, a public-looking name, no port, credentials, query or fragment. */
export function approvableDestination(url: string): { origin: string; pathPrefix: string } | undefined {
  if (/[?#\\]/.test(url)) return undefined;
  const to = canonicalDestination(url);
  if (!to || to.origin.length > 255 || !ORIGIN.test(to.origin)) return undefined;
  // One trailing slash means the same place; more would change what is covered.
  const path = to.pathname;
  const pathPrefix = path.length > 1 && path.endsWith("/") && !path.endsWith("//") ? path.slice(0, -1) : path;
  return pathPrefix.length <= 512 ? { origin: to.origin, pathPrefix } : undefined;
}

type Configured = { purpose: TenantEgressPurpose; source: string; url: string; methods: Method[] };

/**
 * What the tenant's settings point at today. Encrypted addresses (custom voice
 * endpoint, connector token and revoke endpoints, webhook targets) are not
 * decrypted for a list; the owner enters those.
 */
async function configuredDestinations(tenantId: string): Promise<Configured[]> {
  const [models, sso, external, connectors, integrations] = await Promise.all([
    prisma.userAIConfig.findMany({ where: { tenantId, baseUrl: { not: null } }, select: { provider: true, baseUrl: true } }),
    prisma.oidcConnection.findFirst({
      where: { tenantId }, select: { issuer: true, discoveryUrl: true, tokenEndpoint: true, jwksUri: true },
    }),
    prisma.externalConnection.findMany({ where: { tenantId, enabled: true }, select: { platform: true, baseUrl: true } }),
    prisma.tenantConnector.findMany({
      where: { tenantId, revokedAt: null, isEnabled: true }, select: { connector: { select: { slug: true, mcpServerUrl: true } } },
    }),
    prisma.integration.findMany({
      where: { company: { tenantId }, provider: { in: ["HUBSPOT", "GITHUB"] } }, select: { provider: true }, distinct: ["provider"],
    }),
  ]);
  const both: Method[] = [...METHODS];
  const list: Configured[] = [];
  for (const m of models) {
    // Local models stay on the local-only transport; no approval applies.
    if (m.baseUrl?.trim() && m.provider !== "OLLAMA" && m.provider !== "LMSTUDIO") {
      list.push({ purpose: "llm", source: m.provider, url: m.baseUrl.trim(), methods: both });
    }
  }
  if (sso) {
    list.push({ purpose: "sso", source: "OIDC", methods: ["GET"],
      url: sso.discoveryUrl ?? `${sso.issuer.replace(/\/+$/, "")}/.well-known/openid-configuration` });
    if (sso.tokenEndpoint) list.push({ purpose: "sso", source: "OIDC", url: sso.tokenEndpoint, methods: ["POST"] });
    if (sso.jwksUri) list.push({ purpose: "sso", source: "OIDC", url: sso.jwksUri, methods: ["GET"] });
  }
  for (const e of external) {
    // A Make connection stores one scenario's log page; its calls use the API root of the same host.
    const url = e.platform === "MAKE" ? e.baseUrl.replace(/\/scenarios\/.*$/s, "") : e.baseUrl.replace(/[?#].*$/s, "");
    list.push({ purpose: "external", source: e.platform, url, methods: both });
  }
  for (const c of connectors) list.push({ purpose: "connector", source: c.connector.slug, url: c.connector.mcpServerUrl, methods: both });
  for (const i of integrations) {
    list.push({ purpose: "integration", source: i.provider, methods: both,
      url: i.provider === "HUBSPOT" ? "https://api.hubapi.com/" : "https://api.github.com/" });
  }
  return list;
}

/** Host and path only: a stored URL can carry credentials or a key in its query. */
function shown(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`.slice(0, 300);
  } catch {
    return "";
  }
}

export const egressRulesRouter = Router();
egressRulesRouter.use((_req, _res, next) => {
  if (!egressApprovalOpen()) return next(new AppError(404, "Not found"));
  next();
});
egressRulesRouter.use(authMiddleware);
egressRulesRouter.use(rateLimit({
  windowMs: 60_000, maxRequests: 60, keyPrefix: "rl:egress-rules",
  identify: req => req.auth ? `${req.auth.tenantId}:${req.auth.userId}` : undefined,
}));

function session(req: Request) {
  if (!req.auth) throw new AppError(401, "Unauthorized");
  return req.auth;
}

const RULE = { id: true, purpose: true, origin: true, pathPrefix: true, methods: true, approvedAt: true } as const;

// GET /api/v1/egress-rules → what is approved, and what is configured without an approval.
egressRulesRouter.get("/", requirePermission("egress:manage"), async (req, res, next) => {
  try {
    const { tenantId, role } = session(req);
    const [rules, configured] = await Promise.all([
      prisma.tenantEgressRule.findMany({
        where: { tenantId, revokedAt: null }, select: RULE, orderBy: [{ approvedAt: "desc" }, { id: "asc" }], take: MAX_LIVE_RULES,
      }),
      configuredDestinations(tenantId),
    ]);
    const seen = new Set<string>();
    const pending = configured.flatMap(c => {
      // A query or fragment is never part of an approval; the rest of the address decides.
      const to = approvableDestination(c.url.replace(/[?#].*$/s, ""));
      const display = to ? `${to.origin}${to.pathPrefix}` : shown(c.url);
      const missing = c.methods.filter(m => !to || !(serviceEgressRuleFor(display, m) || rules.some(r =>
        r.purpose === c.purpose && r.origin === to.origin && underPathPrefix(to.pathPrefix, r.pathPrefix) && r.methods.includes(m))));
      const key = `${c.purpose} ${display} ${c.methods.join()}`;
      if (missing.length === 0 || seen.has(key)) return [];
      seen.add(key);
      return [{ purpose: c.purpose, source: c.source, url: display, methods: c.methods, approvable: to !== undefined }];
    });
    res.json({ enforced: egressRulesEnforced(), canApprove: roleCan(role as AppRole, "egress:approve"), rules, pending });
  } catch (err) { next(err); }
});

// POST /api/v1/egress-rules { purpose, url, methods? } → 201
egressRulesRouter.post("/", requirePermission("egress:approve"), async (req, res, next) => {
  try {
    const { tenantId, userId } = session(req);
    const { purpose, url, methods } = createBody.parse(req.body ?? {});
    const to = approvableDestination(url);
    if (!to) {
      throw new AppError(400, "Enter a public https address without a port, sign-in details, query or fragment.", undefined, "EGRESS_DESTINATION_INVALID");
    }
    const wanted = METHODS.filter(m => methods.includes(m));
    const rule = await tenantTx(async tx => {
      // The session's role can be older than a role change.
      if (!await tx.user.findFirst({ where: { id: userId, tenantId, role: "OWNER" }, select: { id: true } })) {
        throw new AppError(403, "Insufficient permissions");
      }
      if (await tx.tenantEgressRule.count({ where: { tenantId, revokedAt: null } }) >= MAX_LIVE_RULES) {
        throw new AppError(409, "Too many approved destinations. Remove one first.", undefined, "EGRESS_RULE_LIMIT");
      }
      const created = await tx.tenantEgressRule.create({
        data: { tenantId, purpose, ...to, methods: wanted, approvedBy: userId }, select: RULE,
      });
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, action: "egress.rule_approved", resource: "egress_rule", resourceId: created.id,
        details: { purpose, ...to, methods: wanted },
      } });
      return created;
    }, { isolationLevel: "Serializable" });
    res.status(201).json({ rule });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === "P2002") return next(new AppError(409, "This destination is already approved.", undefined, "EGRESS_RULE_EXISTS"));
      if (err.code === "P2034") return next(new AppError(409, "Another change was saved at the same time. Try again.", undefined, "EGRESS_RULE_CONFLICT"));
    }
    next(err);
  }
});

// DELETE /api/v1/egress-rules/:id → 204. The next request to that destination is refused.
egressRulesRouter.delete("/:id", requirePermission("egress:manage"), async (req, res, next) => {
  try {
    const { tenantId, userId } = session(req);
    const id = req.params.id as string;
    await tenantTx(async tx => {
      const { count } = await tx.tenantEgressRule.updateMany({
        where: { id, tenantId, revokedAt: null }, data: { revokedAt: new Date(), revokedBy: userId },
      });
      if (count !== 1) throw new AppError(404, "Not found");
      const rule = await tx.tenantEgressRule.findFirst({
        where: { id, tenantId }, select: { purpose: true, origin: true, pathPrefix: true, methods: true },
      });
      await tx.activityLog.create({ data: {
        tenantId, actor: userId, action: "egress.rule_revoked", resource: "egress_rule", resourceId: id, details: { ...rule },
      } });
    });
    res.status(204).end();
  } catch (err) { next(err); }
});
