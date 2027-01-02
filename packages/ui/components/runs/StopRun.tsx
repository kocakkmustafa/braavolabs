"use client";

import { useEffect, useRef, useState, type CSSProperties, type RefObject } from "react";
import { useTranslations } from "next-intl";
import { api } from "../../lib/api";
import { actionErrorKey } from "../../lib/inbox";
import { actionOkKey, trySend } from "../../lib/inboxActions";

/** What `POST /runs/:id/stop` accepts: a run that is not finished. */
const STOPPABLE = ["RUNNING", "PAUSED", "WAITING_APPROVAL"];
export const canStop = (status?: string) => STOPPABLE.includes(String(status).toUpperCase());

/**
 * Stop of one run, on both run pages. The press sends, then the run is read again and the page shows what stands there:
 * nothing is shown as stopped on the word of the button. Key it by the run.
 */
export default function StopRun({ runId, status, token, reload, focusAfter, held = false, onBusy, style }: {
  runId: string;
  status: string | undefined;
  token: string;
  reload: () => Promise<void>;
  /** Takes the keyboard when the button leaves the page with it. */
  focusAfter?: RefObject<HTMLElement | null>;
  /** Another action of this run waits for its answer: one goes at a time. */
  held?: boolean;
  /** Tells the page, so that its other actions wait for this one. */
  onBusy: (busy: boolean) => void;
  style?: CSSProperties;
}) {
  const t = useTranslations();
  const [busy, setBusy] = useState(false);
  const [said, setSaid] = useState<{ key: string; failed: boolean } | null>(null);
  const lock = useRef(false);
  const pressed = useRef(false);
  const stoppable = canStop(status);

  useEffect(() => {
    if (stoppable || !pressed.current) return;
    pressed.current = false;
    const title = focusAfter?.current;
    if (!title || document.activeElement !== document.body) return;
    title.tabIndex = -1;
    title.focus();
  }, [stoppable]);

  async function stop() {
    if (held || lock.current) return;
    lock.current = true;
    pressed.current = true;
    setBusy(true);
    onBusy(true);
    setSaid(null);
    const answer = await trySend(() => api.runAction(token, runId, "stop"));
    if (!answer.ok) setSaid({ key: actionErrorKey(answer.err), failed: true });
    else {
      const key = actionOkKey(answer.value);
      // A plain yes needs no sentence: the run says it. An approved action that had already left does.
      if (key !== "app.inbox.actionOk") setSaid({ key, failed: false });
    }
    // Also after a refusal or a lost answer. A failed read says nothing about the stop.
    try {
      await reload();
    } catch {
      // the live stream reads again
    } finally {
      lock.current = false;
      setBusy(false);
      onBusy(false);
    }
  }

  // A lost answer is moot once the run reads as stopped.
  const line = said?.failed && String(status).toUpperCase() === "CANCELLED" ? null : said;
  if (!stoppable && !line) return null;
  return (
    <div style={{ display: "grid", gap: 8, justifyItems: "start", ...style }}>
      {stoppable && (
        <button type="button" onClick={() => void stop()} aria-disabled={busy || held} className="bv-btn bv-btn-danger bv-btn-sm aria-disabled:opacity-50 aria-disabled:cursor-not-allowed">
          {t("app.runDetail.hardStop")}
        </button>
      )}
      {line && (
        <p role={line.failed ? "alert" : "status"} className="bv-caption" style={{ margin: 0, maxWidth: 360, color: line.failed ? "var(--bv-status-failed)" : "var(--color-on-surface)" }}>
          {t(line.key)}
        </p>
      )}
    </div>
  );
}
