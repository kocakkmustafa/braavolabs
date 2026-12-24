"use client";

import { useId, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { codeJobCommand, codeJobFailureKey, FOLDER, OWN, TARGET, type CodeJobTemplate } from "../../lib/code-job";
import { useLocalizedFailure } from "../../lib/localized-error";

const small = { margin: "4px 0 0", fontSize: 12, lineHeight: 1.4, color: "var(--color-on-surface-variant)" } as const;
const field = { background: "rgba(255,255,255,0.04)", border: "1px solid var(--bv-glass-border)", color: "var(--color-on-surface)", fontFamily: "var(--bv-font-body)" } as const;
const box = "w-full px-3 py-2.5 rounded-xl text-sm outline-none";

function Field({ id, label, hint, bad, children }: { id: string; label: string; hint?: string; bad?: boolean; children: ReactNode }) {
  return (
    <div className="mb-4">
      <label htmlFor={id} className="bv-micro block mb-1.5">{label}</label>
      {children}
      {hint && <p id={`${id}-hint`} style={{ ...small, ...(bad ? { color: "var(--color-error)" } : {}) }}>{hint}</p>}
    </div>
  );
}

/** KOD-02: writes one job for the person's own computer. It starts nothing: the phone does, and asks there. */
export function CodeJob({ token, companyId, templates, onCreated, onCancel, onBusy }: {
  token: string; companyId: string; templates: CodeJobTemplate[]; onCreated: (id: string) => void; onCancel: () => void; onBusy: (busy: boolean) => void;
}) {
  const t = useTranslations("app.pipelines.codeJob");
  const word = useTranslations("app.pipelines");
  const describeFailure = useLocalizedFailure();
  const id = useId();
  const [name, setName] = useState("");
  const [remote, setRemote] = useState<"ssh" | "docker">("ssh");
  const [target, setTarget] = useState("");
  const [template, setTemplate] = useState<string>(templates[0]?.id ?? OWN);
  const [folder, setFolder] = useState("");
  const [command, setCommand] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ text: string; companyId: string } | null>(null);

  const own = template === OWN;
  const at = target.trim(), dir = folder.trim();
  const targetBad = at !== "" && !TARGET.test(at);
  const folderBad = !own && dir !== "" && !FOLDER.test(dir);
  const preview = targetBad || folderBad ? null : codeJobCommand({ remote, target: at, template: templates.find((one) => one.id === template), folder: dir, command });
  const ready = !busy && !!companyId && name.trim() !== "" && preview !== null;

  async function create() {
    if (!ready) return;
    setBusy(true);
    onBusy(true);
    setError(null);
    try {
      const made = await api.createCodeJob(token, {
        companyId, name: name.trim(), remote, target: at, template,
        ...(own ? { command: command.trim() } : dir ? { folder: dir } : {}),
      });
      onCreated(made.id);
    } catch (e) {
      const key = codeJobFailureKey(e);
      setError({ text: key ? t(key) : describeFailure(e), companyId });
    } finally {
      setBusy(false);
      onBusy(false);
    }
  }

  return (
    <form onSubmit={(e) => { e.preventDefault(); void create(); }}>
      <p className="bv-caption mb-4">{t("intro")}</p>
      <Field id={`${id}-name`} label={t("name")}>
        <input id={`${id}-name`} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} className={box} style={field} />
      </Field>
      <Field id={`${id}-place`} label={t("place")}>
        <select id={`${id}-place`} value={remote} onChange={(e) => setRemote(e.target.value === "docker" ? "docker" : "ssh")} className={box} style={field}>
          <option value="ssh">{t("ssh")}</option>
          <option value="docker">{t("docker")}</option>
        </select>
      </Field>
      <Field id={`${id}-target`} label={t(remote === "ssh" ? "targetSsh" : "targetDocker")} hint={t(targetBad ? "targetBad" : "targetHint")} bad={targetBad}>
        <input id={`${id}-target`} dir="ltr" value={target} maxLength={300} aria-invalid={targetBad} aria-describedby={`${id}-target-hint`} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setTarget(e.target.value)} className={box} style={field} />
      </Field>
      <Field id={`${id}-task`} label={t("task")}>
        <select id={`${id}-task`} value={template} onChange={(e) => setTemplate(e.target.value)} className={box} style={field}>
          {templates.map((one) => <option key={one.id} value={one.id}>{t.has(`tasks.${one.id}`) ? t(`tasks.${one.id}`) : one.id}</option>)}
          <option value={OWN}>{t("own")}</option>
        </select>
      </Field>
      {own ? (
        <Field id={`${id}-command`} label={t("command")} hint={t("commandHint")}>
          <textarea id={`${id}-command`} dir="ltr" value={command} rows={3} maxLength={3600} aria-describedby={`${id}-command-hint`} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setCommand(e.target.value)} className={box} style={{ ...field, resize: "vertical" }} />
        </Field>
      ) : (
        <Field id={`${id}-folder`} label={t("folder")} hint={t(folderBad ? "folderBad" : "folderHint")} bad={folderBad}>
          <input id={`${id}-folder`} dir="ltr" value={folder} maxLength={300} aria-invalid={folderBad} aria-describedby={`${id}-folder-hint`} autoCapitalize="none" autoCorrect="off" spellCheck={false} onChange={(e) => setFolder(e.target.value)} className={box} style={field} />
        </Field>
      )}
      {preview !== null && (
        <div role="group" aria-labelledby={`${id}-preview`}>
          <p id={`${id}-preview`} className="bv-micro mb-1.5">{t("preview")}</p>
          <pre dir="ltr" style={{ ...field, margin: 0, padding: 12, borderRadius: 12, fontFamily: "var(--bv-font-mono, monospace)", fontSize: 12, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{preview}</pre>
        </div>
      )}
      {error?.companyId === companyId && <p role="alert" className="bv-caption mt-2" style={{ color: "var(--color-error)" }}>{error.text}</p>}
      <div className="bv-divider mt-4 mb-4" />
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} disabled={busy} className="bv-btn bv-btn-ghost bv-btn-sm">{word("nlCancel")}</button>
        <button type="submit" disabled={!ready} className="bv-btn bv-btn-primary bv-btn-sm bv-sheen">{busy ? word("nlCreating") : word("nlCreate")}</button>
      </div>
    </form>
  );
}
