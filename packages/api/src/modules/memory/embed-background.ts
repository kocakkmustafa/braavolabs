import { embedMemoryItem } from "@ai-company-os/memory";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";

/**
 * Fire-and-forget embedding for a memory item that was just stored inside a
 * `tenantTx` (BRA-198). The memory package does not embed on a caller-supplied
 * transaction (it would run before commit and outlive the tx), so callers invoke
 * this AFTER the storing tx resolved. The embedding runs in its own tenantTx
 * (app.tenant_id bound) and the package re-verifies item -> tenant. Failures are
 * logged, never thrown — same non-blocking contract as before.
 */
export function embedInBackground(tenantId: string, memoryId: string): void {
  void tenantTx((tx) => embedMemoryItem(tenantId, memoryId, tx)).catch((err: unknown) =>
    logger.error(
      { memoryId, tenantId, error: (err as Error).message },
      "Failed to embed memory after store",
    ),
  );
}
