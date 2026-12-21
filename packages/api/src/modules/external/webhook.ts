import { createHash } from "node:crypto";
import { retryStopEnabled } from "./adapters/types";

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
};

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
  // execution, not a scenario; Make supports neither and the capability check refuses them.
  if (conn.platform === "MAKE" && ["TRIGGER", "PAUSE", "RESUME"].includes(action)) return target === makeScenario(conn.baseUrl);
  return true;
}

function makeScenario(baseUrl: string | undefined) {
  try {
    return baseUrl ? new URL(baseUrl).pathname.match(/\/scenarios\/(\d+)/)?.[1] ?? null : null;
  } catch {
    return null;
  }
}

// AJS-12: what an external_control approval was requested against. A digest, not
// the credential: the ciphertext and base URL are hashed with the row identity, so
// a connection edited, moved or re-keyed after the request no longer matches and
// the approved call is refused instead of reaching the new destination. Poll
// bookkeeping (updatedAt, cursor, lastError) is not bound.
export function controlBinding(conn: Binding) {
  const digest = createHash("sha256").update(JSON.stringify(["control-binding.v1", conn.tenantId, conn.id,
    conn.platform, conn.companyId ?? null, conn.baseUrl ?? "", conn.encryptedCredentials])).digest("hex").slice(0, 32);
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
  if (name !== "external_control") return input;
  const { connectionId, targetId, action } = (input ?? {}) as Record<string, unknown>;
  if (typeof connectionId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(connectionId) ||
      typeof targetId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(targetId) ||
      typeof action !== "string" ||
      !(retryStopEnabled() ? /^(TRIGGER|PAUSE|RESUME|RETRY|STOP)$/i : /^(TRIGGER|PAUSE|RESUME)$/i).test(action)) return {};
  return { connectionId, targetId, action };
}
