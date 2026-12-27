"use client";
import { useLocale } from "next-intl";
import { saidRefusal, type Said, type Say } from "../lib/refusal";

/** A sentence and, small beside it, the server's own text where the sentence alone would hide something. */
export function SaidText({ said, detail }: Said) {
  return <>{said}{detail && <> <small dir="auto" style={{ display: "block", marginTop: 4, opacity: 0.8, overflowWrap: "anywhere" }}>{detail}</small></>}</>;
}

/** A stored text of a run, a step, its note or a tool call in the reader's language (lib/refusal.ts). */
export function RefusalText({ kind, text, reason, stepError, t }: { kind: "run" | "step" | "tool" | "note"; text: string; reason: unknown; stepError?: string | null; t: unknown }) {
  const locale = useLocale();
  return <SaidText {...saidRefusal(kind, text, reason, t as Say, locale, stepError)} />;
}
