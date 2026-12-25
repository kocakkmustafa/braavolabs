"use client";
import { useEffect, useRef, useState } from "react";
import { SessionChangedError } from "../../lib/api";
import {
  type CostConsent,
  CostConsentStopped,
  type CostSubject,
  type RunCostQuote,
  startWithCostConsent,
} from "../../lib/run-cost/consent";
import { captureAuthSession, isAuthSessionCurrent, useAppStore } from "../../lib/store";
import { CostConsentDialog, CostNoticeDialog } from "./CostConsentDialog";

type Item =
  | { id: number; kind: "offer"; quote: RunCostQuote; stale: boolean; answer: (approved: boolean) => void }
  | { id: number; kind: "malformed" | "failed" | "computer"; trigger: HTMLElement | null };

export interface CostStart<T> {
  subject: CostSubject;
  /** The start request; `consent` is present only after an approval. */
  send: (token: string, consent?: CostConsent) => Promise<T>;
  /** False once the thing on the screen was replaced: then nothing is offered or started any more. */
  isCurrent?: () => boolean;
  /** For screens that show no start error of their own: say so when an approved start fails. */
  announceFailure?: boolean;
}

/** The trigger is often disabled while its start runs, so give the page a moment to enable it again. */
export function returnFocus(target: HTMLElement | null, tries = 6) {
  if (!target?.isConnected || target === document.body || tries === 0) return;
  if (document.querySelector("dialog[open]")) return;
  target.focus();
  if (document.activeElement !== target) setTimeout(() => returnFocus(target, tries - 1), 50);
}

/**
 * MAL-02. `start` sends a run start and, only if the server asks for it, gets the person's approval of the exact cost
 * limit first. Render `dialog` anywhere on the page. `scope` is what the page is about (a company, a pipeline): when it
 * or the session changes, or the page goes away, an open question is answered with no.
 */
export function useCostConsent(scope = "") {
  const revision = useAppStore((s) => s.sessionRevision);
  const tenantId = useAppStore((s) => s.tenantId);
  const [items, setItems] = useState<Item[]>([]);
  const open = useRef(new Set<(approved: boolean) => void>());
  const running = useRef(new Set<string>());
  const generation = useRef(0);
  const nextId = useRef(0);

  // biome-ignore lint/correctness/useExhaustiveDependencies: these values retire the open questions, the effect does not read them.
  useEffect(
    () => () => {
      generation.current++;
      for (const answer of [...open.current]) answer(false);
      setItems([]);
    },
    [scope, revision, tenantId],
  );

  const remove = (id: number) => setItems((all) => all.filter((x) => x.id !== id));
  const notify = (kind: "malformed" | "failed" | "computer", trigger: HTMLElement | null) => {
    const id = ++nextId.current;
    setItems((all) => [...all, { id, kind, trigger }]);
  };

  /** Throws CostConsentStopped when nothing was started, and every other error as `send` gave it. */
  async function start<T>(token: string, { subject, send, isCurrent = () => true, announceFailure }: CostStart<T>): Promise<T> {
    const key = JSON.stringify(subject);
    if (running.current.has(key)) throw new CostConsentStopped("cancelled"); // a second click while the first one runs
    running.current.add(key);
    const mine = generation.current;
    const session = captureAuthSession();
    const trigger = typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null);
    const live = () => generation.current === mine && isAuthSessionCurrent(session) && isCurrent();
    let shown = false;
    let approved = false;
    try {
      return await startWithCostConsent<T>({
        subject,
        send: (consent) => {
          if (!consent) return send(token);
          // The question may have been open for minutes: use the session's current token, never another session's.
          if (!isAuthSessionCurrent(session)) throw new SessionChangedError();
          return send(captureAuthSession().token ?? token, consent);
        },
        ask: async (quote, stale) => {
          if (!live()) return false;
          shown = true;
          const id = ++nextId.current;
          const yes = await new Promise<boolean>((resolve) => {
            const answer = (value: boolean) => {
              if (!open.current.delete(answer)) return; // only the first answer counts
              remove(id);
              resolve(value);
            };
            open.current.add(answer);
            setItems((all) => [...all, { id, kind: "offer", quote, stale, answer }]);
          });
          approved = yes && live();
          return approved;
        },
      });
    } catch (error) {
      if (live()) {
        if (error instanceof CostConsentStopped) {
          if (error.reason === "malformed") notify("malformed", trigger);
        } else if (announceFailure && (error as { code?: unknown } | null)?.code === "COMPUTER_REQUIRED") notify("computer", trigger); // KOD-02
        else if (approved && announceFailure) notify("failed", trigger);
      }
      throw error;
    } finally {
      running.current.delete(key);
      if (shown) setTimeout(() => returnFocus(trigger), 0);
    }
  }

  const item = items[0];
  const dialog = !item ? null : item.kind === "offer" ? (
    <CostConsentDialog key={item.id} quote={item.quote} stale={item.stale} onAnswer={item.answer} />
  ) : (
    <CostNoticeDialog
      key={item.id}
      kind={item.kind}
      onClose={() => {
        remove(item.id);
        setTimeout(() => returnFocus(item.trigger), 0);
      }}
    />
  );
  return { start, dialog };
}
