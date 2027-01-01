"use client";

import { useEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { useLocalizedFailure } from "../../lib/localized-error";
import { readerFailureKey, readerIn, type ReaderModel } from "../../lib/second-read";
import { captureAuthSession, isAuthSessionCurrent } from "../../lib/store";
import { ReaderFields } from "../pipelines/SecondReader";

/** KOD-10: the second model that reads what this agent finishes. Saved by its own button: a select changes with every arrow key. */
export default function AgentReader({ companyId, agent, onSaved }: {
  companyId: string; agent: { id: string; modelModeConfig?: unknown }; onSaved: (modelModeConfig: unknown) => void;
}) {
  const t = useTranslations();
  const describeFailure = useLocalizedFailure();
  const stored = readerIn(agent.modelModeConfig);
  const [draft, setDraft] = useState(stored);
  const [models, setModels] = useState<ReaderModel[] | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ failed: boolean; text: string } | null>(null);
  const shown = useRef(true);

  useEffect(() => {
    shown.current = true;
    const owner = captureAuthSession();
    if (owner.token) {
      const take = (next: ReaderModel[] | null) => { if (shown.current && isAuthSessionCurrent(owner)) setModels(next); };
      api.secondReaders(owner.token, companyId).then((answer) => take(answer.models), () => take(null));
    }
    return () => { shown.current = false; };
  }, [companyId]);

  async function save() {
    const owner = captureAuthSession();
    if (busy || !owner.token) return;
    setBusy(true);
    setSaid(null);
    try {
      // The agent's other model settings go back as they are; `null` takes the second model away.
      const { reviewModel: _model, reviewWait: _wait, ...rest } = (agent.modelModeConfig ?? {}) as Record<string, unknown>;
      const saved = await api.updateAgent(owner.token, companyId, agent.id, {
        modelModeConfig: { ...rest, ...(draft.model ? { reviewModel: draft.model, reviewWait: draft.wait } : { reviewModel: null }) },
      });
      if (!shown.current || !isAuthSessionCurrent(owner)) return;
      setDraft(readerIn(saved?.modelModeConfig));
      onSaved(saved?.modelModeConfig);
      setSaid({ failed: false, text: t("app.secondRead.choice.saved") });
    } catch (e) {
      if (!shown.current || !isAuthSessionCurrent(owner)) return;
      const key = readerFailureKey(e);
      const text = key ? t(`app.secondRead.error.${key}`)
        : (e as { code?: unknown } | null)?.code === "MODEL_CHANGE_FORBIDDEN" ? t("app.secondRead.error.forbidden") : describeFailure(e);
      setSaid({ failed: true, text });
    } finally {
      if (shown.current) setBusy(false);
    }
  }

  const changed = draft.model !== stored.model || draft.wait !== stored.wait;
  return (
    <div data-testid="agent-reader" onClick={(e) => e.stopPropagation()} style={{ marginTop: 16 }}>
      <ReaderFields value={draft} models={models} none={t("app.secondRead.choice.none")} disabled={busy} onChange={(next) => { setSaid(null); setDraft(next); }} />
      {(changed || busy) && (
        <button type="button" className="bv-btn bv-btn-primary bv-btn-sm aria-disabled:opacity-50" aria-disabled={busy} onClick={() => void save()} style={{ marginTop: 8 }}>
          {t("app.companyDetail.save")}
        </button>
      )}
      <p role={said?.failed ? "alert" : "status"} className="bv-caption" style={{ margin: said ? "8px 0 0" : 0, color: said?.failed ? "var(--color-error)" : undefined }}>{said?.text}</p>
    </div>
  );
}
