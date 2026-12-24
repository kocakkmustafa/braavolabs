// EK4-06 · Compare measured resources with quotas.
//
// The only numbers here come from the spending policy (route-policy.ts), never from this file:
//  - Platform (Braavolabs-held) keys: cap 0 = paid calls OFF (PLATFORM_SPEND_POLICY).
//    Any measured platform spend, open hold or unpriced call is a breach; no approval path.
//  - Customer's own key (the tenant's or a member's): optional customer budgets (company/project/agent/task). No budget
//    set = no platform-imposed limit. A budget of 0 allows nothing (0 is never unlimited).
//  - Local models and permitted subscriptions: exempt, no token or task limits.
//  - Our own hosted infrastructure (CPU, storage, notifications): costs are evaluated
//    separately and no number exists yet, so it is measured and reported, never limited.
//    null = not measured, reported as such and never as zero.
// There are no task-count or agent-count quotas. Pure function: no I/O, no enforcement,
// no persistence. The caller supplies the measurements (quota-report.ts).
import { z } from "zod";
import { budgetScopes } from "../modules/spend-cap/budget-contract";
import { PLATFORM_SPEND_POLICY, type SpendRoute } from "../modules/spend-cap/route-policy";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const micros = z.bigint().nonnegative();

const HostedUsageSchema = z.strictObject({
  cpuMicros: count.nullable(),
  storedBytes: count.nullable(),
  notificationAttempts: count.nullable(),
});

const RouteSpendSchema = z.strictObject({
  route: z.enum(["platform", "tenant-key", "member-key", "subscription", "local"]),
  settledMicros: micros,
  openMicros: micros,
  unknownCostCalls: count,
  unknownOpenCalls: count,
});

/** The scopes of a budget decision, and the monthly budget of the whole tenant. */
const comparedScopes = ["tenant", ...budgetScopes] as const;

const MeasuredBudgetSchema = z.strictObject({
  scope: z.enum(comparedScopes),
  id: z.string().min(1).max(200).optional(),
  limit: micros.nullable(),
  spent: micros,
  open: micros,
});
export type MeasuredBudget = z.infer<typeof MeasuredBudgetSchema>;

const MeasurementSchema = z
  .strictObject({
    hosted: HostedUsageSchema.optional(),
    spend: z
      .array(RouteSpendSchema)
      .max(5)
      .refine((rows) => new Set(rows.map((r) => r.route)).size === rows.length, "duplicate route")
      // The platform row is mandatory: an unmeasured platform route is never read as "off".
      .refine((rows) => rows.some((r) => r.route === "platform"), "platform route not measured")
      .nullable(), // null: spend was not measured at all
    customerBudgets: z.array(MeasuredBudgetSchema).max(10_000).optional(),
  })
  .refine(
    // A set customer budget without a measured customer-key route would read unknown costs as zero.
    (m) => !(m.customerBudgets ?? []).some((b) => b.limit !== null) || !!m.spend?.some((r) => r.route === "tenant-key"),
    "customer-key route not measured",
  );

export type HostedResource = keyof z.infer<typeof HostedUsageSchema>;
export type RouteSpend = z.infer<typeof RouteSpendSchema>;

export type HostedComparison = Readonly<{
  resource: HostedResource;
  measured: number | null;
  quota: null;
  status: "no-quota" | "not-measured";
  basis: "infra-separate";
}>;
export type RouteComparison = Readonly<
  | {
      route: "platform";
      quotaMicros: string;
      measuredMicros: string;
      unknownCalls: number;
      status: "off" | "breach";
      approval: "none";
    }
  | {
      route: "tenant-key" | "member-key";
      quotaMicros: null;
      measuredMicros: string;
      unknownCalls: number;
      status: "customer-budgets";
      basis: "customer-optional";
    }
  | { route: "local" | "subscription"; quotaMicros: null; measuredMicros: string; unknownCalls: number; status: "exempt" }
>;
export type BudgetComparison = Readonly<{
  scope: MeasuredBudget["scope"];
  id?: string;
  limitMicros: string | null;
  measuredMicros: string;
  status: "no-budget" | "within" | "within-lower-bound" | "reached";
  approval: "raise-or-terminate" | null;
}>;
export type Stop = Readonly<
  { reason: "platform-off"; approval: "none" } | { reason: `${MeasuredBudget["scope"]}-budget`; approval: "raise-or-terminate" }
>;
export type QuotaComparison = Readonly<
  | {
      version: "quota-comparison.v1";
      valid: true;
      hosted: readonly HostedComparison[];
      /** null = not measured. */
      routes: readonly RouteComparison[] | null;
      budgets: readonly BudgetComparison[];
      stops: readonly Stop[];
    }
  | { version: "quota-comparison.v1"; valid: false; stops: readonly [{ reason: "invalid"; approval: "none" }] }
