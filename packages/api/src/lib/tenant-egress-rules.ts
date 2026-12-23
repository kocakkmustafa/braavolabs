// BRA-504 / ONY-09. Destinations a tenant OWNER approved (tenant_egress_rules).
//
// Read only under EGRESS_RULES_ENFORCE, and only after no server-owned rule in
// egress-rules.ts matched. An approval is one https origin, a path prefix, a
// method set and a purpose; it can never open plain http, a port or a private
// address (lib/ssrf.ts still validates and pins every address). Nothing a
// connector, model or tool argument supplies can create one: the only writer is
// the owner's route (modules/settings/egress-rules-router.ts).
//
// There is no cache on purpose. Every request, and every redirect hop, reads the
// live rows, so a removed approval counts at once in every process. No tenant, a
// tenant that contradicts the current context, or a failed read means refused.

import { prisma } from "./db";
import { canonicalDestination, underPathPrefix } from "./egress-rules";
import { logger } from "./logger";
import { currentTenantId, runWithTenant } from "./tenant-context";
import { getToolCallContext } from "./tool-call-context";

/** The purposes the table's CHECK constraint knows. */
export const TENANT_EGRESS_PURPOSES = ["llm", "sso", "external", "connector", "voice", "integration"] as const;
export type TenantEgressPurpose = typeof TENANT_EGRESS_PURPOSES[number];

export interface TenantEgressScope {
  readonly purpose: TenantEgressPurpose;
  /**
   * Only from a verified session or a database row, never from request input.
   * Needed where no tenant is bound yet (single sign-on). Otherwise the tenant
   * of the request, or of the running tool call, is used.
   */
  readonly tenantId?: string;
}

/** The one tenant this call acts for; undefined when there is none or the sources disagree. */
function scopeTenant(scope: TenantEgressScope): string | undefined {
  const known = [scope.tenantId, currentTenantId(), getToolCallContext()?.tenantId].filter((id): id is string => !!id);
  return new Set(known).size === 1 ? known[0] : undefined;
}

export async function tenantDestinationAllowed(
  scope: TenantEgressScope,
  target: unknown,
  method: unknown,
): Promise<boolean> {
  const to = canonicalDestination(target);
  if (!to || typeof method !== "string") return false;
  const tenantId = scopeTenant(scope);
  if (!tenantId) return false;
  const wanted = method.toUpperCase();
  try {
    const rows = await runWithTenant(tenantId, async () => await prisma.tenantEgressRule.findMany({
      where: { tenantId, purpose: scope.purpose, origin: to.origin, revokedAt: null },
      select: { pathPrefix: true, methods: true },
    }));
    return rows.some(r => r.methods.includes(wanted) && underPathPrefix(to.pathname, r.pathPrefix));
  } catch (err) {
    logger.warn({ tenantId, purpose: scope.purpose, err: err instanceof Error ? err.name : "unknown" },
      "Approved destinations could not be read; the request is refused");
    return false;
  }
}
