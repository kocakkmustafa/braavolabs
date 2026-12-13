// BRA-144: the seed writes fixed demo rows; it must never run against production-like targets.
// Refused: NODE_ENV=production, a missing DATABASE_URL, a database name containing "prod", and any
// host other than localhost/127.0.0.1/::1 unless SEED_DATABASE_IS_DISPOSABLE=1 (the override never
// lifts NODE_ENV=production and never lifts a "prod" database name).

/** @param {Record<string, string | undefined>} env */
export function assertSeedAllowed(env) {
  if (String(env.NODE_ENV ?? "").trim().toLowerCase() === "production") throw new Error("Seed refused: NODE_ENV=production");
  const raw = env.DATABASE_URL;
  if (!raw) throw new Error("Seed refused: DATABASE_URL is not set");
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("Seed refused: DATABASE_URL is not a valid URL");
  }
  const db = decodeURIComponent(url.pathname.replace(/^\//, "")).toLowerCase();
  if (/prod/.test(db)) throw new Error("Seed refused: database name looks like production");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const local = host === "localhost" || host === "127.0.0.1" || host === "::1";
  if (!local && env.SEED_DATABASE_IS_DISPOSABLE !== "1") {
    throw new Error("Seed refused: database host is not local (set SEED_DATABASE_IS_DISPOSABLE=1 for a disposable remote database)");
  }
}