>;

const INVALID: QuotaComparison = Object.freeze({
  version: "quota-comparison.v1",
  valid: false,
  stops: Object.freeze([Object.freeze({ reason: "invalid", approval: "none" })]) as readonly [{ reason: "invalid"; approval: "none" }],
});

function routeRow(row: RouteSpend): RouteComparison {
  const measured = row.settledMicros + row.openMicros;
  const unknownCalls = row.unknownCostCalls + row.unknownOpenCalls;
  const base = { measuredMicros: measured.toString(), unknownCalls };
  const r: SpendRoute = row.route;
  switch (r) {
    case "platform": {
      // 0 = OFF: anything measured (or any unpriced call) on our keys is a breach.
      // No non-zero cap is defined; one is treated as a breach too.
      const cap = PLATFORM_SPEND_POLICY.monthlyCapMicros;
      const breach = cap !== 0n || measured > cap || unknownCalls > 0;
      return {
        route: "platform",
        quotaMicros: cap.toString(),
        ...base,
        status: breach ? "breach" : "off",
        approval: "none",
      };
    }
    case "tenant-key":
    case "member-key":
      return { route: r, quotaMicros: null, ...base, status: "customer-budgets", basis: "customer-optional" };
    case "local":
    case "subscription":
      return { route: r, quotaMicros: null, ...base, status: "exempt" };
  }
}

function budgetRow(b: MeasuredBudget,tenantUnknownCalls: number): BudgetComparison {
  const measured = b.spent + b.open;
  const base = {
    scope: b.scope,
    ...(b.id === undefined ? {} : { id: b.id }),
    limitMicros: b.limit === null ? null : b.limit.toString(),
    measuredMicros: measured.toString(),
  };
  if (b.limit === null) return { ...base, status: "no-budget", approval: null };
  // At or above the limit no further paid call fits (every priced call has a positive worst case).
  if (measured >= b.limit) return { ...base, status: "reached", approval: "raise-or-terminate" };
  // Unpriced calls are never counted as zero: the measured figure is only a lower bound.
  // Not a stop by itself: decideBudget stops the next call whose own price is unknown.
  if (tenantUnknownCalls > 0) return { ...base, status: "within-lower-bound", approval: null };
  return { ...base, status: "within", approval: null };
}

/**
 * Compare one tenant's measured resources with the quotas the spending policy defines.
 * Invalid or malformed input fails closed (valid: false, stop). Measurement only:
 * `stops` lists what the policy requires; enforcement stays with the callers
 * (MAL-01 route gate and decideBudget, MAL-04 / AJS-03 approval).
 */
export function compareMeasuredToQuotas(raw: unknown): QuotaComparison {
  let parsed: ReturnType<typeof MeasurementSchema.safeParse>;
  try {
    parsed = MeasurementSchema.safeParse(raw);
  } catch {
    return INVALID; // throwing getters / proxies fail closed too
  }
  if (!parsed.success) return INVALID;
  const { hosted, spend, customerBudgets = [] } = parsed.data;

  const hostedRows: HostedComparison[] = hosted
    ? (Object.keys(hosted) as HostedResource[]).map((resource) => ({
        resource,
        measured: hosted[resource],
        quota: null,
        status: hosted[resource] === null ? "not-measured" : "no-quota",
        basis: "infra-separate",
      }))
    : [];

  const routes = spend ? spend.map(routeRow) : null;
  const tenant = spend?.find((r) => r.route === "tenant-key");
  const tenantUnknown = tenant ? tenant.unknownCostCalls + tenant.unknownOpenCalls : 0;
  const budgets = customerBudgets.map((b) => budgetRow(b, tenantUnknown));

  const stops: Stop[] = [];
  if (routes?.some((r) => r.route === "platform" && r.status === "breach")) {
    stops.push({ reason: "platform-off", approval: "none" });
  }
  for (const scope of comparedScopes) {
    if (budgets.some((b) => b.scope === scope && b.status === "reached")) {
      stops.push({ reason: `${scope}-budget`, approval: "raise-or-terminate" });
    }
  }

  const freezeAll = <T extends object>(rows: T[]): readonly T[] => Object.freeze(rows.map((row) => Object.freeze(row)));
  return Object.freeze({
    version: "quota-comparison.v1",
    valid: true,
    hosted: freezeAll(hostedRows),
    routes: routes && freezeAll(routes),
    budgets: freezeAll(budgets),
    stops: freezeAll(stops),
  });
}
