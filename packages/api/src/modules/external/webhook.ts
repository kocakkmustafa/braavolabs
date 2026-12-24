import { createHash } from "node:crypto";
import { isMakeHost, retryStopEnabled } from "./adapters/types";

// Existing credentials are versioned base64 ciphertexts. Keep the two
// ciphertexts independent so polling never has to decrypt a webhook.
const separator = "|hook1|";
export function pollCredential(value: string) {
  return value.split(separator, 1)[0];
}

export function bindWebhook(value: string, encrypted: string | null) {
  const key = pollCredential(value);
  return encrypted ? key + separator + encrypted : key;
}

export function webhookCipher(value: string) {
  return value.split(separator)[1];
}

export function usesWebhook(platform: string) {
  return platform === "GENERIC" || platform === "ZAPIER";
}

type Binding = {
  tenantId: string;
  id: string;
  platform: string;
  enabled?: boolean;
  encryptedCredentials: string;
  baseUrl?: string;
  companyId?: string | null;
  // ENT-10: moves on every configuration change (also disable and re-enable), never on a poll.
  configVersion?: bigint | number | string | null;
};

/** The connections the acting company may use: tenant-wide ones and its own. Without a company, tenant-wide only. */
export function companyScope(companyId?: string | null) {
  return companyId ? [{ companyId: null }, { companyId }] : [{ companyId: null }];
}

export function webhookAad(conn: Binding) {
  return [conn.tenantId, "external_webhook", conn.id, conn.platform].join("|");
}

// Randomized encryption makes each replacement invalidate outstanding approvals.
export function webhookId(conn: Binding) {
  if (!usesWebhook(conn.platform) || !conn.enabled || !webhookCipher(conn.encryptedCredentials)) return null;
  const digest = createHash("sha256").update(webhookAad(conn)).update(conn.encryptedCredentials).digest("hex").slice(0, 32);
  // Avoid the approval renderer’s 32-character secret-hex filter.
  return `wh_${digest.slice(0, 16)}_${digest.slice(16)}`;
}

export function allowedTarget(conn: Binding, action: string, target: string) {
  if (conn.enabled === false) return false;
  if (usesWebhook(conn.platform)) return action === "TRIGGER" && target === webhookId(conn);
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(target) || target.startsWith("wh_")) return false;
  // AJS-12: a Make connection is one scenario (its logs URL); the account key can
  // reach others, so only that scenario is a valid target. RETRY/STOP name an
  // execution of it (OTO-03): n8n-authority.ts binds the mirrored row to that scenario.
  if (conn.platform === "MAKE" && ["TRIGGER", "PAUSE", "RESUME"].includes(action)) return target === makeScenario(conn.baseUrl);
  return true;
}

/** The one scenario a Make connection stands for. */
export function makeScenario(baseUrl: string | undefined) {
  try {
    if (!baseUrl) return null;
    const url = new URL(baseUrl);
    // A connection stored with a non-Make host (before the allow-list) names no scenario any more.
    return isMakeHost(url) ? url.pathname.match(/\/scenarios\/(\d+)/)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

// AJS-12: what an external_control approval was requested against. A digest, not
// the credential: the ciphertext and base URL are hashed with the row identity, so
// a connection edited, moved or re-keyed after the request no longer matches and
// the approved call is refused instead of reaching the new destination. Poll
// bookkeeping (updatedAt, cursor, lastError) is not bound; configVersion and enabled are.
export function controlBinding(conn: Binding) {
  const digest = createHash("sha256").update(JSON.stringify(["control-binding.v2", conn.tenantId, conn.id,
    conn.platform, conn.companyId ?? null, conn.baseUrl ?? "", conn.encryptedCredentials,
    // A disable and re-enable (or any other edit) draws a new version, so it is noticed although the rest is equal again.
    conn.configVersion == null ? "" : String(conn.configVersion), conn.enabled === false])).digest("hex").slice(0, 32);
  // Same shape as webhookId: stays clear of the approval renderer's secret-hex filter.
  return `cb_${digest.slice(0, 16)}_${digest.slice(16)}`;
}

/** The approval's stored binding still names this connection and an allowed target. */
export function boundTarget(conn: Binding, meta: Record<string, unknown>) {
  return typeof meta.binding === "string" && meta.binding === controlBinding(conn) &&
    typeof meta.action === "string" && typeof meta.targetId === "string" &&
    allowedTarget(conn, meta.action, meta.targetId);
}

// Normalize before model replay, checkpoints and tool-call persistence, including
// refused calls. Never carry through extra fields from provider arguments.
export function controlInput(name: string, input: unknown) {
  if (name === "list_webhook_targets") return {};
  if (name === "list_external_automations") {
    const { connectionId } = (input ?? {}) as Record<string, unknown>;
    return typeof connectionId === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(connectionId) ? { connectionId } : {};
  }
  if (name !== "external_control") return input;
  const { connectionId, targetId, action } = (input ?? {}) as Record<string, unknown>;
  if (typeof connectionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(connectionId) ||
      typeof targetId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetId) ||
      typeof action !== "string" ||
      !(retryStopEnabled() ? /^(TRIGGER|PAUSE|RESUME|RETRY|STOP)$/i : /^(TRIGGER|PAUSE|RESUME)$/i).test(action)) return {};
  return { connectionId, targetId, action };
}
