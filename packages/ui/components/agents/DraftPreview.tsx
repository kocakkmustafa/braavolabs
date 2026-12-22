"use client";
/** The drafted agent exactly as the confirm call will save it, so the person approves what they can see. Saves nothing itself. */
import { useTranslations } from "next-intl";
import type { DraftResult } from "../../lib/ux-agents/agents";
import { flat, glassError, muted } from "../start/styles";

const ltr = (s: string) => <bdi dir="ltr">{s}</bdi>;

/** `unsure`: Create had no clear answer, so "not saved yet" would be a guess. */
export default function DraftPreview({ result, unsure = false }: { result: DraftResult; unsure?: boolean }) {
  const t = useTranslations("app.agents");
  const list = (names: string[]) => names.map((x, i) => <span key={`${x}-${i}`}>{i > 0 && t("listSep")}{ltr(x)}</span>);
  const { draft, droppedTools } = result;
  return (
    <article data-testid="agent-draft-preview" aria-label={t("previewTitle")} style={{ ...flat, display: "grid", gap: 8, overflowWrap: "anywhere" }}>
      <h3 style={{ margin: 0, fontSize: 16 }}>{t("previewTitle")}{!unsure && <> <span style={muted}>({t("notSaved")})</span></>}</h3>
      <div><strong>{t("name")}{t("labelSep")}</strong>{draft.name}</div>
      <div><strong>{t("role")}{t("labelSep")}</strong>{ltr(draft.role)}</div>
      <div><strong>{t("tools")}{t("labelSep")}</strong>{draft.tools.length ? list(draft.tools) : t("none")}</div>
      {droppedTools.length > 0 && <div role="alert" style={glassError}>{t("dropped", { count: droppedTools.length })}{t("labelSep")}{list(droppedTools)}</div>}
      <details open>
        <summary>{t("systemPrompt")}</summary>
        <p style={{ whiteSpace: "pre-wrap", margin: "6px 0 0" }}>{draft.systemPrompt}</p>
      </details>
      <div style={muted}>{t("providerLine", { provider: result.provider ?? t("unknown"), model: result.model ?? t("unknown") })}</div>
    </article>
  );
}
