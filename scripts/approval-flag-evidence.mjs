// BRA-012 evidence input. Check one filtered API snapshot against BRA-165.
// Usage and limits: docs/runbooks/approval-flag-evidence.md
const order = ["JOB_STATE_DUAL_WRITE", "EXACT_ACTION_APPROVAL", "STEP_APPROVAL_GATE"];

// Only the filtered shapes emitted by the env-inventory probe may accompany
// the three flags. Host presence ("var") says nothing about an API value.
const hostNames = new Set([
  "APPLE_BUNDLE_ID", "APPLE_ASN_ACCEPTED_ENVIRONMENTS", "IAP_DELIVERY_RELIABILITY_ENABLED",
  "IAP_REVERIFY_ENABLED", "IAP_REVERIFY_DRY_RUN", "IAP_REVERIFY_SHADOW", "EXACT_ACTION_APPROVAL",
]);
const otherFlags = new Set([
  "AUTH_COOKIE_MODE", "TENANT_CONTEXT_FAIL_CLOSED", "BYPASS_BILLING", "OFFLINE_MODE",
  "TENANT_REPOS_ENABLED", "AGENT_QUOTA_ENABLED", "WORKTREE_PLAN_ENABLED", "IAP_DELIVERY_RELIABILITY_ENABLED",
  "IAP_SILENT_RESTORE_ENABLED", "IAP_REVERIFY_ENABLED", "IAP_REVERIFY_DRY_RUN", "IAP_REVERIFY_SHADOW",
  "GOOGLE_PURCHASE_LINEAGE_ENABLED", "OUTBOUND_EMAIL_ENABLED", "OUTREACH_SEQUENCES_ENABLED",
  "VOICE_AGENT_ENABLED", "DEPLOY_MERGE_TOOLS_ENABLED", "RLS_BIND_SYSTEM_SCOPE",
]);
const presenceOnly = new Set([
  "RUNTIME_DATABASE_URL", "SENTRY_DSN", "SENDGRID_API_KEY", "BACKUP_S3_BUCKET", "VOYAGE_API_KEY",
  "TAVILY_API_KEY", "SERPER_API_KEY", "BRAVE_API_KEY", "APPLE_ISSUER_ID", "APPLE_KEY_ID",
  "APPLE_PRIVATE_KEY", "APPLE_BUNDLE_ID", "APPLE_SHARED_SECRET", "HEALTH_PROBE_KEY",
]);

function metadata(name, value) {
  if (name.startsWith("host_env:")) return hostNames.has(name.slice(9)) && ["var", "yok"].includes(value);
  if (name === "proxy") return ["yok", "nginx", "caddy", "traefik", "birden-fazla", "bilinmiyor"].includes(value);
  if (name === "apple_bundle_id_matches_expected") return ["true", "false", "unavailable"].includes(value);
  if (otherFlags.has(name)) return ["true", "false", "unset", "other"].includes(value);
  return presenceOnly.has(name) && ["set", "empty", "unset"].includes(value);
}

export function approvalSnapshot(input) {
  const seen = new Set();
  const values = new Map();
  for (const line of input.replace(/\r?\n$/, "").split(/\r?\n/)) {
    const [name, value, extra] = line.split("=", 3);
    if (extra !== undefined || seen.has(name)) return null;
    seen.add(name);
    if (order.includes(name)) {
      if (value !== "true" && value !== "false") return null;
      values.set(name, value === "true");
    } else if (!metadata(name, value)) return null;
  }
  if (values.size !== order.length) return null;
  // Only a contiguous prefix can be enabled. One snapshot cannot prove history.
  const flags = Object.fromEntries(order.map(name => [name, values.get(name)]));
  const consistent = order.every((name, i) => i === 0 || !flags[name] || flags[order[i - 1]]);
  return { status: consistent ? "consistent" : "out-of-order", flags };
}

async function readSnapshot() {
  if (process.argv.length !== 2 || process.stdin.isTTY) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 16 * 1024) return null;
    chunks.push(chunk);
  }
  return approvalSnapshot(Buffer.concat(chunks).toString("utf8"));
}

if (import.meta.main) {
  // Never include input, arguments or exception text in the report.
  const result = await readSnapshot().catch(() => null);
  console.log(JSON.stringify({ scope: "api-container", ...(result ?? { status: "indeterminate" }) }));
  process.exitCode = !result ? 2 : result.status === "consistent" ? 0 : 1;
}
