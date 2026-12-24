// BRA-504 / ONY-09 d. Egress rules for the SDKs of this package that keep their
// own HTTP stack (Stripe, HubSpot), so the guarded global fetch never sees them.
//
// The rules live in the API (packages/api/src/lib/egress-rules.ts), which this
// package cannot import. installEgressGuard publishes the check under a global
// symbol; a process that enforces without it refuses everything (fail closed).

const CHECK = Symbol.for("braavo.egressGuard.check");
const TENANT_CHECK = Symbol.for("braavo.egressGuard.tenantCheck");

/** Named like the API's own refusal: nothing was sent here either. */
function notInstalled(): Error {
  return Object.assign(new Error("Egress rules are enforced but not installed in this process"), { name: "EgressDeniedError" });
}

/**
 * Whether enforcement is on (EGRESS_RULES_ENFORCE, read per call, default OFF).
 * When it is, throws unless the final URL and method match an egress rule.
 */
export function checkSdkEgress(url: string, method: string): boolean {
  if (process.env.EGRESS_RULES_ENFORCE !== "true") return false;
  const check = (globalThis as unknown as Record<symbol, unknown>)[CHECK];
  if (typeof check !== "function") throw notInstalled();
  check(url, method);
  return true;
}

/** Same, for a tenant's own integration: that tenant's approved destinations count too. */
export async function checkTenantSdkEgress(url: string, method: string): Promise<boolean> {
  if (process.env.EGRESS_RULES_ENFORCE !== "true") return false;
  const check = (globalThis as unknown as Record<symbol, unknown>)[TENANT_CHECK];
  if (typeof check !== "function") throw notInstalled();
  await check(url, method);
  return true;
}

/** True for a Stripe error that wraps a refusal of the egress rules, so nothing reached Stripe. */
export function isStripeEgressRefusal(err: unknown): boolean {
  const detail = (err as { detail?: unknown } | null | undefined)?.detail;
  return detail instanceof Error && detail.name === "EgressDeniedError";
}
