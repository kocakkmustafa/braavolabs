"use client";

import { useId } from "react";
import { useLocale, useTranslations } from "next-intl";
import { currentTimeZone, formatDateTime } from "../../i18n/locales";
import { missedLast, zoneChoices, type ScheduleClock } from "../../lib/schedule-clock";

/** OTO-04: the zone a schedule runs in. An empty value is the zone of the server. */
export function ScheduleZoneField({ clock, value, onChange }: { clock: ScheduleClock; value: string; onChange: (next: string) => void }) {
  const t = useTranslations("app.scheduleClock");
  const id = useId();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <label className="bv-caption" htmlFor={id}>{t("zone")}</label>
      <select
        id={id} value={value} onChange={(e) => onChange(e.target.value)}
        style={{ width: "100%", minHeight: 36, padding: "8px 10px", borderRadius: 10, fontSize: 13, color: "var(--color-on-surface)", background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)" }}
      >
        <option value="">{t("serverZone", { zone: clock.serverTimeZone })}</option>
        {zoneChoices(clock.ownTimeZone, currentTimeZone()).map((zone) => <option key={zone} value={zone}>{zone}</option>)}
      </select>
    </div>
  );
}

/** The zone beside the schedule and, in words, the start that was missed, at the hour the schedule names. */
export function ScheduleClockNote({ clock }: { clock: ScheduleClock }) {
  const t = useTranslations("app.scheduleClock");
  const locale = useLocale();
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12, lineHeight: 1.4, color: "var(--color-on-surface-variant)", overflowWrap: "anywhere" }}>
      <span>{t("zone")}: <bdi>{clock.timeZone}</bdi></span>
      {clock.missedAt && (
        <span>{t("missed", { time: formatDateTime(clock.missedAt, locale, { timeZone: clock.timeZone, dateStyle: "medium", timeStyle: "short" }) })}</span>
      )}
    </div>
  );
}

/** In a list: only until the schedule has started again. */
export function MissedPill({ clock, lastRunAt }: { clock?: ScheduleClock; lastRunAt?: string | null }) {
  const t = useTranslations("app.scheduleClock");
  return missedLast(clock, lastRunAt) ? <span className="bv-pill bv-pill-amber">{t("missedPill")}</span> : null;
}
