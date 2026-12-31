"use client";
import { useTranslations } from "next-intl";
import { computerSteps } from "../../lib/computer-steps";
import { useDisplayFormats } from "../../lib/useDisplayFormats";

const muted = { color: "var(--color-on-surface-variant)", fontSize: 13, margin: 0, overflowWrap: "anywhere" } as const;

/** BIL-08: the list "On the computer" on the page of a run. Nothing for a run whose steps asked for nothing there. */
export default function ComputerSteps({ run }: { run: unknown }) {
  const t = useTranslations("app.computerSteps");
  const format = useDisplayFormats();
  const found = computerSteps(run);
  if (!found) return null;
  return (
    <section data-testid="computer-steps" aria-labelledby="computer-steps-title"
      style={{ display: "grid", gap: 10, minWidth: 0, padding: 18, borderRadius: 14, background: "var(--color-surface-container-low)", border: "1px solid var(--color-surface-container-highest)" }}>
      <h2 id="computer-steps-title" className="bv-title">{t("title")}</h2>
      <p style={muted}>{t("note")}</p>
      {found.cut && <p style={muted}>{t("cut", { n: found.steps.length })}</p>}
      <ol style={{ listStyle: "none", margin: 0, padding: 0, display: "grid", gap: 0 }}>
        {found.steps.map((s) => (
          <li key={s.id} style={{ display: "grid", gap: 3, minWidth: 0, padding: "10px 0", borderTop: "1px solid var(--color-surface-container-highest)" }}>
            <span style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", alignItems: "baseline", fontSize: 14, color: "var(--color-on-surface)" }}>
              <strong style={{ fontWeight: 600 }}>{s.kind === "type" ? t("type", { n: s.characters }) : t(s.kind)}</strong>
              <bdi dir="ltr" className="bv-mono" style={{ fontSize: 12.5, minWidth: 0, overflowWrap: "anywhere" }}>{s.app}</bdi>
            </span>
            <span style={{ fontSize: 13.5, color: "var(--color-on-surface)", overflowWrap: "anywhere" }}>{t(s.result)}</span>
            <span style={{ ...muted, fontSize: 12.5 }}><bdi>{t("step", { name: s.step })}</bdi> · <bdi><time dateTime={s.at}>{format.dateTime(s.at)}</time></bdi></span>
          </li>
        ))}
      </ol>
    </section>
  );
}
