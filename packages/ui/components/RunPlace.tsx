"use client";
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { arrivedAt, detailPlace, listPlace, type RunPlaceView } from "../lib/runPlace";

/** MOB-04: the place of work of a running job. Nothing for an old answer or a server with the switch off; "unknown" only on the page of one run. */
export default function RunPlace({ run, detail = false }: { run: object; detail?: boolean }) {
  const arrived = arrivedAt(run);
  const place = arrived === undefined ? null : detail ? detailPlace(run, arrived) : listPlace(run, arrived);
  return place ? <Mark place={place} /> : null;
}

function Mark({ place }: { place: RunPlaceView }) {
  const t = useTranslations("app.runPlace");
  const [, redraw] = useState(0);
  const { until } = place;
  useEffect(() => {
    const again = () => redraw((n) => n + 1);
    const timer = setTimeout(again, Math.max(0, until - Date.now()) + 1);
    // A timer can sleep with the tab: look at the age again when it comes back.
    document.addEventListener("visibilitychange", again);
    return () => { clearTimeout(timer); document.removeEventListener("visibilitychange", again); };
  }, [until]);
  if (Date.now() >= until) return null;
  return (
    <span data-testid="run-place" style={{ display: "block", fontSize: 12, color: "var(--color-on-surface-variant)" }}>
      {t("label")}: {t(place.host)}{place.computer ? <> <bdi dir="ltr">{place.computer}</bdi></> : null}
    </span>
  );
}
