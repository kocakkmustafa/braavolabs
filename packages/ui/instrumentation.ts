import type { Instrumentation } from "next";

/**
 * Next.js 15 instrumentation hook: starts the crash reports of the Node and the edge runtime before the first request.
 *
 * The browser starts its own only after the account said yes (lib/crash-reports.ts). Without a DSN (dev, a self-hosted
 * operator who did not set one) nothing is started and nothing is sent.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
  }

  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

/** A fault while a page or a route is answered. Of the request only what decides whether it may be reported is read. */
export const onRequestError: Instrumentation.onRequestError = async (error, request, context) => {
  const { reportRequestFault } = await import("./lib/crash-reports-server");
  await reportRequestFault(error, request.headers, context.routePath);
};
