"use client";
/**
 * OTO-03: the question before a person pauses, resumes, repeats or stops something on a connected platform. The server has
 * already said what it would do (`review`); only the button with the name of the action confirms it. A stop asks for a reason.
 */
import { useTranslations } from "next-intl";
import { useState } from "react";
import type { ExternalControlReview, ReviewedControl } from "../../lib/api";
import { Modal } from "../cost/CostConsentDialog";

const text = { margin: 0, color: "var(--color-on-surface)", fontSize: 14, lineHeight: 1.5, overflowWrap: "anywhere" } as const;
const button = { minHeight: 44, flex: "1 1 140px", whiteSpace: "normal" } as const;

export const CONTROL_WORDS: Record<ReviewedControl, { icon: string; verb: string; ask: string; effect: string; make?: string }> = {
  PAUSE: { icon: "pause", verb: "pause", ask: "askPause", effect: "effectPause", make: "makePause" },
  RESUME: { icon: "play_circle", verb: "resume", ask: "askResume", effect: "effectResume", make: "makeResume" },
  RETRY: { icon: "replay", verb: "retry", ask: "askRetry", effect: "effectRetry", make: "makeRetry" },
  STOP: { icon: "stop_circle", verb: "stop", ask: "askStop", effect: "effectStop" },
};

/** The text (app.connections) for a control that did not go through, or null: the general one fits. */
export function controlFailureKey(error: unknown): string | null {
  const { status, code } = (error && typeof error === "object" ? error : {}) as { status?: unknown; code?: unknown };
  if (code === "CONTROL_OUTCOME_UNKNOWN") return "controlUnknown";
  if (code === "CONTROL_ALREADY_SENT") return "controlAlready";
  if (code === "CONTROL_EXPIRED") return "controlExpired";
  if (code === "CONTROL_NOT_REACHED") return "controlNotReached";
  if (status === 409) return "controlChanged";
  return code === "CONTROL_REFUSED" ? "controlRefused" : null;
}

export function ControlConfirm({ review, name, onAnswer }: {
  review: ExternalControlReview;
  /** The automation or execution as the page shows it. */
  name: string;
  onAnswer: (answer: { reason?: string } | null) => void;
}) {
  const t = useTranslations("app.connections");
  const [reason, setReason] = useState("");
  const words = CONTROL_WORDS[review.type];
  const ready = !review.reasonRequired || reason.trim().length > 0;
  return (
    <Modal title={t(words.ask)} icon={words.icon} testId="external-control-dialog" onClose={() => onAnswer(null)}>
      <p style={{ ...text, fontWeight: 600 }}><bdi>{name}</bdi></p>
      <p style={{ ...text, color: "var(--color-on-surface-variant)", fontSize: 13 }}>
        {review.platform} · <bdi>{review.label}</bdi>
      </p>
      <p style={text}>{t(words.effect)}</p>
      {review.platform === "MAKE" && words.make && <p style={text}>{t(words.make)}</p>}
      {review.reasonRequired && (
        <label style={{ ...text, display: "grid", gap: 6 }}>
          <span>{t("reason")}</span>
          <textarea
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            maxLength={4000}
            rows={3}
            required
            className="w-full px-3 py-2 rounded-xl text-sm text-on-surface"
            style={{ background: "transparent", border: "1px solid var(--color-outline)" }}
          />
        </label>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" className="bv-btn bv-btn-ghost" style={button} onClick={() => onAnswer(null)}>{t("cancel")}</button>
        <button
          type="button"
          className={`bv-btn ${review.type === "STOP" ? "bv-btn-danger" : "bv-btn-primary"} disabled:opacity-50`}
          style={button}
          disabled={!ready}
          onClick={() => ready && onAnswer(review.reasonRequired ? { reason: reason.trim() } : {})}
        >
          {t(words.verb)}
        </button>
      </div>
    </Modal>
  );
}
