/**
 * Sentry helpers shared by the CSP builders and the Sentry init files.
 *
 * Kept free of Node-only imports so it can run in the Next.js edge runtime
 * (middleware) as well as in the browser and server bundles.
 */

/**
 * Returns the HTTPS origin events are sent to for a Sentry DSN
 * (`https://<key>@<host>/<project>`), or null when the DSN is missing or
 * malformed. Only a plain https origin is ever returned: no wildcard, no
 * credentials, no path.
 */
export function parseSentryIngestOrigin(rawDsn: string | null | undefined): string | null {
  const candidate = rawDsn?.trim();
  if (!candidate) return null;

  let dsn: URL;
  try {
    dsn = new URL(candidate);
  } catch {
    return null;
  }

  // A DNS hostname only: URL parsing accepts ";", "," and quotes in the host,
  // which would let a malformed DSN inject extra CSP directives or policies.
  if (dsn.protocol !== "https:" || !/^[a-z0-9.-]+$/i.test(dsn.hostname)) return null;
  return dsn.origin;
}

/** The `connect-src` source list entry for the Sentry DSN, empty when none. */
export function sentryConnectSources(rawDsn: string | null | undefined): readonly string[] {
  const origin = parseSentryIngestOrigin(rawDsn);
  return origin ? [origin] : [];
}

/**
 * Release name for Sentry: an explicit `SENTRY_RELEASE` wins; otherwise the
 * commit SHA baked into the image at build time. Empty strings count as unset
 * (Compose passes `SENTRY_RELEASE=` through as an empty value).
 */
export function resolveSentryRelease(
  explicitRelease: string | null | undefined,
  bakedCommit: string | null | undefined,
): string | undefined {
  return explicitRelease?.trim() || bakedCommit?.trim() || undefined;
}
