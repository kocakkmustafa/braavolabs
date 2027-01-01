"use client";

import { useId } from "react";
import { useTranslations } from "next-intl";
import { readerIn, type ReaderChoice, type ReaderModel } from "../../lib/second-read";

const small = { margin: 0, fontSize: 12, lineHeight: 1.4, color: "var(--color-on-surface-variant)" } as const;

/**
 * KOD-10: which second model reads the finished result, of one step or of everything an agent does. `models` undefined: still
 * loading; null: the list could not be read. What is chosen already stays and can be taken away in both.
 */
export function ReaderFields({ value, models, none, disabled, onChange }: {
  value: ReaderChoice; models: ReaderModel[] | null | undefined; none: string; disabled?: boolean; onChange: (next: ReaderChoice) => void;
}) {
  const t = useTranslations("app.secondRead.choice");
  const note = useId();
  const listed = models ?? [];
  return (
    <fieldset disabled={disabled} aria-describedby={note} style={{ flex: "1 1 100%", minWidth: 0, margin: 0, padding: 0, border: "none" }}>
      <legend style={{ padding: 0, marginBottom: 4, fontSize: 13, color: "var(--color-on-surface)" }}>{t("label")}</legend>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <select
          aria-label={t("label")} value={value.model}
          onChange={(e) => onChange({ model: e.target.value, wait: e.target.value !== "" && value.wait })}
          style={{ maxWidth: "100%", alignSelf: "flex-start", minHeight: 36, padding: "6px 10px", borderRadius: 8, fontSize: 13, color: "var(--color-on-surface)", background: "rgba(255,255,255,0.04)", border: "1px solid var(--bv-glass-border)" }}
        >
          <option value="">{none}</option>
          {value.model && !listed.some((one) => one.model === value.model) && <option value={value.model}>{value.model}</option>}
          {listed.map((one) => <option key={one.model} value={one.model}>{one.priced ? one.model : t("unpriced", { model: one.model })}</option>)}
        </select>
        {value.model && (
          <label style={{ display: "flex", alignItems: "center", gap: 10, minHeight: 44, fontSize: 13, lineHeight: 1.4, cursor: "pointer", color: "var(--color-on-surface)" }}>
            <input type="checkbox" checked={value.wait} onChange={(e) => onChange({ model: value.model, wait: e.target.checked })} style={{ width: 18, height: 18, flexShrink: 0, margin: 0 }} />
            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{t("wait")}</span>
          </label>
        )}
        {models === null && <p role="alert" style={{ ...small, color: "var(--color-error)" }}>{t("loadFailed")}</p>}
        {models?.length === 0 && <p style={small}>{t("empty")}</p>}
        <p id={note} style={small}>{t("note")}</p>
      </div>
    </fieldset>
  );
}

export function ReaderPill({ config }: { config: unknown }) {
  const t = useTranslations("app.secondRead.choice");
  const { model } = readerIn(config);
  return model ? <span className="bv-pill bv-pill-muted bv-name">{t("pill", { model })}</span> : null;
}
