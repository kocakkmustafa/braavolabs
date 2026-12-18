import { createHash } from "node:crypto";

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
};

export function webhookAad(conn: Binding) {
  return [conn.tenantId, "external_webhook", conn.id, conn.platform].join("|");
}

// Randomized encryption makes each replacement invalidate outstanding approvals.
export function webhookId(conn: Binding) {
  if (!usesWebhook(conn.platform) || !conn.enabled || !webhookCipher(conn.encryptedCredentials)) return null;
  return "wh_" + createHash("sha256").update(webhookAad(conn)).update(conn.encryptedCredentials).digest("hex").slice(0, 32);
}

export function allowedTarget(conn: Binding, action: string, target: string) {
  if (conn.enabled === false) return false;
  if (usesWebhook(conn.platform)) return action === "TRIGGER" && target === webhookId(conn);
  return /^[a-zA-Z0-9_-]{1,128}$/.test(target) && !target.startsWith("wh_");
}
