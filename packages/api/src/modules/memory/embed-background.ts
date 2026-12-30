import { embedMemoryItemOutsideTx } from "@ai-company-os/memory";
import { tenantTx } from "../../lib/db";
import { logger } from "../../lib/logger";

/**
 * Fire-and-forget embedding for a memory item that was just stored inside a
 * `tenantTx` (BRA-198). The memory package does not embed on a caller-supplied
 * transaction (it would run before commit and outlive the tx), so callers invoke
 * this AFTER the storing tx resolved.
 *
 * BRA-202: the provider call (Voyage fetch, bounded by a timeout) runs OUTSIDE any
 * transaction: a short tenantTx reads the content, the embedding is generated with
 * no connection held, and a second short tenantTx stores it (app.tenant_id bound
 * both times; the package re-verifies item -> tenant). Failures are logged, never
 * thrown — same non-blocking contract as before.
 */
export function embedInBackground(tenantId: string, memoryId: string): void {
  void embedMemoryItemOutsideTx(tenantId, memoryId, (fn) => tenantTx(fn)).catch((err: unknown) => {
    // BRA-222: a dimension mismatch (the model's width is not the column's) is a configuration fault that
    // affects EVERY write, not a transient error: it is logged under its own code and message
    // so it is findable, never folded into a generic "Failed to embed" line.
    // (Matched by `code`, not instanceof: the memory package is mocked wholesale in API tests.)
    if ((err as { code?: unknown } | null)?.code === "MEMORY_SEARCH_DISABLED") {
      logger.warn(
        { memoryId, tenantId, code: "MEMORY_SEARCH_DISABLED" },
        "Memory not embedded: memory search is disabled (no embedding key)",
      );
      return;
    }
    const dim = err as { code?: unknown; actual?: unknown; source?: unknown; message?: unknown };
    if (dim && dim.code === "EMBEDDING_DIM_MISMATCH") {
      logger.error(
        { memoryId, tenantId, code: dim.code, actual: dim.actual, source: dim.source, error: dim.message },
        "Memory NOT embedded: embedding dimension does not fit memory_embeddings.embedding_v2",
      );
      return;
    }
    logger.error(
      { memoryId, tenantId, error: (err as Error).message },
      "Failed to embed memory after store",
    );
  });
}
