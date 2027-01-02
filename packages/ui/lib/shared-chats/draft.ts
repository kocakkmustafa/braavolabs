/**
 * The field a message is written in, when the same chat is open in more than one place. A message is never lost (its words stay in the
 * field until it is known that they arrived) and never there twice (sent again, the same words carry the same id).
 */
export interface Draft {
  text: string;
  /** The id these words were sent with; gone as soon as the words change: then it is another message. */
  id: string | null;
  /** `unsure`: sent, and no answer came. `refused`: certainly not taken. `returned`: taken by the relay, refused by the computer. */
  phase: "idle" | "sending" | "unsure" | "refused" | "returned";
  /** Why it was refused: a key of the texts. */
  why?: string;
}

export const MAX_MESSAGE = 4000;
export const emptyDraft: Draft = { text: "", id: null, phase: "idle" };

export const canSend = (d: Draft): boolean => d.phase !== "sending" && d.text.trim().length > 0 && d.text.trim().length <= MAX_MESSAGE;

export function typed(d: Draft, text: string): Draft {
  if (d.phase === "sending" || text === d.text) return d;
  return text.trim() === d.text.trim() ? { ...d, text } : { text, id: null, phase: "idle" };
}

export function sending(d: Draft, newId: () => string): Draft & { id: string } {
  return { text: d.text, id: d.id ?? newId(), phase: "sending" };
}

export type Outcome = { at: "sent" } | { at: "unsure" } | { at: "refused"; why: string };

/** The answer of one request. One that comes for other words than those in the field changes nothing. */
export function settled(d: Draft, id: string, outcome: Outcome): Draft {
  if (d.id !== id) return d;
  if (outcome.at === "sent") return emptyDraft;
  if (outcome.at === "unsure") return { ...d, phase: "unsure" };
  return { text: d.text, id: null, phase: "refused", why: outcome.why };
}

/** The words of a message that the computer refused come back, but never over something that is being written. */
export function returned(d: Draft, text: string, why: string): Draft {
  return d.text.trim() ? d : { text, id: null, phase: "returned", why };
}

/** What a failed request says about its message. Only an answer that names a reason is a refusal; everything else is not known. */
export function outcomeOf(error: unknown): Outcome {
  const { status, code, name } = (error ?? {}) as { status?: unknown; code?: unknown; name?: unknown };
  if (code === "RELAY_QUEUE_FULL") return { at: "refused", why: "queueFull" };
  if (code === "chat_limit") return { at: "refused", why: "chatFull" };
  if (code === "chat_backlog") return { at: "refused", why: "backlog" };
  if (code === "signed_step_running") return { at: "refused", why: "signedStep" };
  if (name === "SessionChangedError" || typeof status !== "number" || status === 0 || status === 408 || status >= 500) return { at: "unsure" };
  if (status === 400) return { at: "refused", why: "notAllowed" };
  if (status === 429) return { at: "refused", why: "tooFast" };
  if (status === 404) return { at: "refused", why: "gone" };
  return { at: "refused", why: "notSent" };
}
