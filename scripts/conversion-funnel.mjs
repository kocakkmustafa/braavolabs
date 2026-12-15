// YENI-27. Offline, synthetic fixtures only. See docs/runbooks/conversion-funnel.md.
const statuses = ["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL", "COMPLETED", "FAILED", "CANCELLED"];
const environments = ["production", "sandbox", "test", "other", null];

function check(condition) {
  if (!condition) throw new Error("Invalid conversion fixture");
}

function fields(row, names) {
  check(row !== null && typeof row === "object" && !Array.isArray(row));
  check(Object.keys(row).length === names.length && names.every((key) => Object.hasOwn(row, key)));
}

function instant(value) {
  check(typeof value === "string" && value.length === 24);
  const ms = Date.parse(value);
  check(Number.isFinite(ms) && new Date(ms).toISOString() === value);
  return ms;
}

function firstSuccess(runs, registered) {
  check(Array.isArray(runs));
  let first = Infinity;
  for (const run of runs) {
    fields(run, ["status", "completedAt"]);
    check(statuses.includes(run.status));
    if (run.completedAt === null && run.status !== "COMPLETED") continue;
    const at = instant(run.completedAt);
    check(at >= registered);
    if (run.status === "COMPLETED") first = Math.min(first, at);
  }
  return first;
}

function firstPayment(payments, registered) {
  if (payments === null) return null; // History unavailable, as distinct from a measured zero.
  check(Array.isArray(payments));
  let first = Infinity;
  for (const row of payments) {
    fields(row, ["kind", "at", "storeEnvironment", "amountMinor"]);
    const at = instant(row.at);
    check(at >= registered && environments.includes(row.storeEnvironment));
    check(row.kind === "settled_charge" || row.kind === "grant");
    check(Number.isSafeInteger(row.amountMinor) && row.amountMinor >= 0);
    if (row.kind === "settled_charge" && row.storeEnvironment === "production" && row.amountMinor > 0) {
      first = Math.min(first, at);
    }
  }
  return first;
}

function ratio(n, d) {
  return n === null || d === 0 ? null : n / d;
}

export function conversionFunnel(input) {
  fields(input, ["registeredFrom", "registeredBefore", "observedBefore", "tenants"]);
  const start = instant(input.registeredFrom);
  const end = instant(input.registeredBefore);
  const cutoff = instant(input.observedBefore);
  check(start < end && end <= cutoff && Array.isArray(input.tenants));

  const seen = new Set();
  let registered = 0;
  let activated = 0;
  let paid = 0;
  let complete = true;
  for (const tenant of input.tenants) {
    fields(tenant, ["ordinal", "registeredAt", "runs", "payments"]);
    const { ordinal } = tenant;
    check(Number.isSafeInteger(ordinal) && ordinal > 0 && !seen.has(ordinal));
    seen.add(ordinal);
    const signup = instant(tenant.registeredAt);
    const success = firstSuccess(tenant.runs, signup);
    const payment = firstPayment(tenant.payments, signup);
    if (signup < start || signup >= end) continue;
    registered++;
    if (payment === null) complete = false;
    if (success >= cutoff) continue;
    activated++;
    // Find the first charge BEFORE checking order. A later renewal cannot repair the sequence.
    if (payment !== null && success < payment && payment < cutoff) paid++;
  }
  const paidAfterActivation = complete ? paid : null;
  return {
    unit: "tenant", registered, activated, paidAfterActivation,
    activatedPerRegistered: ratio(activated, registered),
    paidPerActivated: ratio(paidAfterActivation, activated),
    paidPerRegistered: ratio(paidAfterActivation, registered),
  };
}

if (import.meta.main) {
  try {
    const chunks = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      bytes += chunk.length;
      check(bytes <= 4 * 1024 * 1024);
      chunks.push(chunk);
    }
    const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    console.log(JSON.stringify(conversionFunnel(input)));
  } catch {
    // Even JSON syntax errors can contain parts of the original payload.
    console.error("Invalid conversion fixture. See docs/runbooks/conversion-funnel.md.");
    process.exitCode = 1;
  }
}
