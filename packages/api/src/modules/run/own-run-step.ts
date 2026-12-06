/**
 * Tenant scope for a run-step predicate (rule #10): `run_steps` has no tenantId column, so a step belongs to a tenant
 * through run -> pipeline -> company. Spread it into the `where` of every run-step read that starts from an id a caller
 * supplied, so a foreign tenant's step is simply "not found" (same as a missing id) instead of being read first and
 * compared afterwards (BRA-225).
 */
export function ownRunStep(tenantId: string) {
  return { run: { pipeline: { company: { tenantId } } } } as const;
}
