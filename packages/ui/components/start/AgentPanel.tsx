"use client";
/**
 * BRA-UX-05a — ajan isteği (04-design.md §5.5, E9), iki adım: `compose/draft` kayıt yazmaz, `compose/confirm` gösterilen taslağı
 * kaydeder. Enter ya da çubuk ajanı kaydetmez: kayıt yalnız taslağın altındaki "Oluştur" düğmesiyle olur.
 */
import Link from "next/link";
import { canSendAgain, descriptionProblem, mayBeSaved, type ComposerState } from "../../lib/ux-agents/agents";
import { BecauseText } from "../RefusalText";
import DraftPreview from "../agents/DraftPreview";
import type { T } from "../plan/PlanParts";
import { btn, btnPrimary, glass, glassError, muted } from "./styles";

export type AgentState = ComposerState | { phase: "confirm"; description: string; error?: "workspaceRequired" };

export function AgentPanel({ state, t, agentsHref, onDraft, onCreate, onCancel }: { state: AgentState; t: T; /** where the agents of the drafted company are listed */ agentsHref: string; onDraft: () => void; onCreate: () => void; onCancel: () => void }) {
  if (state.phase === "idle") return null;
  if (state.phase === "drafting") return <div role="status" aria-busy="true" style={glass}>{t("app.agents.drafting")}</div>;
  if (state.phase === "error") {
    const confirming = state.stage === "confirm";
    const unsure = confirming && mayBeSaved(state.kind);
    const newDraft = confirming && !canSendAgain(state.kind); // this draft can only be refused again
    return (
      <div style={{ display: "grid", gap: 8 }}>
        <div role="alert" style={{ ...glassError, display: "grid", gap: 8 }}>
          {unsure ? <span data-testid="intent-agent-maybe-saved">{t("app.intent.agent.maybeSaved")}</span> : <span><BecauseText reason={state.kind === "generic" ? state.reason : null} otherwise={t(`app.agents.error.${state.kind}`)} t={t} /></span>}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            {unsure
              ? <Link href={agentsHref} style={{ ...btn, textDecoration: "none" }} data-testid="intent-agent-check">{t("app.agents.listTitle")}</Link>
              : <button type="button" style={btn} onClick={confirming && !newDraft ? onCreate : onDraft}>{t(newDraft ? "app.agents.draftButton" : "app.plan.retry")}</button>}
            <button type="button" style={btn} onClick={onCancel}>{t("app.plan.cancel")}</button>
          </div>
        </div>
        {state.result && <DraftPreview result={state.result} unsure={unsure} />}
      </div>
    );
  }
  if (state.phase === "confirm") {
    const problem = descriptionProblem(state.description);
    return (
      <article style={{ ...glass, display: "grid", gap: 10 }} aria-label={t("app.intent.agent.title")} data-testid="intent-agent-confirm">
        <h2 style={{ margin: 0, fontSize: 18 }}>{t("app.intent.agent.title")}</h2>
        <p style={{ margin: 0, whiteSpace: "pre-wrap" }}>{state.description}</p>
        <div role="note" style={{ ...muted, color: "var(--color-on-surface)" }}>{t("app.agents.draftNote")}</div>
        {problem && <div role="status" style={muted} data-testid="intent-agent-too-short">{problem === "tooShort" ? t("app.intent.agent.tooShort") : t("app.agents.tooLong")}</div>}
        {state.error && <div role="alert" style={{ color: "var(--color-error)", fontWeight: 600 }}>{t("app.plan.workspaceRequired")}</div>}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" style={{ ...btnPrimary, opacity: problem ? 0.6 : 1 }} disabled={!!problem} onClick={onDraft}>{t("app.agents.draftButton")}</button>
          <button type="button" style={btn} onClick={onCancel}>{t("app.plan.cancel")}</button>
        </div>
      </article>
    );
  }
  if (state.phase === "draft" || state.phase === "confirming") {
    const busy = state.phase === "confirming";
    return (
      <div style={{ ...glass, display: "grid", gap: 10 }} aria-busy={busy} data-testid="intent-agent-draft">
        <DraftPreview result={state.result} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" style={{ ...btnPrimary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={onCreate}>{busy ? t("app.agents.creating") : t("app.agents.create")}</button>
          <button type="button" style={btn} disabled={busy} onClick={onCancel}>{t("app.agents.discard")}</button>
        </div>
      </div>
    );
  }
  const { created } = state;
  return (
    <article style={{ ...glass, display: "grid", gap: 8 }} aria-label={created.name} data-testid="intent-agent-done">
      <h2 style={{ margin: 0, fontSize: 18 }}>{created.name} <span style={muted}>· {t("app.intent.agent.role", { role: created.role })}</span></h2>
      <div><strong>{t("app.intent.agent.toolsLabel")}:</strong> {created.tools.length ? created.tools.join(", ") : t("app.intent.agent.noTools")}</div>
      {created.droppedTools.length > 0 && (
        <div role="alert" style={glassError} data-testid="intent-agent-dropped">
          {t("app.intent.agent.dropped", { count: created.droppedTools.length, tools: created.droppedTools.join(", ") })}
        </div>
      )}
      <div style={muted}>{t("app.intent.agent.saved")}</div>
      <div><button type="button" style={btn} onClick={onCancel}>{t("app.intent.agent.close")}</button></div>
    </article>
  );
}
