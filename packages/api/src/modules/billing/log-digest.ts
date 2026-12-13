import { createHash } from "node:crypto";

/** Log-safe correlation value: first 12 hex chars of an unsalted SHA-256.
 * Lets log lines for one tenant be matched without writing the raw id;
 * not a secret-grade mask (an id from a small or known set can be re-hashed). */
export function idDigest(id: string): string {
  return createHash("sha256").update(id).digest("hex").slice(0, 12);
}
