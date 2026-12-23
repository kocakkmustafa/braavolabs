"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { api, type TeamSeats } from "../../lib/api";
import { useLocalizedFailure } from "../../lib/localized-error";

/**
 * EK4-04: who has a Team seat. Shows nothing while the server has Team seats switched off (404) or the plan is not
 * Team. A member sees the own seat, a seat manager the list; every change names the revision that was on screen.
 */
export default function TeamSeatsPanel({ token, initial = null }: { token: string; initial?: TeamSeats | null }) {
  const t = useTranslations("app.billing.seats");
  const locale = useLocale();
  const describeFailure = useLocalizedFailure();
  const [seats, setSeats] = useState<TeamSeats | null>(initial);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; failed: boolean } | null>(null);
  const [wanted, setWanted] = useState("");
  const [asking, setAsking] = useState<number | null>(null);
  const working = useRef(false);

  const load = useCallback(() => api.teamSeats(token).then(setSeats).catch(() => { /* keep what is on screen; nothing before the first answer */ }), [token]);
  useEffect(() => { void load(); }, [load]);
  if (!seats || seats.state === "not-team") return null;

  async function run(work: () => Promise<string | null>) {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setNote(null);
    try {
      const text = await work();
      if (text) setNote({ text, failed: false });
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      setNote({ text: code === "SEATS_IN_USE" ? t("inUse") : code === "SEATS_STALE" ? t("stale") : describeFailure(err), failed: true });
      await load(); // somebody else may have changed the seats
    }
    working.current = false;
    setBusy(false);
  }
  const change = (action: "assign" | "revoke", userId: string) => run(async () => {
    const next = await api.changeTeamSeats(token, seats!.revision, [{ action, userId }]);
    setSeats(next);
    return next.store === "pending" ? t("storeLater") : null;
  });
  const refresh = () => run(async () => {
    const next = await api.refreshTeamSeats(token);
    setSeats(next);
    return next.unread > 0 ? t("unread") : null;
  });
  const buy = (quantity: number) => run(async () => {
    setAsking(null);
    const { changed } = await api.changeTeamSeatQuantity(token, quantity, seats!.stripeQuantity!);
    return changed ? t("quantityLater") : null;
  });

  const members = seats.members;
  const used = members?.filter((m) => m.seat !== "none").length ?? 0;
  const bought = seats.stripeQuantity ?? null;
  const number = Number(wanted);
  const valid = Number.isSafeInteger(number) && number >= 1 && number !== bought;
  return (
    <section aria-labelledby="team-seats-title" className="bv-glass p-6 mb-[18px]" data-testid="team-seats">
      <div className="flex flex-wrap items-center justify-between gap-3 mb-2">
        <h2 id="team-seats-title" className="bv-title uppercase tracking-wider">{t("title")}</h2>
        {members && (
          <button type="button" className="bv-btn bv-btn-sm bv-btn-ghost min-h-11" disabled={busy} onClick={() => void refresh()}>{t("refresh")}</button>
        )}
      </div>
      {(seats.hasSeat || !seats.canStart || !members) && (
        <p className="bv-body text-on-surface">{t(seats.hasSeat ? "youHave" : seats.canStart ? "unknown" : "youHaveNot")}</p>
      )}
      {members && (
        <p className="bv-caption mt-1">
          {seats.capacity === null ? t("unknown") : t("used", { used, total: seats.capacity })}
          {seats.monthlyUsdEstimate != null && ` ${t("estimate", {
            price: new Intl.NumberFormat(locale, { style: "currency", currency: "USD" }).format(seats.monthlyUsdEstimate) })}`}
        </p>
      )}
      <p role="status" className={`text-sm mt-2 min-h-5 ${note?.failed ? "text-error" : "text-on-surface-variant"}`}>{note?.text}</p>

      {members && (
        <ul className="mt-2">
          {members.map((m) => {
            const name = m.name || m.email;
            return (
              <li key={m.id} className="flex flex-wrap items-center gap-3 py-[10px] border-b" style={{ borderColor: "var(--color-outline-variant)" }}>
                <span className="bv-body text-on-surface flex-1 min-w-0 break-words">
                  {name}
                  <span className="bv-caption block">{t(m.purchaser ? "buyer" : m.seat)}</span>
                </span>
                {!m.purchaser && (m.seat === "none" ? (
                  <button type="button" className="bv-btn bv-btn-sm bv-btn-primary min-h-11" disabled={busy || !seats.canAssign}
                    aria-label={t("giveTo", { name })} onClick={() => void change("assign", m.id)}>{t("give")}</button>
                ) : (
                  <button type="button" className="bv-btn bv-btn-sm bv-btn-ghost min-h-11" disabled={busy}
                    aria-label={t("takeFrom", { name })} onClick={() => void change("revoke", m.id)}>{t("take")}</button>
                ))}
              </li>
            );
          })}
        </ul>
      )}

      {bought !== null && (asking === null ? (
        <form className="flex flex-wrap items-end gap-3 mt-4" onSubmit={(e) => { e.preventDefault(); if (valid && !busy) setAsking(number); }}>
          <label className="bv-caption flex flex-col gap-1">
            {t("quantity", { count: bought })}
            <input type="number" inputMode="numeric" min={1} step={1} value={wanted} onChange={(e) => setWanted(e.target.value)}
              className="bv-input w-32 min-h-11" />
          </label>
          <button type="submit" className="bv-btn bv-btn-sm bv-btn-primary min-h-11" disabled={busy || !valid}>{t("change")}</button>
        </form>
      ) : (
        <div role="group" aria-labelledby="team-seats-ask" className="mt-4">
          <p id="team-seats-ask" className="text-sm text-on-surface mb-3">{t("ask", { from: bought, to: asking })}</p>
          <div className="flex flex-wrap gap-3">
            <button type="button" autoFocus className="bv-btn bv-btn-sm bv-btn-ghost min-h-11" onClick={() => setAsking(null)}>{t("cancel")}</button>
            <button type="button" className="bv-btn bv-btn-sm bv-btn-primary min-h-11" onClick={() => void buy(asking)}>{t("askYes")}</button>
          </div>
        </div>
      ))}
    </section>
  );
}
