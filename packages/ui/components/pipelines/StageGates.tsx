"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { hasGate, setMilestone, setStageApproval, stageHasApproval, stageOf, type StepDraft } from "../../lib/stage-gates";

const line = { display: "flex", alignItems: "center", gap: 10, minHeight: 44, fontSize: 13, lineHeight: 1.4, cursor: "pointer", color: "var(--color-on-surface)" } as const;
const box = { width: 18, height: 18, flexShrink: 0, margin: 0 } as const;

/** AJS-09: the gates of one row of the step editor. A stage has one approval, so only its first row offers it. */
export function StageGateFields({ draft, index, onChange }: { draft: StepDraft[]; index: number; onChange: (next: StepDraft[]) => void }) {
  const t = useTranslations("app.pipelineDetail.gates");
  const note = useId();
  const step = draft[index];
  const stage = stageOf(draft, index);
  const last = stage === stageOf(draft, draft.length - 1);
  const milestone = hasGate(step.config, "milestone");
  return (
    <fieldset style={{ flex: "1 1 100%", minWidth: 0, margin: 0, padding: 0, border: "none" }}>
      <legend className="sr-only">{t("group", { name: step.name })}</legend>
      {(index === 0 || !step.parallel) && (
        <label style={line}>
          <input type="checkbox" style={box} checked={stageHasApproval(draft, index)} onChange={(e) => onChange(setStageApproval(draft, index, e.target.checked))} />
          <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{t(stage === 0 ? "approvePlan" : last ? "approveDelivery" : "approveStage")}</span>
        </label>
      )}
      <label style={line}>
        <input type="checkbox" style={box} checked={milestone} aria-describedby={milestone && last ? note : undefined} onChange={(e) => onChange(setMilestone(draft, index, e.target.checked))} />
        <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{t("milestone")}</span>
      </label>
      {milestone && last && <p id={note} style={{ margin: 0, paddingInlineStart: 28, fontSize: 12, color: "var(--color-on-surface-variant)" }}>{t("milestoneLast")}</p>}
    </fieldset>
  );
}

export function GatePill({ kind }: { kind: "milestone" | "approval" }) {
  const t = useTranslations("app.pipelineDetail.gates");
  return <span className="bv-pill bv-pill-amber">{t(kind === "milestone" ? "pillMilestone" : "pillApproval")}</span>;
}

/** What a paused run waits for, as GET /runs/:id says it. Absent, or something this page does not know: nothing. */
export function WaitingForLine({ value }: { value: unknown }) {
  const t = useTranslations("app.pipelineDetail.gates");
  const waiting = value && typeof value === "object" ? value as { kind?: unknown; name?: unknown } : null;
  if (waiting?.kind !== "milestone") return null;
  return (
    <p role="status" style={{ margin: "8px 0 0", fontSize: 13, overflowWrap: "anywhere", color: "var(--color-on-surface)" }}>
      {typeof waiting.name === "string" && waiting.name ? t("waiting", { name: waiting.name }) : t("waitingUnnamed")}
    </p>
  );
}
