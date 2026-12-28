"use client";
import { useLocale } from "next-intl";
import { readReason, readStoppedAnswer, refusalSentence, saidRefusal, type Said, type Say } from "../lib/refusal";

/** A sentence and, small beside it, the server's own text where the sentence alone would hide something. */
export function SaidText({ said, detail }: Said) {
  return <>{said}{detail && <> <small dir="auto" style={{ display: "block", marginTop: 4, opacity: 0.8, overflowWrap: "anywhere" }}>{detail}</small></>}</>;
}

/** A stored text of a run, a step, its note or a tool call in the reader's language (lib/refusal.ts). */
export function RefusalText({ kind, text, reason, stepError, t }: { kind: "run" | "step" | "tool" | "note"; text: string; reason: unknown; stepError?: string | null; t: unknown }) {
  const locale = useLocale();
  return <SaidText {...saidRefusal(kind, text, reason, t as Say, locale, stepError)} />;
}

/** The answer that was already paid for when a Stop or a failed further model ended the step, marked as what it is. */
export function StoppedAnswerText({ step, live, t }: { step: { status: string; output?: unknown }; live: boolean; t: unknown }) {
  const answer = readStoppedAnswer(step, live), say = t as Say;
  if (!answer) return null;
  return (
    <section className="px-4 pb-4">
      <h4 className="bv-micro mb-2">{say("surface.refusal.stoppedAnswer")}{answer.model && <> · <bdi>{answer.model}</bdi></>}</h4>
      <p className="text-xs mb-2" style={{ color: "var(--color-on-surface-variant)", lineHeight: 1.6 }}>{say(`surface.refusal.${answer.failed ? "failedAnswerNote" : "stoppedAnswerNote"}`)}</p>
      <div
        dir="auto"
        className="text-sm rounded-xl p-3 whitespace-pre-wrap"
        style={{ color: "var(--color-on-surface)", background: "var(--color-surface-container-low)", border: "1px solid rgba(58,65,80,0.5)", overflowWrap: "anywhere", lineHeight: 1.6 }}
      >
        {answer.text}
      </div>
    </section>
  );
}

/** Why a request was refused, when the answer said so and the app has a sentence for it; otherwise the given words. */
export function BecauseText({ reason, otherwise, t }: { reason: unknown; otherwise: string; t: unknown }) {
  const locale = useLocale();
  const known = readReason(reason);
  return <>{(known && refusalSentence(known, t as Say, locale)) || otherwise}</>;
}
