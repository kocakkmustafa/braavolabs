/**
 * Role matrix (BR-P1-005, roadmap §7.3: "RBAC: owner, admin, operator,
 * approver, auditor, billing" + "Least privilege API matrix").
 *
 * WHAT WAS MEASURED BEFORE WRITING THIS
 *
 *   - `requireRole` exists in middleware/auth.ts and is applied by ZERO routes.
 *   - Exactly two inline role checks exist in the entire API, both in
 *     sso.router.ts.
 *   - Therefore company deletion, billing checkout, the billing portal,
 *     governance hard-stop and approval decisions are all reachable by ANY
 *     authenticated user, MEMBER included.
 *
 * ROLE VOCABULARY — 3 today, 6 in the roadmap
 *
 * The Prisma enum is OWNER | ADMIN | MEMBER, and that is what the JWT carries.
 * The roadmap names six (owner, admin, operator, approver, auditor, billing).
 * Inventing the other three here would be fiction: nothing issues them, so a
 * matrix keyed on them would enforce nothing while looking complete.
 *
 * So this maps the roadmap's INTENT onto the roles that actually exist, and the
 * expansion to six is a schema migration plus a decision about who gets which
 * role — recorded as a founder gate rather than assumed.
 *
 * DESIGN: rank-based, and default-deny on BOTH inputs. An unknown role has no
 * privileges, and an undeclared action is refused rather than permitted —
 * because a typo in an action name must not become an authorisation bypass.
 */

export const ROLE_RANK = {
  MEMBER: 1,
  ADMIN: 2,
  OWNER: 3,
} as const;

export type AppRole = keyof typeof ROLE_RANK;

/**
 * Minimum role per privileged action.
 *
 * The split follows the current product contract while keeping every
 * security-sensitive mutation off MEMBER. Tenant destruction stays
 * OWNER-only; tenant billing and audited operational controls are ADMIN+.
 */
export const PRIVILEGED_ACTIONS = {
  "company:delete": "OWNER",
  // EKP-10: one file with the results, the memory and the contacts of a company.
  "company:export-data": "OWNER",
  // Tenant administrators already own day-to-day billing operations in the
  // current product contract. Centralize that established policy instead of
  // silently narrowing it while replacing the old inline guards.
  "billing:checkout": "ADMIN",
  "billing:portal": "ADMIN",
  // The SPEND CAP, not just the act of paying. A review caught that shipping
  // "money is OWNER-only" while leaving this open made the claim false: any
  // member could raise monthlyBudgetUsd to the schema max, or null it and
  // thereby disable the cost-anomaly stop that rule #8 depends on.
  "billing:budget": "ADMIN",
  // EK4-04: who has a Team seat and how many seats are bought. The second changes the bill.
  "billing:seats": "ADMIN",
  // Mapping a historical receipt directly controls a paid entitlement.
  // Until a dedicated support/operator role exists this stays OWNER-only.
  "billing:iap-review": "OWNER",
  // Tenant-wide credential control, and keyed on tenantId rather than userId:
  // whoever writes this replaces the BYOK apiKey AND baseUrl for every user in
  // the tenant, which points every LLM call at an endpoint of their choosing
  // and exfiltrates prompts and outputs. Strictly more damaging than
  // company:delete, which is a soft archive.
  "settings:ai-config": "ADMIN",
  "governance:hard-stop": "ADMIN",
  "sso:configure": "ADMIN",
  // ONY-09: administrators edit the settings that name a destination, so only
  // the owner widens where they may point. Seeing and removing narrows.
  "egress:approve": "OWNER",
  "egress:manage": "ADMIN",

  // Approval rows can authorize SPEND and EXTERNAL_CONTROL actions and resume
  // runs. The schema has no assigned approver or per-row requiredRole, so a
  // same-tenant MEMBER must never be able to decide one. Role provisioning is
  // a separate product gate; weakening this boundary is not a safe fallback.
  "approval:decide": "ADMIN",

  // BRA-P1-03-N1: the tenant repository allowlist decides which repositories a later read-only integration may
  // touch. Listing stays open to members; changing it is an admin act.
  "repo:manage": "ADMIN",

  // BRA-217: putting a paid, money-touching, externally acting or otherwise high-impact tool on an agent. The
  // agent write routes only ask for a login, so a MEMBER could attach (and then run) such a tool. Decision
  // (Orchestration 2026-12-02): ADMIN. Moving the bar to OWNER is this one value; the tests read the bar from
  // here, they do not hard-code it. Tool classification and the plan layer: modules/agent/tool-policy.ts.
  "agent:assign-elevated-tool": "ADMIN",

  // MAL-08: choosing the model of an agent decides which paid model the tenant's key is billed for. Used only behind
  // AGENT_MODEL_AUTHORITY (modules/company/model-authority.ts); same bar as the limits and the provider settings.
  "agent:model": "ADMIN",

  // BRA-243: installing, removing, revoking or refreshing a tenant connector decides which remote tools run with the
  // tenant's stored credentials and spend cap. Listing installed connectors stays open to members.
  "marketplace:connector-manage": "ADMIN",

  // YENI-48: saving or deleting a company integration credential (Slack, Shopify, webhook URLs, ...) replaces what
  // agents use to act on external systems. Listing, testing and the catalog stay open to members.
  "integration:credentials-manage": "ADMIN",
} as const satisfies Record<string, AppRole>;

export type PrivilegedAction = keyof typeof PRIVILEGED_ACTIONS;

function deepFreeze<T>(o: T): T {
  if (o && typeof o === "object") {
    Object.values(o as Record<string, unknown>).forEach(deepFreeze);
    Object.freeze(o);
  }
  return o;
}
deepFreeze(ROLE_RANK);
deepFreeze(PRIVILEGED_ACTIONS);

/**
 * May `role` perform `action`?
 *
 * Fail-closed on both axes. hasOwnProperty rather than a bare index on each
 * lookup: `PRIVILEGED_ACTIONS["constructor"]` would otherwise resolve through
 * the prototype chain and hand back a truthy value — the same defect an
 * independent review proved against the product-event allowlist.
 */
export function roleCan(role: AppRole, action: PrivilegedAction): boolean {
  if (typeof role !== "string" || !Object.prototype.hasOwnProperty.call(ROLE_RANK, role)) {
    return false;
  }
  if (typeof action !== "string" || !Object.prototype.hasOwnProperty.call(PRIVILEGED_ACTIONS, action)) {
    return false;
  }
  return ROLE_RANK[role] >= ROLE_RANK[PRIVILEGED_ACTIONS[action]];
}
