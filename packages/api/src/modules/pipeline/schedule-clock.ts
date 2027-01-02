// OTO-04: the time zone of one schedule, and the last planned start it missed while the server could not start it.
// Contract: schedule-clock.md. SCHEDULE_TIME_ZONES (default OFF) opens the setting, the mark and both in the answers;
// a zone that was stored while it was on keeps counting, so that switching it off moves no start.
import { defaultRepeatStrategy } from "bullmq";
import { env } from "../../config/env";
import { prisma } from "../../lib/db";
import { logger } from "../../lib/logger";
import { AppError } from "../../middleware/error";

export const scheduleClockEnabled = () => process.env.SCHEDULE_TIME_ZONES === "true";

/** A name such as Europe/Istanbul. No offsets: they know no summer time. */
const NAME = /^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/;

export function knownTimeZone(name: string): boolean {
  if (name.length > 64 || !NAME.test(name)) return false;
  try {
    // Both must know it: Intl shows the time, the scheduler's own strategy makes it.
    new Intl.DateTimeFormat("en", { timeZone: name });
    return defaultRepeatStrategy(0, { pattern: "0 0 * * *", tz: name }) !== undefined;
  } catch {
    return false;
  }
}

/** The zone a schedule runs in. */
export const zoneOf = (row: { scheduleTimeZone?: string | null }): string => row.scheduleTimeZone ?? env.SCHEDULER_TZ;

/** What a request stores for `timeZone`: nothing when it names none, null for the zone of the server. */
export function zoneToStore(timeZone: string | null | undefined, trigger: string): { scheduleTimeZone?: string | null } {
  if (timeZone === undefined) return {};
  if (!scheduleClockEnabled()) throw new AppError(400, "This server runs every schedule in its own time zone", undefined, "schedule_time_zone_off");
  if (trigger !== "SCHEDULED") throw new AppError(400, "Only a scheduled pipeline has a time zone", undefined, "schedule_time_zone_unscheduled");
  if (timeZone !== null && !knownTimeZone(timeZone)) throw new AppError(400, "Unknown time zone", undefined, "schedule_time_zone_unknown");
  return { scheduleTimeZone: timeZone };
}

type Clock = { trigger?: string; scheduleTimeZone?: string | null; scheduleMissedAt?: Date | null };

/** For the answers; nothing while the switch is off or for a pipeline without a schedule. */
export function clockFields(row: Clock) {
  if (!scheduleClockEnabled() || row.trigger !== "SCHEDULED") return {};
  return { scheduleClock: {
    timeZone: zoneOf(row),
    ownTimeZone: row.scheduleTimeZone ?? null,
    serverTimeZone: env.SCHEDULER_TZ,
    missedAt: row.scheduleMissedAt?.toISOString() ?? null,
  } };
}

/**
 * The newest planned start in [first, until]. `first` is a planned start. Halves the time between the two instead of
 * walking every start: a schedule of every second may have been down for days.
 */
export function lastStart(first: number, until: number, pattern: string, tz: string): number {
  const next = (from: number) => defaultRepeatStrategy(from, { pattern, tz }) as number | undefined;
  try {
    // A short stop, the usual case, misses one at most.
    if ((next(first) ?? Infinity) > until) return first;
    let low = first - 1;
    let high = until;
    let found = first;
    while (high - low > 500) {
      const middle = Math.floor((low + high) / 2);
      const start = next(middle);
      if (start !== undefined && start <= until) { low = middle; found = Math.max(found, start); } else high = middle;
    }
    return found;
  } catch {
    return first;
  }
}

/** Writes the mark; an older start never replaces a newer one. Best effort: a mark that fails changes no start. */
export async function markMissed(scope: { tenantId: string; pipelineId: string }, missedMs: number): Promise<void> {
  if (!scheduleClockEnabled()) return;
  const at = new Date(missedMs);
  try {
    await prisma.pipeline.updateMany({
      where: { id: scope.pipelineId, company: { tenantId: scope.tenantId }, OR: [{ scheduleMissedAt: null }, { scheduleMissedAt: { lt: at } }] },
      data: { scheduleMissedAt: at },
    });
  } catch (err) {
    logger.warn({ pipelineId: scope.pipelineId, err }, "Missed start of a schedule not marked");
  }
}
