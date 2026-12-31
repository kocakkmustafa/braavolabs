/** Crash reports of the edge runtime (middleware.ts), started by instrumentation.ts. What may leave: lib/crash-reports-server.ts. */
import { startServerReports } from "./lib/crash-reports-server";
import { resolveSentryRelease } from "./lib/sentry-csp";

// Empty SENTRY_RELEASE counts as unset; fall back to the image commit.
startServerReports(resolveSentryRelease(process.env.SENTRY_RELEASE, process.env.NEXT_PUBLIC_SENTRY_RELEASE));
