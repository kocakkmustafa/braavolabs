"use client";

import { useLocale, useTranslations } from "next-intl";
import { readReason, refusalSentence, type Say } from "./refusal";

export type FailureKind = "session" | "forbidden" | "network" | "rateLimit" | "timeout" | "stopped" | "seat" | "planPaid" | "modelEnded" | "paidBefore" | "generic";

/** Only locally translated control-flow messages may opt in to direct display. */
export class LocalizedUiError extends Error {}

/** Classify the envelope, never return an opaque provider/server message to UI. */
export function classifyFailure(error: unknown): FailureKind {
  if (!error || typeof error !== "object") return "generic";
  const record = error as { status?: unknown; name?: unknown; code?: unknown; message?: unknown };
  if (record.code === "SCOPE_STOPPED") return "stopped";
  if (record.status === 401 || record.name === "SessionChangedError") return "session";
  if (record.code === "SEAT_REQUIRED") return "seat"; // EK4-04
  if (record.code === "PLAN_ALREADY_PAID") return "planPaid"; // EK4-04
  if (record.code === "MODEL_NOT_OFFERED") return "modelEnded";
  if (record.code === "REQUEST_RESULT_GONE" || record.code === "REQUEST_OUTCOME_UNKNOWN") return "paidBefore";
  if (record.code === "REQUEST_RUNNING") return "timeout";
  if (record.status === 403) return "forbidden";
  if (record.status === 429) return "rateLimit";
  if (record.status === 408 || record.status === 504 || record.name === "TimeoutError" || record.code === "REQUEST_TIMEOUT") return "timeout";
  // Fetch has no HTTP response envelope. Match only its known failure phrases.
  const message = typeof record.message === "string" ? record.message : "";
  if (record.name === "TypeError" && /failed to fetch|fetch failed|networkerror|load failed/i.test(message)) return "network";
  return "generic";
}

export function useLocalizedFailure() {
  const copy = useTranslations("surface.error");
  const t = useTranslations();
  const locale = useLocale();
  return (error: unknown, fallback?: string): string => {
    if (error instanceof LocalizedUiError) return error.message;
    // A sale is refused with its own sentence, not with "generic".
    if ((error as { code?: unknown } | null)?.code === "PLAN_NOT_CHECKED") return copy("planUnchecked");
    const kind = classifyFailure(error);
    const { code, errorReason } = (error ?? {}) as { code?: unknown; errorReason?: unknown };
    const given = readReason(errorReason);
    // Every stop has the code SCOPE_STOPPED; the reason says when it was a lock, support or a stop state that could not be read,
    // or when something was sent before it: then it is not said that nothing ran.
    if (kind !== "session" && (kind !== "stopped" || (given && (given.code !== "SCOPE_STOPPED" || given.params.mayHaveCost)))) {
      const reason = given ?? (typeof code === "string" ? { code, params: {} } : null);
      const refused = reason && refusalSentence(reason, t as Say, locale);
      if (refused) return refused;
    }
    return kind === "generic" ? (fallback ?? copy("generic")) : copy(kind);
  };
}
