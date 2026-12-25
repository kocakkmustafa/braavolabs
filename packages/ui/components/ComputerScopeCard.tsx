"use client";
// BRA-455: a person allows the agent of a step to ask for actions in apps on their own computer.
// Shown only while the server has the feature on. Allowing an app approves nothing: every action
// waits for this person's yes on their phone.
import { useEffect, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { currentTimeZone, formatDateTime } from "../i18n/locales";
import { api, ApiRequestError } from "../lib/api";
import { draftOf, scopeOf, type ComputerScope, type ComputerScopes, type StepReads } from "../lib/computer-scope";
import { classifyFailure } from "../lib/localized-error";

const field = { width: "100%", padding: "7px 9px", borderRadius: 8, border: "1px solid var(--bv-glass-border)",
  background: "var(--color-surface-container-low)", color: "var(--color-on-surface)", fontSize: 12 } as const;

export function ComputerScopeCard({ token, pipelineId, stepsKey }: { token: string; pipelineId: string; stepsKey: string }) {
  const key = `${pipelineId}:${stepsKey}`;
  const [read, setRead] = useState<{ key: string; found: ComputerScopes } | null>(null);
  // Read again when the steps change: a scope belongs to a step by its name and place.
  useEffect(() => {
    let current = true;
    api.getComputerScopes(token, pipelineId).then(found => { if (current) setRead({ key, found }); }, () => undefined);
    return () => { current = false; };
  }, [token, pipelineId, key]);
  // A new token reads again without throwing away what the person is writing.
  return read?.key === key && <ComputerScopeForm key={key} found={read.found}
    save={(step, scope, definition) => api.setComputerScope(token, pipelineId, step, scope, definition).then(r => r.scope)} />;
}

export function ComputerScopeForm({ found, save }: { found: ComputerScopes; save: (step: string, scope: ComputerScope | null, definition: string) => Promise<ComputerScope | null> }) {
  const t = useTranslations("app.computerScope");
  if (!found.steps.length) return null;
  return (
    <>
      <div className="bv-divider" />
      <section aria-labelledby="computer-scope-title" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <p id="computer-scope-title" className="bv-micro">{t("title")}</p>
        <p className="bv-caption" style={{ margin: 0, lineHeight: 1.5 }}>{t("note")}</p>
        {found.steps.map((s, i) => <StepScope key={s.step} id={`computer-scope-${i}`} step={s.step} scope={s.scope} definition={s.definition} changed={s.changed} reads={s.reads} computers={found.computers} looks={found.looks === true} save={save} />)}
      </section>
    </>
  );
}

function StepScope({ id, step, scope, definition, changed, reads, computers, looks, save }: { id: string; step: string; scope: ComputerScope | null;
  definition: string; changed: boolean; reads: StepReads | null; computers: ComputerScopes["computers"]; looks: boolean;
  save: (step: string, scope: ComputerScope | null, definition: string) => Promise<ComputerScope | null> }) {
  const t = useTranslations("app.computerScope");
  const locale = useLocale();
  const day = (at: string) => formatDateTime(at, locale, { timeZone: currentTimeZone(), dateStyle: "medium" });
  const [stored, setStored] = useState(scope);
  const [draft, setDraft] = useState(draftOf(scope));
  // The step as it was when this page showed it: a later read in the background must not replace what the person read.
  const [shown] = useState({ definition, reads });
  const [ended, setEnded] = useState(changed);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<"saved" | "removed" | "invalid" | "pick" | "changed" | "seat" | "failed" | null>(null);
  async function send(next: ComputerScope | null) {
    setBusy(true);
    setSaid(null);
    try {
      const now = await save(step, next, shown.definition);
      setEnded(false);
      setStored(now);
      setDraft(draftOf(now));
      setSaid(now ? "saved" : "removed");
    } catch (err) { setSaid(classifyFailure(err) === "seat" ? "seat" : err instanceof ApiRequestError && err.status === 409 ? "changed" : "failed"); } finally { setBusy(false); }
  }
  const change = (part: Partial<typeof draft>) => { setDraft({ ...draft, ...part }); setSaid(null); };
  const wrong = said !== null && said !== "saved" && said !== "removed";
  function submit() {
    const next = scopeOf(draft);
    if (!next) setSaid("invalid");
    else if (computers.length > 1 && !next.computerId) setSaid("pick");
    else void send(next);
  }
  return (
    <form aria-labelledby={`${id}-step`} onSubmit={e => { e.preventDefault(); submit(); }}
      style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <strong id={`${id}-step`} dir="auto" style={{ fontSize: 12, overflowWrap: "anywhere" }}>{step}</strong>
      {ended && <p className="bv-caption" style={{ margin: 0, lineHeight: 1.5, color: "var(--color-error)" }}>{t("stepChanged")}</p>}
      {shown.reads && <details open={ended}>
        <summary className="bv-caption" style={{ cursor: "pointer" }}>{t("reads")}</summary>
        <dl className="bv-caption" style={{ margin: "6px 0 0", display: "flex", flexDirection: "column", gap: 4 }}>
          {([["agent", `${shown.reads.agent} (${shown.reads.role})`], ["model", shown.reads.model], ["tools", shown.reads.tools.join(", ")],
            ["instructions", shown.reads.instructions], ["settings", shown.reads.settings]] as const).map(([name, text]) => text && <div key={name}>
            <dt style={{ fontWeight: 600 }}>{t(name)}</dt>
            <dd dir="auto" tabIndex={0} style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: 220, overflowY: "auto" }}>{text}</dd>
          </div>)}
        </dl>
      </details>}
      <label htmlFor={`${id}-apps`} className="bv-caption">{t("apps")}</label>
      <input id={`${id}-apps`} dir="ltr" style={field} value={draft.apps} disabled={busy} autoComplete="off" spellCheck={false}
        placeholder="com.apple.Notes" aria-invalid={said === "invalid"} aria-describedby={`${id}-said`} onChange={e => change({ apps: e.target.value })} />
      <label htmlFor={`${id}-window`} className="bv-caption">{t("window")}</label>
      <input id={`${id}-window`} dir="auto" style={field} value={draft.window} disabled={busy} autoComplete="off" maxLength={500} onChange={e => change({ window: e.target.value })} />
      {(computers.length > 1 || draft.computerId) && <>
        <label htmlFor={`${id}-computer`} className="bv-caption">{t("computer")}</label>
        <select id={`${id}-computer`} style={field} value={draft.computerId} disabled={busy}
          aria-invalid={said === "pick"} aria-describedby={`${id}-said`} onChange={e => change({ computerId: e.target.value })}>
          <option value="">{t("choose")}</option>
          {computers.map(c => <option key={c.computerId} value={c.computerId}>{`${day(c.enrolledAt)} · ${c.computerId.slice(0, 8)}`}</option>)}
          {draft.computerId && !computers.some(c => c.computerId === draft.computerId) && <option value={draft.computerId}>{t("gone")}</option>}
        </select>
      </>}
      {looks && <>
        <label className="bv-caption" style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
          <input type="checkbox" checked={draft.look} disabled={busy} aria-describedby={`${id}-look`} onChange={e => change({ look: e.target.checked })} />
          {t("look")}
        </label>
        <p id={`${id}-look`} className="bv-caption" style={{ margin: 0, lineHeight: 1.5 }}>{t("lookNote")}</p>
      </>}
      <div style={{ display: "flex", gap: 6 }}>
        <button type="submit" className="bv-btn bv-btn-primary bv-btn-sm" disabled={busy}>{t("save")}</button>
        {stored && <button type="button" className="bv-btn bv-btn-ghost bv-btn-sm" disabled={busy} onClick={() => void send(null)}>{t("remove")}</button>}
      </div>
      <p id={`${id}-said`} role="status" className="bv-caption" style={{ margin: 0, ...(wrong ? { color: "var(--color-error)" } : {}) }}>{said && t(said)}</p>
    </form>
  );
}
