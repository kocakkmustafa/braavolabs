"use client";

import { useTranslations } from "next-intl";

const STATES = new Set(["running", "completed", "paused", "failed", "cancelled", "waiting_approval", "pending", "active", "disabled", "draft", "queued"]);

/** Labels never replace the original enum used by API requests or CSS logic. */
export function useStateLabel() {
  const copy = useTranslations("surface.states");
  return (value: unknown): string => {
    const raw = typeof value === "string" ? value.toLowerCase() : "";
    // A step that was taken back, or put aside for a newer attempt.
    const state = raw === "rolled_back" ? "cancelled" : raw;
    return copy(STATES.has(state) ? state : "unknown");
  };
}
