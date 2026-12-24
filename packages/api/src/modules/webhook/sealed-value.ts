import { decryptForTenant, encryptForTenant } from "../../lib/encryption";
import { logger } from "../../lib/logger";

// Opening a value runs scrypt (~50 ms, blocking) and /hooks is unauthenticated: open each ciphertext
// once per process. The key includes the AAD, so a copied ciphertext never reuses another row's
// result. Failures are remembered too. A revoked or replaced value is no longer read from where it is
// stored, so its entry is never asked for again.
const OPENED_MAX = 500;
const opened = new Map<string, string | null>();

/** The plain value, or undefined when it cannot be opened (logged without the value). */
export function openSealed(sealed: string, tenantId: string, aad: string): string | undefined {
  const key = `${aad}|${sealed}`;
  let value = opened.get(key);
  if (value === undefined) {
    try {
      value = decryptForTenant(sealed, tenantId, aad);
    } catch {
      logger.warn({ tenantId, bound: aad }, "Webhook credential cannot be opened");
      value = null;
    }
    if (opened.size >= OPENED_MAX) opened.delete(opened.keys().next().value as string);
    opened.set(key, value);
  }
  return value ?? undefined;
}

export const seal = (value: string, tenantId: string, aad: string): string => encryptForTenant(value, tenantId, aad);
