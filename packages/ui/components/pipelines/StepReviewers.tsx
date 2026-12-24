"use client";

import { useId, useRef } from "react";
import { useTranslations } from "next-intl";
import type { StepDraft } from "../../lib/stage-gates";
import { hasReviewers, MAX_REVIEWERS, movedReviewer, reviewersOf, setReviewers, type ReviewerChoice } from "../../lib/step-reviewers";

const small = { margin: 0, fontSize: 12, lineHeight: 1.4, color: "var(--color-on-surface-variant)" } as const;
const iconButton = { minWidth: 32, minHeight: 32, padding: 4, border: "none", background: "transparent", color: "var(--color-on-surface-variant)", cursor: "pointer" } as const;

/** EKP-08: who reviews this step, in which order. `choice` undefined: still loading; null: it could not be read. */
export function StepReviewers({ draft, index, choice, onChange }: {
  draft: StepDraft[]; index: number; choice: ReviewerChoice | null | undefined; onChange: (next: StepDraft[]) => void;
}) {
  const t = useTranslations("app.pipelineDetail.reviewers");
  const word = useTranslations("app.pipelineDetail");
  const signed = useTranslations("app.orderedReviews");
  const note = useId();
  const group = useRef<HTMLFieldSetElement>(null);
  const step = draft[index];
  const ids = reviewersOf(step.config);
  const chosen = ids ?? [];
  const change = (next: string[]) => onChange(setReviewers(draft, index, next));
  const able = new Map(choice?.candidates.map((one) => [one.userId, one.name]));
  const lost = new Map(choice?.lost.map((one) => [one.userId, one.name]));
  const free = choice?.candidates.filter((one) => !chosen.includes(one.userId)) ?? [];
  return (
    <fieldset ref={group} tabIndex={-1} aria-describedby={note} style={{ flex: "1 1 100%", minWidth: 0, margin: 0, padding: 0, border: "none" }}>
      <legend style={{ padding: 0, marginBottom: 4, fontSize: 13, color: "var(--color-on-surface)" }}>{signed("reviewers")}</legend>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {ids === null && (
          <div role="alert" style={{ ...small, color: "var(--color-error)" }}>
            {t("unreadable")}{" "}
            <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" onClick={() => change([])}>{word("remove")}</button>
          </div>
        )}
        {chosen.length > 0 && (
          <ol style={{ listStyle: "none", margin: 0, padding: 0 }}>
            {chosen.map((id, at) => {
              const name = able.get(id) ?? lost.get(id) ?? (choice ? signed("unknownPerson") : "…");
              // aria-disabled, not disabled: a reviewer moved to an end must not take the keyboard focus away.
              const buttons = [
                { label: word("moveUp"), icon: "arrow_upward", off: at === 0, press: () => change(movedReviewer(chosen, at, -1)) },
                { label: word("moveDown"), icon: "arrow_downward", off: at === chosen.length - 1, press: () => change(movedReviewer(chosen, at, 1)) },
                { label: word("remove"), icon: "close", off: false, press: () => { change(chosen.filter((one) => one !== id)); group.current?.focus(); } },
              ];
              return (
                <li key={id} style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4, minHeight: 36, fontSize: 13, color: "var(--color-on-surface)" }}>
                  <span style={{ flex: "1 1 120px", minWidth: 0, overflowWrap: "anywhere" }}>
                    {at + 1}. <bdi>{name}</bdi>
                    {choice && !able.has(id) && <span style={{ display: "block", fontSize: 12, color: "var(--color-error)" }}>{t("lost")}</span>}
                  </span>
                  {buttons.map(({ label, icon, off, press }) => (
                    <button key={icon} type="button" aria-label={`${label}: ${at + 1}. ${name}`} title={label} aria-disabled={off} onClick={off ? undefined : press} style={{ ...iconButton, opacity: off ? 0.3 : 1 }}>
                      <span className="material-symbols-outlined" aria-hidden="true" style={{ fontSize: 16 }}>{icon}</span>
                    </button>
                  ))}
                </li>
              );
            })}
          </ol>
        )}
        {choice === null && <p role="alert" style={{ ...small, color: "var(--color-error)" }}>{t("loadFailed")}</p>}
        {choice && choice.candidates.length === 0 && <p style={small}>{t("nobody")}</p>}
        {free.length > 0 && chosen.length < MAX_REVIEWERS && (
          <select
            aria-label={t("add")} value="" onChange={(e) => { if (e.target.value) change([...chosen, e.target.value]); }}
            style={{ maxWidth: "100%", alignSelf: "flex-start", minHeight: 36, padding: "6px 10px", borderRadius: 8, fontSize: 13, color: "var(--color-on-surface)", background: "rgba(255,255,255,0.04)", border: "1px solid var(--bv-glass-border)" }}
          >
            <option value="">{t("add")}</option>
            {free.map((one) => <option key={one.userId} value={one.userId}>{one.name}</option>)}
          </select>
        )}
        <p id={note} style={small}>{t(hasReviewers(step.config) ? "note" : "none")}</p>
      </div>
    </fieldset>
  );
}

export function ReviewersPill({ config }: { config: unknown }) {
  const t = useTranslations("app.pipelineDetail.reviewers");
  return hasReviewers(config) ? <span className="bv-pill bv-pill-amber">{t("pill", { count: reviewersOf(config)?.length ?? "?" })}</span> : null;
}
