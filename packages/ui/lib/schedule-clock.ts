/** OTO-04: the clock of a schedule as the server sends it; absent while its switch is off. */
export interface ScheduleClock {
  /** The zone the schedule runs in. */
  timeZone: string;
  /** The zone chosen for it, null for the one of the server. */
  ownTimeZone: string | null;
  serverTimeZone: string;
  /** The newest planned start the server was not there for. */
  missedAt: string | null;
}

/** The choices of the form: the person's own zone and the stored one first, then all the browser knows. */
export function zoneChoices(stored: string | null, own: string): string[] {
  let known: string[] = [];
  try { known = Intl.supportedValuesOf("timeZone"); } catch { /* An older browser: the two above are left. */ }
  return [...new Set([own, ...(stored ? [stored] : []), "UTC", ...known])];
}

/** Is the missed start still the last thing that happened to the schedule? */
export function missedLast(clock: ScheduleClock | undefined, lastRunAt: string | null | undefined): boolean {
  if (!clock?.missedAt) return false;
  return !lastRunAt || Date.parse(clock.missedAt) > Date.parse(lastRunAt);
}
