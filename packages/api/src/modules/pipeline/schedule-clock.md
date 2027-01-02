# The clock of a schedule (OTO-04)

Switch: `SCHEDULE_TIME_ZONES`, default OFF, read by the API (it registers the schedules and takes their ticks).

## Time zone

- `pipelines.schedule_time_zone`: an IANA name, or empty for the zone of the server (`SCHEDULER_TZ`). The cron is read in that
  zone by the scheduler itself, so a daily start keeps its time of day over a change of the clocks.
- Set with `timeZone` in `POST /pipelines` and `PATCH /pipelines/:id`; `null` goes back to the zone of the server. Refused with 400:
  `schedule_time_zone_off` (switch off), `schedule_time_zone_unscheduled` (no schedule), `schedule_time_zone_unknown` (no such
  name; offsets such as `+03:00` are none).
- A new zone is a changed schedule: it starts the count of failures anew (`SCHEDULE_FAILURE_POLICY`) and belongs to what the
  owner of a computer agreed to (`schedule-session.ts`).
- A zone that is stored counts also when the switch is off again: nobody's start moves. Templates, team files and signed bundles
  carry the cron without the zone.

## Missed start

- `pipelines.schedule_missed_at`: the newest planned start that the server could not start because it, or Redis, was down. It is a
  mark only: nothing is started later in its place.
- Written at the start of the API (the scheduler still holds a planned start that has passed), by the tick that arrives for a
  start from before that, and by a tick that is skipped because the slot could not be claimed. The activity log has the skip
  (`missed_slot`, `dedup_unavailable`).
- Not marked: a start that was skipped on purpose (paused, limit reached, last run still going; these are in the activity log),
  one that fell while the API ran and only PostgreSQL was down, and anything Redis lost together with its schedules.

## Answers

`GET /pipelines`, `/pipelines/scheduled`, `/pipelines/:id` and the answers of create and change have, for a schedule and with the
switch on, `scheduleClock: { timeZone, ownTimeZone, serverTimeZone, missedAt }`: the zone it runs in, the chosen one or null, that
of the server, and the mark or null. Without it a client offers no choice.
