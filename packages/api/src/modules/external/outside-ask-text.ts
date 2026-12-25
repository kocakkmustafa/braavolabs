/**
 * OTO-02: the words of an outside program as a person sees them. Pure: also read by the approval list.
 * They are untrusted. A sign that cannot be seen, that turns the reading direction or that only looks like a space is
 * written out, and every line is marked, so none of them can pass for a line of ours.
 */
export const OUTSIDE_ASK = "OUTSIDE_ASK" as const;

/** metadata.closedBy of an ask its own program took back. */
export const WITHDRAWN = "flow:withdrawn";
/** Beside the refusal of a decision that came after the program had taken its ask back: nobody has decided it. */
export const TAKEN_BACK = "APPROVAL_TAKEN_BACK";

export const MAX_TEXT = 1_000;
const MAX_SHOWN = 2_000;
const MAX_LINES = 40;
const MAX_LABEL = 120;

/** What is stored in metadata.outsideAsk and hashed. `program` and `text` are already the shown form. */
export type StoredAsk = { connectionId: string; request: string; program: string; platform: string; text: string; textHash: string };

const written = (sign: string) => [...sign].map((c) => `⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`).join("");
// The unseen signs of honest writing, each only where it does its work: the look of an emoji or a keycap, the joins of an
// emoji of several, the break inside a Persian or Urdu word, the joins of the Indic scripts.
const HONEST = [
  "(?<=\\p{Extended_Pictographic})\\uFE0F",
  "(?<=[0-9#*])\\uFE0F(?=\\u20E3)",
  "(?<=\\p{Extended_Pictographic}[\\uFE0F\\p{Emoji_Modifier}]?)\\u200D(?=\\p{Extended_Pictographic})",
  "(?<=\\p{Script=Arabic})\\u200C(?=\\p{Script=Arabic})",
  "(?<=[\\u094D\\u09CD\\u0A4D\\u0ACD\\u0B4D\\u0BCD\\u0C4D\\u0CCD\\u0D4D])[\\u200C\\u200D](?=\\p{L})",
].join("|");
const UNSEEN = new RegExp(`(?!${HONEST})(?![\\n ])[\\p{C}\\p{Z}\\p{Default_Ignorable_Code_Point}\\u2800]`, "gu");
// Marks piled on one letter cover the lines around it.
const PILED = /(?<=\p{M}{3})\p{M}+/gu;
const visible = (text: string) => text.replace(UNSEEN, written).replace(PILED, written);

/** The whole text as it is shown, or null when it is empty, or too long to be shown whole. Never cut. */
export function shownText(raw: string): string | null {
  if (raw.length > MAX_TEXT || !raw.trim()) return null;
  const text = visible(raw.replace(/\r\n?/g, "\n")).trim();
  return text.length <= MAX_SHOWN && text.split("\n").length <= MAX_LINES ? text : null;
}

/** The name a person gave the connection, on one line. A name is only a name: here a long one is cut, with a sign. */
export function shownLabel(raw: string): string {
  const label = visible(raw.replace(/\s+/g, " ").trim());
  const points = [...label];
  return points.length > MAX_LABEL ? points.slice(0, MAX_LABEL).join("") + "…" : label || "?";
}

/** The description of the approval: what a client without a form of its own for this type shows. */
export const describeAsk = (ask: StoredAsk): string => [
  "An outside program asks for an approval. This is not a step of an agent.",
  `Program: ${ask.program} (${ask.platform})`,
  "Its own words, not checked:",
  ...ask.text.split("\n").map((line) => `> ${line}`),
].join("\n");

export function outsideAskOf(metadata: unknown): StoredAsk | null {
  const ask = metadata && typeof metadata === "object" && !Array.isArray(metadata) ? (metadata as Record<string, unknown>).outsideAsk : null;
  if (!ask || typeof ask !== "object" || Array.isArray(ask)) return null;
  const { connectionId, request, program, platform, text, textHash } = ask as Record<string, unknown>;
  if (![connectionId, request, program, platform, text, textHash].every((v) => typeof v === "string")) return null;
  return { connectionId, request, program, platform, text, textHash } as StoredAsk;
}

export const takenBack = (row: { type?: unknown; metadata: unknown }): boolean =>
  row.type === OUTSIDE_ASK && (row.metadata as { closedBy?: unknown } | null)?.closedBy === WITHDRAWN;

/** The row of an outside ask for the clients: who asks and what, apart from our own words. Other rows are left alone. */
export function withOutsideAsk<T extends { type?: unknown; metadata: unknown }>(row: T): T & { outsideAsk?: { program: string; platform: string; text: string; withdrawn?: true } } {
  if (row.type !== OUTSIDE_ASK) return row;
  const ask = outsideAskOf(row.metadata);
  return ask ? { ...row, outsideAsk: { program: ask.program, platform: ask.platform, text: ask.text, ...(takenBack(row) ? { withdrawn: true as const } : {}) } } : row;
}
