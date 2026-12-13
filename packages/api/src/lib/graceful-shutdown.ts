import type { Server } from "node:http";

export interface HttpCloserOptions {
  /** Max time to wait for in-flight requests before dropping connections. */
  timeoutMs?: number;
  onTimeout?: () => void;
}

/**
 * Returns an idempotent closer: stops accepting new connections, closes idle
 * keep-alive sockets, waits for in-flight requests (bounded), then drops
 * whatever is left (e.g. long-lived SSE streams). Repeated calls return the
 * same promise and never close twice.
 */
export function createHttpCloser(
  server: Server,
  opts: HttpCloserOptions = {},
): () => Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 12_000;
  let pending: Promise<void> | null = null;

  return () => {
    if (pending) return pending;
    pending = new Promise<void>((resolve) => {
      if (!server.listening) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        opts.onTimeout?.();
        server.closeAllConnections?.();
      }, timeoutMs);
      server.close(() => {
        clearTimeout(timer);
        resolve();
      });
      server.closeIdleConnections?.();
    });
    return pending;
  };
}
