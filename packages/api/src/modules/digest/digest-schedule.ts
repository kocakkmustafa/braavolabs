// SOH-09 b: write-time check of a digest's cron. Admission would only skip the
// extra fires later (digest_frequency); this refuses the schedule when it is set.
import { defaultRepeatStrategy } from "bullmq";
import * as cron from "node-cron";
import { env } from "../../config/env";
import { AppError } from "../../middleware/error";
import { parseDigestConfig } from "./digest-limit";

/** One value of a time field: `5`, `5-5`, `0/60`; a step without an end runs to the field's maximum, as in the scheduler. */
const PART = /^(?:(\*)|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/;

/** The distinct values of a seconds, minutes or hours field, or null when unreadable. */
function fieldValues(field: string, max: number): Set<number> | null {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = PART.exec(part);
    if (!match) return null;
    const [, star, from, to, step] = match;
    const low = star ? 0 : Number(from);
    const high = star || (step !== undefined && to === undefined) ? max : Number(to ?? from);
    const by = Number(step ?? 1);
    if (by < 1 || low > high || high > max) return null;
    for (let v = low; v <= high; v += by) values.add(v);
  }
  return values;
}

/**
 * True when `schedule` fires at one time of day only, so at most once a day
 * (23 h apart over a daylight-saving shift, above DIGEST_MIN_GAP_MS), and does
 * fire at all in the scheduler's own strategy. Days, months and weekdays are
 * free. An unreadable pattern is false. Two times a day are refused even when
 * they are 22 h apart: the next day's first fire would follow within hours.
 */
export function digestScheduleAllowed(schedule: string | null | undefined, from: number = Date.now(), tz: string = env.SCHEDULER_TZ): boolean {
  if (!schedule || !cron.validate(schedule)) return false;
  const fields = schedule.trim().split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return false;
  const [seconds, minutes, hours] = fields.length === 6 ? fields : ["0", ...fields];
  if (fieldValues(seconds, 59)?.size !== 1 || fieldValues(minutes, 59)?.size !== 1 || fieldValues(hours, 23)?.size !== 1) return false;
  try {
    const next = defaultRepeatStrategy(from, { pattern: schedule, tz });
    return next !== undefined && next > from;
  } catch {
    return false;
  }
}

/** Refuse a write that would leave a digest pipeline on a schedule it can never keep. */
export function assertDigestSchedule(resulting: { config: unknown; trigger: string; schedule: string | null | undefined; scheduleTimeZone?: string | null }): void {
  if (resulting.trigger !== "SCHEDULED" || parseDigestConfig(resulting.config) === null) return;
  if (digestScheduleAllowed(resulting.schedule, Date.now(), resulting.scheduleTimeZone ?? env.SCHEDULER_TZ)) return;
  throw new AppError(400, "A digest can run at most once a day. Choose a schedule with one time of day.",
    undefined, "digest_schedule_too_frequent");
}
