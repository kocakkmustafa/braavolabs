/**
 * Crash reports of the web server and of its edge runtime. The web server cannot know the account behind a request, so
 * it cannot ask for a yes: it reports only what fails on the public pages for a visitor without a session. Everything
 * else stays in its own log.
 */
import * as Sentry from "@sentry/nextjs";
import { clearToSend, faultOnly, REPORTS_ONLY, sendOnlyCleared } from "@ai-company-os/core";
import { surfaceForHost } from "./surface-domain";

/** Set on a report by `reportRequestFault`, the only one that may leave. */
const DECIDED = Symbol("decided");
type Headers = Record<string, string | string[] | undefined>;

export function startServerReports(release: string | undefined): void {
  const dsn = process.env.SENTRY_DSN ?? process.env.NEXT_PUBLIC_SENTRY_DSN;
  if (!dsn) return;
  sendOnlyCleared(Sentry.init({
    ...REPORTS_ONLY,
    dsn,
    release,
    environment: process.env.NODE_ENV,
    // Control flow of Next.js, not faults.
    ignoreErrors: ["NEXT_NOT_FOUND", "NEXT_REDIRECT", "DYNAMIC_SERVER_USAGE"],
    integrations: (defaults) => defaults.filter(({ name }) => ["InboundFilters", "LinkedErrors", "DistDirRewriteFrames"].includes(name)),
    beforeBreadcrumb: () => null,
    beforeSendTransaction: () => null,
    beforeSend(event, hint) {
      try {
        return (hint?.data as { [DECIDED]?: boolean } | undefined)?.[DECIDED] === true ? clearToSend(faultOnly(event)) : null;
      } catch {
        return null; // the SDK would report a fault of this hook past the hook
      }
    },
  }));
}

/** No session came with the request, and the page is one that has none. */
function withoutPerson(headers: Headers): boolean {
  const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value.join(";") : value ?? "");
  return surfaceForHost(first(headers.host)) === "public"
    && !headers.authorization
    && !/(?:^|;)\s*bv_(?:access|refresh)_token=/.test(first(headers.cookie));
}

export async function reportRequestFault(error: unknown, headers: Headers, routePath: string): Promise<void> {
  if (!withoutPerson(headers)) return;
  // "/blog/[slug]" as "/blog/:slug": the pattern, never the address.
  const route = routePath.replace(/\[+(?:\.{3})?(\w+)\]+/g, ":$1");
  Sentry.captureException(error, { data: { [DECIDED]: true }, captureContext: { tags: { route } } });
  await Sentry.flush(2_000);
}
