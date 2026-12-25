export const RESUME_SWEEP_INTERVAL_MS = 60_000;
export const RESUME_SWEEP_BATCH = 50;
/** A decision older than this is not continued by the sweeper any more. */
export const RESUME_MAX_AGE_MS = 24 * 60 * 60_000;

/**
 * What one tick looks at, from a list with the newest first: half of it always the newest, so that marks that keep failing cannot
 * hold back a run that was just approved, and half going on through the older ones tick by tick, so that none is left out for ever.
 */
export function batchOf<T>(newestFirst: T[], now: number): T[] {
  if (newestFirst.length <= RESUME_SWEEP_BATCH) return newestFirst;
  const half = RESUME_SWEEP_BATCH / 2;
  const older = newestFirst.slice(half);
  const from = (Math.floor(now / RESUME_SWEEP_INTERVAL_MS) * half) % older.length;
  return [...newestFirst.slice(0, half), ...[...older, ...older].slice(from, from + half)];
}
